package com.kallie.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Handles local scheduled incoming call alarms, pre-call reminders, closed-app 35s missed-call
 * timeouts, diff-based alarm synchronization, native recurring rollover, and daily replenishment.
 */
class KallieScheduleAlarmReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_FIRE_REMINDER = "com.kallie.app.action.FIRE_LOCAL_REMINDER"
    const val ACTION_MISSED_CALL_TIMEOUT = "com.kallie.app.action.MISSED_CALL_TIMEOUT"
    const val PREF_ALARMS_MANIFEST = "kallie_local_alarms_v1"
    const val PREF_ALL_SCHEDULES_MANIFEST = "kallie_all_active_schedules_v1"

    const val EXTRA_SCHEDULE_ID = "kallie_alarm_schedule_id"
    const val EXTRA_DEDUPE_KEY = "kallie_alarm_dedupe_key"
    const val EXTRA_REMINDER_TITLE = "kallie_alarm_title"
    const val EXTRA_AI_PROMPT = "kallie_alarm_ai_prompt"
    const val EXTRA_MINUTES_BEFORE = "kallie_alarm_minutes_before"
    const val EXTRA_TRIGGER_AT_MS = "kallie_alarm_trigger_at_ms"
    const val EXTRA_RECURRENCE = "kallie_alarm_recurrence"
    const val EXTRA_TIMEZONE = "kallie_alarm_timezone"
    const val EXTRA_TIMEOUT_SESSION_ID = "kallie_timeout_session_id"

    private const val STALE_THRESHOLD_MS = 5 * 60 * 1000L
    private const val MAX_LOCAL_ALARMS = 20
    private const val LOCAL_ALARM_HORIZON_MS = 14L * 24L * 60L * 60L * 1000L
    private const val DELIVERED_LEDGER_TTL_MS = 7L * 24L * 60L * 60L * 1000L
    const val MISSED_CALL_TIMEOUT_MS = 35_000L

    private val syncLock = Any()

    private fun alarmFingerprint(obj: JSONObject): String {
      return listOf(
        obj.optString("dedupeKey", ""),
        obj.optString("scheduleId", ""),
        obj.optString("title", ""),
        obj.optString("aiPrompt", ""),
        obj.optInt("minutesBefore", 0).toString(),
        obj.optLong("triggerAtMs", 0L).toString(),
        obj.optString("recurrence", "none"),
        obj.optString("timezone", "")
      ).joinToString("|")
    }

    /**
     * Diff-based alarm sync: avoids cancel-all/reschedule-all thrashing (~85 IPCs) when
     * nothing changed. Only cancels removed/modified dedupeKeys via FLAG_NO_CREATE and
     * schedules added/modified alarms.
     */
    fun syncAlarmsFromJson(context: Context, alarmsJson: String) {
      synchronized(syncLock) {
        val prefs = context.applicationContext.getSharedPreferences(
          KallieIncomingCallModule.PREFS_NAME,
          Context.MODE_PRIVATE
        )
        val prevJson = prefs.getString(PREF_ALARMS_MANIFEST, "[]") ?: "[]"
        if (prevJson == alarmsJson) {
          return
        }

        val prevMap = LinkedHashMap<String, JSONObject>()
        val nextMap = LinkedHashMap<String, JSONObject>()
        try {
          val prevArr = JSONArray(prevJson)
          for (i in 0 until prevArr.length()) {
            val obj = prevArr.optJSONObject(i) ?: continue
            val key = obj.optString("dedupeKey", "")
            if (key.isNotBlank()) prevMap[key] = obj
          }
        } catch (_: Throwable) {}

        try {
          val nextArr = JSONArray(alarmsJson)
          for (i in 0 until nextArr.length()) {
            val obj = nextArr.optJSONObject(i) ?: continue
            val key = obj.optString("dedupeKey", "")
            if (key.isNotBlank()) nextMap[key] = obj
          }
        } catch (_: Throwable) {}

        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (alarmManager != null) {
          // 1. Cancel removed or changed alarms only
          for ((key, prevObj) in prevMap) {
            val nextObj = nextMap[key]
            if (nextObj == null || alarmFingerprint(prevObj) != alarmFingerprint(nextObj)) {
              findAlarmPendingIntent(context, key)?.let { existing ->
                alarmManager.cancel(existing)
                existing.cancel()
              }
            }
          }

          // 2. Schedule added or changed alarms only
          val now = System.currentTimeMillis()
          for ((key, nextObj) in nextMap) {
            val prevObj = prevMap[key]
            if (prevObj != null && alarmFingerprint(prevObj) == alarmFingerprint(nextObj)) {
              continue
            }
            scheduleSingleManifestObject(context, alarmManager, prefs, nextObj, now)
          }
        }

        prefs.edit().putString(PREF_ALARMS_MANIFEST, alarmsJson).apply()
      }
      KallieAlarmReplenishWorker.ensureScheduled(context)
    }

    /**
     * Persists the full list of active schedules (even beyond the 20-alarm / 14-day cap)
     * so the daily WorkManager job and native recurrence rollover can replenish AlarmManager
     * indefinitely while the app remains closed.
     */
    fun syncAllActiveSchedulesJson(context: Context, schedulesJson: String) {
      synchronized(syncLock) {
        val prefs = context.applicationContext.getSharedPreferences(
          KallieIncomingCallModule.PREFS_NAME,
          Context.MODE_PRIVATE
        )
        prefs.edit().putString(PREF_ALL_SCHEDULES_MANIFEST, schedulesJson).apply()
      }
      KallieAlarmReplenishWorker.ensureScheduled(context)
    }

    fun reschedulePersistedAlarms(context: Context) {
      synchronized(syncLock) {
        val prefs = context.applicationContext.getSharedPreferences(
          KallieIncomingCallModule.PREFS_NAME,
          Context.MODE_PRIVATE
        )
        val manifest = prefs.getString(PREF_ALARMS_MANIFEST, "[]") ?: "[]"
        cancelManifestAlarms(context, manifest)
        scheduleManifestAlarms(context, manifest)
      }
      KallieAlarmReplenishWorker.ensureScheduled(context)
    }

    /**
     * Native daily replenishment (called by KallieAlarmReplenishWorker & BOOT_COMPLETED):
     * advances recurring schedules past `now`, builds the next 20 alarms within 14 days,
     * and diff-syncs them into AlarmManager without booting React Native.
     */
    fun replenishUpcomingAlarmsFromAllSchedules(context: Context) {
      val prefs = context.applicationContext.getSharedPreferences(
        KallieIncomingCallModule.PREFS_NAME,
        Context.MODE_PRIVATE
      )
      val rawAll = prefs.getString(PREF_ALL_SCHEDULES_MANIFEST, null)
      if (rawAll.isNullOrBlank()) {
        reschedulePersistedAlarms(context)
        return
      }

      val nowMs = System.currentTimeMillis()
      val maxTriggerAt = nowMs + LOCAL_ALARM_HORIZON_MS
      val updatedSchedules = JSONArray()
      val alarmItems = mutableListOf<JSONObject>()

      try {
        val arr = JSONArray(rawAll)
        for (i in 0 until arr.length()) {
          val sched = arr.optJSONObject(i) ?: continue
          val id = sched.optString("id", "")
          val title = sched.optString("title", "Kallie")
          val aiPrompt = sched.optString("aiPrompt", "")
          val recurrence = sched.optString("recurrence", "none")
          val tz = sched.optString("timezone", TimeZone.getDefault().id).ifBlank { TimeZone.getDefault().id }
          val offsetMinutes = sched.optInt("reminderOffsetMinutes", 0).coerceAtLeast(0)
          var nextRunMs = sched.optLong("nextRunAtMs", 0L)
          if (id.isBlank() || nextRunMs <= 0L) continue

          // Advance due recurring schedules natively while app is closed
          if ((recurrence == "daily" || recurrence == "weekly") && nextRunMs < nowMs - 60_000L) {
            nextRunMs = advanceOccurrenceMs(nextRunMs, recurrence, tz, nowMs)
            sched.put("nextRunAtMs", nextRunMs)
            sched.put("nextRunAtIso", formatIsoUtc(nextRunMs))
          }

          if (recurrence == "none" && nextRunMs < nowMs - STALE_THRESHOLD_MS) {
            continue
          }

          updatedSchedules.put(sched)
          val iso = sched.optString("nextRunAtIso", formatIsoUtc(nextRunMs))
          val baseKey = "$id:$iso"

          if (offsetMinutes > 0) {
            val preAtMs = nextRunMs - offsetMinutes * 60_000L
            if (preAtMs >= nowMs - 60_000L && preAtMs <= maxTriggerAt) {
              alarmItems.add(JSONObject().apply {
                put("scheduleId", id)
                put("dedupeKey", "$baseKey:pre")
                put("title", title)
                if (aiPrompt.isNotBlank()) put("aiPrompt", aiPrompt)
                put("scheduledAtIso", iso)
                put("timezone", tz)
                put("recurrence", recurrence)
                put("minutesBefore", offsetMinutes)
                put("triggerAtMs", maxOf(nowMs + 2_000L, preAtMs))
              })
            }
          }

          if (nextRunMs >= nowMs - 60_000L && nextRunMs <= maxTriggerAt) {
            alarmItems.add(JSONObject().apply {
              put("scheduleId", id)
              put("dedupeKey", baseKey)
              put("title", title)
              if (aiPrompt.isNotBlank()) put("aiPrompt", aiPrompt)
              put("scheduledAtIso", iso)
              put("timezone", tz)
              put("recurrence", recurrence)
              put("minutesBefore", 0)
              put("triggerAtMs", maxOf(nowMs + 2_000L, nextRunMs))
            })
          }
        }
      } catch (_: Throwable) {
        return
      }

      alarmItems.sortBy { it.optLong("triggerAtMs", Long.MAX_VALUE) }
      val capped = JSONArray()
      val count = minOf(alarmItems.size, MAX_LOCAL_ALARMS)
      for (i in 0 until count) {
        capped.put(alarmItems[i])
      }

      prefs.edit().putString(PREF_ALL_SCHEDULES_MANIFEST, updatedSchedules.toString()).apply()
      syncAlarmsFromJson(context, capped.toString())
    }

    fun pruneDeliveredLedger(context: Context, nowMs: Long = System.currentTimeMillis()) {
      val cutoff = nowMs - DELIVERED_LEDGER_TTL_MS
      val prefs = context.applicationContext.getSharedPreferences(
        KallieIncomingCallModule.PREFS_NAME,
        Context.MODE_PRIVATE
      )
      val all = prefs.all
      val editor = prefs.edit()
      var removed = false
      for ((key, value) in all) {
        if (!key.startsWith("delivered_call_") && !key.startsWith("delivered_rem_")) continue
        val ts = (value as? Long) ?: continue
        if (ts > 0L && ts < cutoff) {
          editor.remove(key)
          removed = true
        }
      }
      if (removed) {
        editor.apply()
      }
    }

    fun scheduleOneShotCall(
      context: Context,
      sessionId: String,
      title: String,
      aiPrompt: String,
      delayMs: Long,
      scheduleId: String? = null
    ) {
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val fireAt = System.currentTimeMillis() + maxOf(2_000L, delayMs)
      val pi = buildAlarmPendingIntent(
        context = context,
        dedupeKey = sessionId,
        scheduleId = scheduleId,
        title = title,
        aiPrompt = aiPrompt,
        minutesBefore = 0,
        triggerAtMs = fireAt,
        recurrence = "none",
        timezone = TimeZone.getDefault().id
      )
      setExactWakeupAlarm(alarmManager, context, fireAt, pi)
    }

    /**
     * Arms the authoritative native 35s missed-call timeout alarm using ELAPSED_REALTIME_WAKEUP
     * (immune to wall-clock/timezone changes, and avoids showing an alarm clock icon in the status bar).
     */
    fun scheduleMissedCallTimeoutAlarm(
      context: Context,
      sessionId: String,
      delayMs: Long = MISSED_CALL_TIMEOUT_MS
    ) {
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val pi = buildMissedTimeoutPendingIntent(context, sessionId, create = true) ?: return
      val triggerAtElapsed = SystemClock.elapsedRealtime() + maxOf(5_000L, delayMs)
      val canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms()
      try {
        if (canExact && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi)
        } else {
          alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi)
        }
      } catch (_: SecurityException) {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi)
          } else {
            alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi)
          }
        } catch (_: Throwable) {}
      }
    }

    fun cancelMissedCallTimeoutAlarm(context: Context, sessionId: String) {
      if (sessionId.isBlank()) return
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val existing = buildMissedTimeoutPendingIntent(context, sessionId, create = false) ?: return
      try {
        alarmManager.cancel(existing)
        existing.cancel()
      } catch (_: Throwable) {}
    }

    private fun buildMissedTimeoutPendingIntent(
      context: Context,
      sessionId: String,
      create: Boolean
    ): PendingIntent? {
      val reqCode = KallieIncomingCallModule.notificationIdFor("missed_timeout_$sessionId", slot = 0)
      val intent = Intent(context, KallieScheduleAlarmReceiver::class.java).apply {
        action = ACTION_MISSED_CALL_TIMEOUT
        putExtra(EXTRA_TIMEOUT_SESSION_ID, sessionId)
      }
      val flags = (if (create) PendingIntent.FLAG_UPDATE_CURRENT else PendingIntent.FLAG_NO_CREATE) or
        PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getBroadcast(context, reqCode, intent, flags)
    }

    private fun advanceOccurrenceMs(
      baseEpochMs: Long,
      recurrence: String,
      timezoneId: String,
      nowMs: Long
    ): Long {
      val tz = try {
        TimeZone.getTimeZone(timezoneId)
      } catch (_: Throwable) {
        TimeZone.getDefault()
      }
      val cal = Calendar.getInstance(tz).apply { timeInMillis = baseEpochMs }
      val field = if (recurrence == "weekly") Calendar.WEEK_OF_YEAR else Calendar.DAY_OF_YEAR
      var safety = 0
      while (cal.timeInMillis <= nowMs + 1_000L && safety < 400) {
        cal.add(field, 1)
        safety++
      }
      return cal.timeInMillis
    }

    private fun formatIsoUtc(epochMs: Long): String {
      val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
      sdf.timeZone = TimeZone.getTimeZone("UTC")
      return sdf.format(Date(epochMs))
    }

    private fun setExactWakeupAlarm(
      alarmManager: AlarmManager,
      context: Context,
      fireAt: Long,
      pi: PendingIntent
    ) {
      val canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
        alarmManager.canScheduleExactAlarms()

      if (canExact) {
        try {
          val showIntent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
          }
          val showPi = PendingIntent.getActivity(
            context,
            0,
            showIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
          )
          val info = AlarmManager.AlarmClockInfo(fireAt, showPi)
          alarmManager.setAlarmClock(info, pi)
          return
        } catch (_: SecurityException) {
          // Fall through to exact/idle fallback
        }
      }

      try {
        if (canExact && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pi)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pi)
        } else {
          alarmManager.set(AlarmManager.RTC_WAKEUP, fireAt, pi)
        }
      } catch (_: SecurityException) {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pi)
          } else {
            alarmManager.set(AlarmManager.RTC_WAKEUP, fireAt, pi)
          }
        } catch (_: Throwable) {
          // Safe fallback if OEM blocks wakeup alarms
        }
      }
    }

    private fun cancelManifestAlarms(context: Context, manifestJson: String) {
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      try {
        val arr = JSONArray(manifestJson)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val dedupeKey = obj.optString("dedupeKey", "")
          if (dedupeKey.isBlank()) continue
          val existing = findAlarmPendingIntent(context, dedupeKey) ?: continue
          alarmManager.cancel(existing)
          existing.cancel()
        }
      } catch (_: Throwable) {}
    }

    private fun scheduleManifestAlarms(context: Context, manifestJson: String) {
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val prefs = context.getSharedPreferences(
        KallieIncomingCallModule.PREFS_NAME,
        Context.MODE_PRIVATE
      )
      val now = System.currentTimeMillis()
      try {
        val arr = JSONArray(manifestJson)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          scheduleSingleManifestObject(context, alarmManager, prefs, obj, now)
        }
      } catch (_: Throwable) {}
    }

    private fun scheduleSingleManifestObject(
      context: Context,
      alarmManager: AlarmManager,
      prefs: android.content.SharedPreferences,
      obj: JSONObject,
      now: Long
    ) {
      val dedupeKey = obj.optString("dedupeKey", "")
      val scheduleId = obj.optString("scheduleId", "").ifBlank { null }
      val title = obj.optString("title", "Kallie")
      val aiPrompt = obj.optString("aiPrompt", "")
      val minutesBefore = obj.optInt("minutesBefore", 0)
      val triggerAtMs = obj.optLong("triggerAtMs", 0L)
      val recurrence = obj.optString("recurrence", "none")
      val timezone = obj.optString("timezone", TimeZone.getDefault().id)
      if (dedupeKey.isBlank() || triggerAtMs <= now - STALE_THRESHOLD_MS) return

      val dedupePrefix = if (minutesBefore <= 0) "delivered_call_" else "delivered_rem_"
      if (prefs.getLong("$dedupePrefix$dedupeKey", 0L) > 0L) return

      val fireAt = maxOf(now + 1_500L, triggerAtMs)
      val pi = buildAlarmPendingIntent(
        context = context,
        dedupeKey = dedupeKey,
        scheduleId = scheduleId,
        title = title,
        aiPrompt = aiPrompt,
        minutesBefore = minutesBefore,
        triggerAtMs = triggerAtMs,
        recurrence = recurrence,
        timezone = timezone
      )
      setExactWakeupAlarm(alarmManager, context, fireAt, pi)
    }

    private fun findAlarmPendingIntent(context: Context, dedupeKey: String): PendingIntent? {
      val reqCode = KallieIncomingCallModule.notificationIdFor("alarm_$dedupeKey", slot = 0)
      val intent = Intent(context, KallieScheduleAlarmReceiver::class.java).apply {
        action = ACTION_FIRE_REMINDER
      }
      val flags = PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getBroadcast(context, reqCode, intent, flags)
    }

    private fun buildAlarmPendingIntent(
      context: Context,
      dedupeKey: String,
      scheduleId: String?,
      title: String,
      aiPrompt: String,
      minutesBefore: Int,
      triggerAtMs: Long,
      recurrence: String,
      timezone: String
    ): PendingIntent {
      val reqCode = KallieIncomingCallModule.notificationIdFor("alarm_$dedupeKey", slot = 0)
      val intent = Intent(context, KallieScheduleAlarmReceiver::class.java).apply {
        action = ACTION_FIRE_REMINDER
        putExtra(EXTRA_DEDUPE_KEY, dedupeKey)
        if (!scheduleId.isNullOrBlank()) {
          putExtra(EXTRA_SCHEDULE_ID, scheduleId)
        }
        putExtra(EXTRA_REMINDER_TITLE, title)
        putExtra(EXTRA_AI_PROMPT, aiPrompt)
        putExtra(EXTRA_MINUTES_BEFORE, minutesBefore)
        putExtra(EXTRA_TRIGGER_AT_MS, triggerAtMs)
        putExtra(EXTRA_RECURRENCE, recurrence)
        putExtra(EXTRA_TIMEZONE, timezone)
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getBroadcast(context, reqCode, intent, flags)
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED -> {
        val missedOnBoot = KallieCallStateStore.sweepActiveRingingOnBoot(context)
        for (rec in missedOnBoot) {
          KallieIncomingCallModule.showMissedCallNotification(context, rec)
        }
        replenishUpcomingAlarmsFromAllSchedules(context)
      }
      Intent.ACTION_TIMEZONE_CHANGED,
      Intent.ACTION_TIME_CHANGED,
      Intent.ACTION_MY_PACKAGE_REPLACED,
      AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> {
        replenishUpcomingAlarmsFromAllSchedules(context)
      }
      ACTION_FIRE_REMINDER -> {
        handleFireReminder(context, intent)
      }
      ACTION_MISSED_CALL_TIMEOUT -> {
        val sessionId = intent.getStringExtra(EXTRA_TIMEOUT_SESSION_ID) ?: return
        handleMissedCallTimeout(context, sessionId, "native_timeout")
      }
    }
  }

  private fun handleMissedCallTimeout(context: Context, sessionId: String, source: String) {
    val missedRecord = KallieCallStateStore.transitionToMissedIfRinging(
      context = context,
      sessionId = sessionId,
      endedAtMs = System.currentTimeMillis(),
      outcomeSource = source
    ) ?: return

    // Cancel ringing notification & clear stale pending slot
    NotificationManagerCompat.from(context)
      .cancel(KallieIncomingCallModule.notificationIdFor(sessionId, slot = 0))
    KallieIncomingCallModule.untrackIncomingSession(sessionId)
    KallieIncomingCallModule.clearPendingIfMatches(sessionId)

    // Post dedicated "Missed AI Call" notification
    KallieIncomingCallModule.showMissedCallNotification(context, missedRecord)

    // Notify live JS runtime so IncomingCallModal closes & SQLite reconciles immediately
    KallieIncomingCallModule.emitIfReactActive(
      action = "missed_timeout",
      sessionId = sessionId,
      title = missedRecord.title,
      aiPrompt = missedRecord.aiPrompt,
      scheduleId = missedRecord.scheduleId
    )
  }

  private fun postReminderNotification(
    context: Context,
    dedupeKey: String,
    title: String,
    body: String
  ) {
    KallieIncomingCallModule.ensureChannels(context)
    val notifId = KallieIncomingCallModule.notificationIdFor("reminder_$dedupeKey", slot = 0)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val openIntent = Intent(context, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val pendingOpen = PendingIntent.getActivity(context, notifId, openIntent, flags)

    val notification = NotificationCompat.Builder(
      context,
      KallieIncomingCallModule.CHANNEL_REMINDERS
    )
      .setSmallIcon(KallieIncomingCallModule.getNotificationSmallIcon(context))
      .setContentTitle(if (title.isBlank()) "Kallie" else title)
      .setContentText(body)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setAutoCancel(true)
      .setContentIntent(pendingOpen)
      .build()

    try {
      NotificationManagerCompat.from(context).notify(notifId, notification)
    } catch (_: SecurityException) {
      // Missing POST_NOTIFICATIONS permission
    }
  }

  private fun rolloverRecurringScheduleNatively(
    context: Context,
    scheduleId: String?,
    recurrence: String,
    timezone: String,
    firedTriggerMs: Long
  ) {
    if (scheduleId.isNullOrBlank() || (recurrence != "daily" && recurrence != "weekly")) return
    val nextRunMs = advanceOccurrenceMs(
      baseEpochMs = if (firedTriggerMs > 0L) firedTriggerMs else System.currentTimeMillis(),
      recurrence = recurrence,
      timezoneId = timezone,
      nowMs = System.currentTimeMillis()
    )
    val prefs = context.applicationContext.getSharedPreferences(
      KallieIncomingCallModule.PREFS_NAME,
      Context.MODE_PRIVATE
    )
    val rawAll = prefs.getString(PREF_ALL_SCHEDULES_MANIFEST, null) ?: return
    try {
      val arr = JSONArray(rawAll)
      var updated = false
      for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        if (obj.optString("id", "") == scheduleId) {
          obj.put("nextRunAtMs", nextRunMs)
          obj.put("nextRunAtIso", formatIsoUtc(nextRunMs))
          updated = true
          break
        }
      }
      if (updated) {
        prefs.edit().putString(PREF_ALL_SCHEDULES_MANIFEST, arr.toString()).apply()
        replenishUpcomingAlarmsFromAllSchedules(context)
      }
    } catch (_: Throwable) {}
  }

  private fun handleFireReminder(context: Context, intent: Intent) {
    val dedupeKey = intent.getStringExtra(EXTRA_DEDUPE_KEY) ?: return
    val scheduleId = intent.getStringExtra(EXTRA_SCHEDULE_ID)
    val title = intent.getStringExtra(EXTRA_REMINDER_TITLE) ?: "Kallie"
    val aiPrompt = intent.getStringExtra(EXTRA_AI_PROMPT) ?: ""
    val minutesBefore = intent.getIntExtra(EXTRA_MINUTES_BEFORE, 0)
    val triggerAtMs = intent.getLongExtra(EXTRA_TRIGGER_AT_MS, 0L)
    val recurrence = intent.getStringExtra(EXTRA_RECURRENCE) ?: "none"
    val timezone = intent.getStringExtra(EXTRA_TIMEZONE) ?: TimeZone.getDefault().id
    val nowMs = System.currentTimeMillis()

    val prefs = context.getSharedPreferences(
      KallieIncomingCallModule.PREFS_NAME,
      Context.MODE_PRIVATE
    )
    val dedupePrefix = if (minutesBefore <= 0) "delivered_call_" else "delivered_rem_"
    val dedupePrefKey = "$dedupePrefix$dedupeKey"
    if (prefs.getLong(dedupePrefKey, 0L) > 0L) {
      return
    }

    // Stale expired alarm (>5 min late, e.g. Doze without exact alarm): record `failed` (not `missed`)
    if (triggerAtMs > 0L && nowMs - triggerAtMs > STALE_THRESHOLD_MS) {
      prefs.edit().putLong(dedupePrefKey, nowMs).commit()
      if (minutesBefore <= 0) {
        KallieCallStateStore.recordPreRingTerminal(
          context = context,
          sessionId = "alarm_$dedupeKey",
          scheduleId = scheduleId,
          dedupeKey = dedupeKey,
          title = title,
          aiPrompt = aiPrompt,
          status = "failed",
          failureReason = "delivery_expired",
          outcomeSource = "delivery_preflight",
          nowMs = nowMs
        )
        rolloverRecurringScheduleNatively(context, scheduleId, recurrence, timezone, triggerAtMs)
      }
      return
    }

    prefs.edit().putLong(dedupePrefKey, nowMs).commit()

    // Scheduled call time (minutesBefore <= 0): trigger a native ringing incoming call
    if (minutesBefore <= 0) {
      val sessionId = "alarm_$dedupeKey"

      // Advance recurring daily/weekly schedule natively immediately so next day is armed even if closed
      rolloverRecurringScheduleNatively(context, scheduleId, recurrence, timezone, triggerAtMs)

      // Active-call collision guard: never ring FLAG_INSISTENT over a live call and steal AudioFocus
      if (KallieCallForegroundService.isForegroundRunning) {
        KallieCallStateStore.recordPreRingTerminal(
          context = context,
          sessionId = sessionId,
          scheduleId = scheduleId,
          dedupeKey = dedupeKey,
          title = title,
          aiPrompt = aiPrompt,
          status = "cancelled",
          failureReason = "busy_in_active_call",
          outcomeSource = "delivery_preflight",
          nowMs = nowMs
        )
        postReminderNotification(
          context = context,
          dedupeKey = "busy_$dedupeKey",
          title = "Kallie",
          body = "Scheduled call due while you're on another call: $title"
        )
        return
      }

      val posted = KallieIncomingCallModule.showIncomingCallNotification(
        context = context,
        sessionId = sessionId,
        title = title,
        aiPrompt = aiPrompt.ifBlank { null },
        scheduleId = scheduleId,
        dedupeKey = dedupeKey
      )

      // Only open in-app modal when notification delivery succeeded
      val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (posted && pm?.isInteractive == true && KallieIncomingCallModule.hasActiveReactInstance()) {
        KallieIncomingCallModule.emitIfReactActive(
          action = "show",
          sessionId = sessionId,
          title = title,
          aiPrompt = aiPrompt,
          scheduleId = scheduleId
        )
      }
      return
    }

    val body = "Kallie will call you in $minutesBefore minutes ($title)."
    postReminderNotification(
      context = context,
      dedupeKey = dedupeKey,
      title = "Kallie",
      body = body
    )
  }
}

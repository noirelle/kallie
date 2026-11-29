package com.kallie.app

import android.Manifest
import android.app.Activity
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Shader
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import java.lang.ref.WeakReference
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

class KallieIncomingCallModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  init {
    activeContextRef = WeakReference(reactContext)
    KallieHeadlessKeepAlive.bindReactContext(reactContext)
  }

  override fun getName(): String = "KallieIncomingCall"

  override fun invalidate() {
    if (activeContextRef?.get() === reactContext) {
      activeContextRef = null
      jsIntentListenerReady = false
    }
    KallieHeadlessKeepAlive.unbindReactContext(reactContext)
    super.invalidate()
  }

  private data class PendingCallIntent(
    val action: String,
    val sessionId: String,
    val scheduleId: String?,
    val title: String,
    val aiPrompt: String
  )

  companion object {
    const val PREFS_NAME = "kallie_call_prefs"
    const val CHANNEL_INCOMING_CALLS = "kallie_incoming_calls"
    const val CHANNEL_REMINDERS = "kallie_reminders"
    const val CHANNEL_MISSED_CALLS = "kallie_missed_calls"
    const val GROUP_MISSED_CALLS = "kallie_missed_calls_group"

    const val EXTRA_ACTION = "kallie_action"
    const val EXTRA_SESSION_ID = "kallie_session_id"
    const val EXTRA_SCHEDULE_ID = "kallie_schedule_id"
    const val EXTRA_TITLE = "kallie_title"
    const val EXTRA_AI_PROMPT = "kallie_ai_prompt"
    const val EXTRA_DELAY_SECONDS = "kallie_delay_seconds"
    const val EXTRA_INTERNAL_NONCE = "kallie_internal_nonce"
    const val EVENT_INCOMING_INTENT = "kallieIncomingCallIntent"

    private const val PREF_INTERNAL_NONCE = "kallie_internal_intent_nonce_v1"
    private const val PREF_LAST_MISSED_MSG_IDX = "kallie_last_missed_msg_idx_v1"
    private const val FGS_START_TIMEOUT_MS = 4_000L

    private val MISSED_GENERAL_MESSAGES = listOf(
      "You missed a call from Kallie.",
      "Kallie tried calling you just now.",
      "Hey, Kallie tried to reach you.",
      "Kallie called to check in on you.",
      "You missed a call from Kallie — tap to call back."
    )

    private val MISSED_TOPIC_TEMPLATES = listOf(
      "You missed a call from Kallie about \"%s\".",
      "Kallie tried calling you for \"%s\".",
      "Kallie checked in about \"%s\" — tap to call back.",
      "Hey, you missed Kallie's call for \"%s\"."
    )

    @Volatile
    private var activeContextRef: WeakReference<ReactApplicationContext>? = null

    @Volatile
    private var jsIntentListenerReady: Boolean = false

    @Volatile
    private var cachedIntentNonce: String? = null

    @Volatile
    private var channelsInitialized: Boolean = false

    private val pendingLock = Any()
    private var pendingIntent: PendingCallIntent? = null

    private val activeIncomingSessions: MutableSet<String> =
      Collections.newSetFromMap(ConcurrentHashMap())
    private val postedMissedNotificationIds: MutableSet<Int> =
      Collections.newSetFromMap(ConcurrentHashMap())

    /**
     * Generates a positive, collision-resistant notification / PendingIntent request code
     * safely outside ONGOING_NOTIFICATION_ID (44001/44002) with 4 isolated slots (0..3) per key.
     */
    fun notificationIdFor(key: String, slot: Int = 0): Int {
      val safeSlot = slot.coerceIn(0, 3)
      val base = ((key.hashCode() and 0x0FFFFFFF) shl 2) + 100_000
      return base + safeSlot
    }

    fun getNotificationSmallIcon(context: Context): Int {
      val resId = context.resources.getIdentifier(
        "ic_kallie_notification",
        "drawable",
        context.packageName
      )
      return if (resId != 0) resId else context.applicationInfo.icon
    }

    private fun getCallBackActionIcon(context: Context): Int {
      return context.resources.getIdentifier(
        "ic_kallie_call_back",
        "drawable",
        context.packageName
      )
    }

    private fun createSolarCoreAvatarBitmap(): Bitmap {
      val size = 128
      val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bmp)
      val cx = size / 2f
      val cy = size / 2f
      val radius = size * 0.48f

      val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#0B0807")
      }
      canvas.drawCircle(cx, cy, radius, bgPaint)

      val glowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = RadialGradient(
          cx,
          cy,
          radius,
          intArrayOf(
            Color.parseColor("#FFFDF7"),
            Color.parseColor("#FFD36B"),
            Color.parseColor("#FF7A18"),
            Color.parseColor("#8A2406"),
            Color.parseColor("#0B0807")
          ),
          floatArrayOf(0f, 0.28f, 0.56f, 0.82f, 1f),
          Shader.TileMode.CLAMP
        )
      }
      canvas.drawCircle(cx, cy, radius * 0.92f, glowPaint)

      val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 3f
        color = Color.parseColor("#55FFB347")
      }
      canvas.drawCircle(cx, cy, radius - 1.5f, ringPaint)
      return bmp
    }

    private fun pickNaturalMissedMessage(context: Context, title: String): String {
      val hasCustomTitle =
        title.isNotBlank() &&
          title != "Kallie" &&
          title != "Kallie Call" &&
          title != "Kallie Reminder" &&
          title != "Reminder from Kallie"
      val poolSize = if (hasCustomTitle) MISSED_TOPIC_TEMPLATES.size else MISSED_GENERAL_MESSAGES.size
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val prevIdx = prefs.getInt(PREF_LAST_MISSED_MSG_IDX, -1)
      var nextIdx = SecureRandom().nextInt(poolSize)
      if (poolSize > 1 && nextIdx == prevIdx) {
        nextIdx = (nextIdx + 1) % poolSize
      }
      prefs.edit().putInt(PREF_LAST_MISSED_MSG_IDX, nextIdx).apply()
      return if (hasCustomTitle) {
        String.format(MISSED_TOPIC_TEMPLATES[nextIdx], title)
      } else {
        MISSED_GENERAL_MESSAGES[nextIdx]
      }
    }

    fun getOrCreateIntentNonce(context: Context): String {
      cachedIntentNonce?.let { return it }
      synchronized(pendingLock) {
        cachedIntentNonce?.let { return it }
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getString(PREF_INTERNAL_NONCE, null)
        if (!existing.isNullOrBlank()) {
          cachedIntentNonce = existing
          return existing
        }
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        val generated = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(PREF_INTERNAL_NONCE, generated).commit()
        cachedIntentNonce = generated
        return generated
      }
    }

    fun untrackIncomingSession(sessionId: String) {
      if (sessionId.isNotBlank()) {
        activeIncomingSessions.remove(sessionId)
      }
    }

    fun hasActiveReactInstance(): Boolean {
      val ctx = activeContextRef?.get()
      return ctx != null && ctx.hasActiveReactInstance()
    }

    fun clearPendingIfMatches(sessionId: String) {
      synchronized(pendingLock) {
        val current = pendingIntent ?: return
        if (sessionId.isBlank() || current.sessionId == sessionId) {
          pendingIntent = null
        }
      }
    }

    fun applyLockScreenMode(activity: Activity, enabled: Boolean) {
      Handler(Looper.getMainLooper()).post {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            activity.setShowWhenLocked(enabled)
            activity.setTurnScreenOn(enabled)
          }
          if (enabled) {
            activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          } else {
            activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          }
        } catch (_: Throwable) {
          // Safe no-op if activity window is tearing down
        }
      }
    }

    fun ensureChannels(context: Context, force: Boolean = false) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      if (channelsInitialized && !force) return
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

      if (manager.getNotificationChannel(CHANNEL_REMINDERS) == null) {
        val reminderChannel = NotificationChannel(
          CHANNEL_REMINDERS,
          "Scheduled Call Reminders",
          NotificationManager.IMPORTANCE_HIGH
        ).apply {
          description = "Pre-call reminder notifications from Kallie"
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          enableVibration(true)
        }
        manager.createNotificationChannel(reminderChannel)
      }

      if (manager.getNotificationChannel(CHANNEL_INCOMING_CALLS) == null) {
        val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        val audioAttrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()

        val callChannel = NotificationChannel(
          CHANNEL_INCOMING_CALLS,
          "Incoming Kallie Calls",
          NotificationManager.IMPORTANCE_HIGH
        ).apply {
          description = "Full-screen incoming voice calls from Kallie"
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          setSound(ringtoneUri, audioAttrs)
          enableVibration(true)
          vibrationPattern = longArrayOf(0, 600, 900, 600, 900)
          setBypassDnd(true)
        }
        manager.createNotificationChannel(callChannel)
      }

      if (manager.getNotificationChannel(CHANNEL_MISSED_CALLS) == null) {
        val missedChannel = NotificationChannel(
          CHANNEL_MISSED_CALLS,
          "Missed Kallie Calls",
          NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
          description = "Notifications when you miss an incoming AI call from Kallie"
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          setShowBadge(true)
          enableVibration(true)
        }
        manager.createNotificationChannel(missedChannel)
      }

      if (manager.getNotificationChannel(KallieCallForegroundService.LEGACY_CHANNEL_ONGOING_CALLS) != null) {
        manager.deleteNotificationChannel(KallieCallForegroundService.LEGACY_CHANNEL_ONGOING_CALLS)
      }

      if (manager.getNotificationChannel(KallieCallForegroundService.CHANNEL_ONGOING_CALLS) == null) {
        val ongoingChannel = NotificationChannel(
          KallieCallForegroundService.CHANNEL_ONGOING_CALLS,
          "Active Kallie Calls",
          NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
          description = "Ongoing voice call status and hang up control"
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          setShowBadge(false)
          setSound(null, null)
          enableVibration(false)
        }
        manager.createNotificationChannel(ongoingChannel)
      }
      channelsInitialized = true
    }

    private fun wakeDeviceBriefly(context: Context) {
      val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      if (pm.isInteractive) return
      try {
        val partial = pm.newWakeLock(
          PowerManager.PARTIAL_WAKE_LOCK,
          "kallie:incoming_call_wake_cpu"
        )
        partial.acquire(8_000L)
      } catch (_: Throwable) {}
    }

    private fun checkIncomingNotificationPreflight(context: Context): String? {
      if (Build.VERSION.SDK_INT >= 33) {
        val perm = ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
        if (perm != PackageManager.PERMISSION_GRANTED) {
          return "post_notifications_denied"
        }
      }
      if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
        return "notifications_disabled"
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val ch = mgr?.getNotificationChannel(CHANNEL_INCOMING_CALLS)
        if (ch != null && ch.importance == NotificationManager.IMPORTANCE_NONE) {
          return "incoming_channel_blocked"
        }
      }
      return null
    }

    /**
     * Posts a verified incoming CallStyle notification and arms the paired 35s native
     * missed-call timeout alarm. Returns `true` only when the notification was verified posted.
     * Any preflight or SecurityException failure records `failed` (never `missed`) and returns `false`.
     */
    fun showIncomingCallNotification(
      context: Context,
      sessionId: String,
      title: String,
      aiPrompt: String? = null,
      scheduleId: String? = null,
      dedupeKey: String? = null
    ): Boolean {
      ensureChannels(context, force = true)

      val appCtx = context.applicationContext
      val safeTitle = if (title.isBlank()) "Kallie" else title
      val safePrompt = aiPrompt?.trim().orEmpty()
      val safeScheduleId = scheduleId?.trim().orEmpty()

      // Preflight verification so undeliverable calls are classified as `failed`, NEVER `missed`
      val preflightError = checkIncomingNotificationPreflight(appCtx)
      if (preflightError != null) {
        KallieCallStateStore.recordPreRingTerminal(
          context = appCtx,
          sessionId = sessionId,
          scheduleId = safeScheduleId.ifBlank { null },
          dedupeKey = dedupeKey,
          title = safeTitle,
          aiPrompt = safePrompt,
          status = "failed",
          failureReason = preflightError,
          outcomeSource = "delivery_preflight"
        )
        return false
      }

      val notifId = notificationIdFor(sessionId, slot = 0)
      val nonce = getOrCreateIntentNonce(appCtx)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

      val fullScreenIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_ACTION, "show")
        putExtra(EXTRA_SESSION_ID, sessionId)
        putExtra(EXTRA_TITLE, safeTitle)
        putExtra(EXTRA_INTERNAL_NONCE, nonce)
        if (safePrompt.isNotBlank()) putExtra(EXTRA_AI_PROMPT, safePrompt)
        if (safeScheduleId.isNotBlank()) putExtra(EXTRA_SCHEDULE_ID, safeScheduleId)
      }
      val fullScreenPendingIntent = PendingIntent.getActivity(
        appCtx,
        notificationIdFor(sessionId, slot = 0),
        fullScreenIntent,
        flags
      )

      val answerIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_ACTION, "answer")
        putExtra(EXTRA_SESSION_ID, sessionId)
        putExtra(EXTRA_TITLE, safeTitle)
        putExtra(EXTRA_INTERNAL_NONCE, nonce)
        if (safePrompt.isNotBlank()) putExtra(EXTRA_AI_PROMPT, safePrompt)
        if (safeScheduleId.isNotBlank()) putExtra(EXTRA_SCHEDULE_ID, safeScheduleId)
      }
      val answerPendingIntent = PendingIntent.getActivity(
        appCtx,
        notificationIdFor(sessionId, slot = 1),
        answerIntent,
        flags
      )

      val declineIntent = Intent(appCtx, KallieCallActionReceiver::class.java).apply {
        putExtra(EXTRA_ACTION, "decline")
        putExtra(EXTRA_SESSION_ID, sessionId)
        if (safeScheduleId.isNotBlank()) putExtra(EXTRA_SCHEDULE_ID, safeScheduleId)
      }
      val declinePendingIntent = PendingIntent.getBroadcast(
        appCtx,
        notificationIdFor(sessionId, slot = 2),
        declineIntent,
        flags
      )

      val dismissIntent = Intent(appCtx, KallieCallActionReceiver::class.java).apply {
        putExtra(EXTRA_ACTION, "notification_dismissed")
        putExtra(EXTRA_SESSION_ID, sessionId)
        if (safeScheduleId.isNotBlank()) putExtra(EXTRA_SCHEDULE_ID, safeScheduleId)
      }
      val dismissPendingIntent = PendingIntent.getBroadcast(
        appCtx,
        notificationIdFor(sessionId, slot = 3),
        dismissIntent,
        flags
      )

      val caller = Person.Builder()
        .setName("Kallie")
        .setImportant(true)
        .build()

      val callStyle = NotificationCompat.CallStyle.forIncomingCall(
        caller,
        declinePendingIntent,
        answerPendingIntent
      )
        .setAnswerButtonColorHint(Color.parseColor("#10B981"))
        .setDeclineButtonColorHint(Color.parseColor("#DC2626"))

      val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
      val subtitle = if (safeTitle == "Kallie") "Incoming call" else "Incoming call · $safeTitle"
      val builder = NotificationCompat.Builder(appCtx, CHANNEL_INCOMING_CALLS)
        .setSmallIcon(getNotificationSmallIcon(appCtx))
        .setContentTitle("Kallie")
        .setContentText(subtitle)
        .setPriority(NotificationCompat.PRIORITY_MAX)
        .setCategory(NotificationCompat.CATEGORY_CALL)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setOngoing(true)
        .setAutoCancel(true)
        // 37s OS buffer past our authoritative 35s ACTION_MISSED_CALL_TIMEOUT receiver
        .setTimeoutAfter(KallieScheduleAlarmReceiver.MISSED_CALL_TIMEOUT_MS + 2_000L)
        .setSound(ringtoneUri)
        .setVibrate(longArrayOf(0, 600, 900, 600, 900))
        .setContentIntent(fullScreenPendingIntent)
        .setFullScreenIntent(fullScreenPendingIntent, true)
        .setDeleteIntent(dismissPendingIntent)
        .setStyle(callStyle)

      val notification = builder.build()
      notification.flags = notification.flags or Notification.FLAG_INSISTENT

      wakeDeviceBriefly(appCtx)
      return try {
        NotificationManagerCompat.from(appCtx).notify(notifId, notification)
        activeIncomingSessions.add(sessionId)
        val rangAtMs = System.currentTimeMillis()
        val timeoutAtMs = rangAtMs + KallieScheduleAlarmReceiver.MISSED_CALL_TIMEOUT_MS
        val recorded = KallieCallStateStore.recordRinging(
          context = appCtx,
          sessionId = sessionId,
          scheduleId = safeScheduleId.ifBlank { null },
          dedupeKey = dedupeKey,
          title = safeTitle,
          aiPrompt = safePrompt,
          rangAtMs = rangAtMs,
          timeoutAtMs = timeoutAtMs
        )
        if (recorded) {
          KallieScheduleAlarmReceiver.scheduleMissedCallTimeoutAlarm(
            appCtx,
            sessionId,
            KallieScheduleAlarmReceiver.MISSED_CALL_TIMEOUT_MS
          )
        }
        true
      } catch (_: SecurityException) {
        KallieCallStateStore.recordPreRingTerminal(
          context = appCtx,
          sessionId = sessionId,
          scheduleId = safeScheduleId.ifBlank { null },
          dedupeKey = dedupeKey,
          title = safeTitle,
          aiPrompt = safePrompt,
          status = "failed",
          failureReason = "post_notifications_denied",
          outcomeSource = "delivery_preflight"
        )
        false
      }
    }

    /**
     * Posts a dedicated "Missed AI Call" notification on [CHANNEL_MISSED_CALLS] with the original
     * received timestamp, tap-to-open Call History, and a one-tap "Call Back" action button.
     */
    fun showMissedCallNotification(
      context: Context,
      record: KallieCallStateStore.CallStateRecord
    ) {
      val appCtx = context.applicationContext
      ensureChannels(appCtx)
      if (!NotificationManagerCompat.from(appCtx).areNotificationsEnabled()) return

      val notifId = notificationIdFor("missed_${record.sessionId}", slot = 0)
      val nonce = getOrCreateIntentNonce(appCtx)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

      val openHistoryIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_ACTION, "open_call_history")
        putExtra(EXTRA_SESSION_ID, record.sessionId)
        putExtra(EXTRA_TITLE, record.title)
        putExtra(EXTRA_INTERNAL_NONCE, nonce)
        if (!record.scheduleId.isNullOrBlank()) {
          putExtra(EXTRA_SCHEDULE_ID, record.scheduleId)
        }
      }
      val openHistoryPi = PendingIntent.getActivity(
        appCtx,
        notificationIdFor("missed_${record.sessionId}", slot = 1),
        openHistoryIntent,
        flags
      )

      val callBackIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_ACTION, "callback_missed")
        putExtra(EXTRA_SESSION_ID, record.sessionId)
        putExtra(EXTRA_TITLE, record.title)
        putExtra(EXTRA_INTERNAL_NONCE, nonce)
        if (record.aiPrompt.isNotBlank()) putExtra(EXTRA_AI_PROMPT, record.aiPrompt)
        if (!record.scheduleId.isNullOrBlank()) putExtra(EXTRA_SCHEDULE_ID, record.scheduleId)
      }
      val callBackPi = PendingIntent.getActivity(
        appCtx,
        notificationIdFor("missed_${record.sessionId}", slot = 2),
        callBackIntent,
        flags
      )

      val body = pickNaturalMissedMessage(appCtx, record.title)
      val displayWhen = if (record.rangAtMs > 0L) record.rangAtMs else System.currentTimeMillis()
      val callBackIcon = getCallBackActionIcon(appCtx)

      val notification = NotificationCompat.Builder(appCtx, CHANNEL_MISSED_CALLS)
        .setSmallIcon(getNotificationSmallIcon(appCtx))
        .setLargeIcon(createSolarCoreAvatarBitmap())
        .setColor(Color.parseColor("#FF7A18"))
        .setSubText("Missed call")
        .setContentTitle("Kallie")
        .setContentText(body)
        .setStyle(NotificationCompat.BigTextStyle().bigText(body))
        .setWhen(displayWhen)
        .setShowWhen(true)
        .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
        .setPriority(NotificationCompat.PRIORITY_DEFAULT)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setAutoCancel(true)
        .setGroup(GROUP_MISSED_CALLS)
        .setContentIntent(openHistoryPi)
        .addAction(callBackIcon, "Call Back", callBackPi)
        .build()

      try {
        NotificationManagerCompat.from(appCtx).notify(notifId, notification)
        postedMissedNotificationIds.add(notifId)
      } catch (_: SecurityException) {
        // Missing POST_NOTIFICATIONS runtime permission
      }
    }

    fun handleIntent(context: Context, intent: Intent?) {
      if (intent == null) return
      val action = intent.getStringExtra(EXTRA_ACTION)
      val sessionId = intent.getStringExtra(EXTRA_SESSION_ID)
      if (sessionId == null && action != "schedule_test") return

      val incomingNonce = intent.getStringExtra(EXTRA_INTERNAL_NONCE)
      val scheduleId = intent.getStringExtra(EXTRA_SCHEDULE_ID)
      val resolvedSessionId = sessionId ?: "test_${System.currentTimeMillis()}"
      val resolvedAction = action ?: "show"
      val title = intent.getStringExtra(EXTRA_TITLE) ?: "Kallie"
      val aiPrompt = intent.getStringExtra(EXTRA_AI_PROMPT) ?: ""
      val delaySeconds = intent.getIntExtra(EXTRA_DELAY_SECONDS, 10).coerceIn(3, 300)

      intent.removeExtra(EXTRA_SESSION_ID)
      intent.removeExtra(EXTRA_ACTION)
      intent.removeExtra(EXTRA_SCHEDULE_ID)
      intent.removeExtra(EXTRA_TITLE)
      intent.removeExtra(EXTRA_AI_PROMPT)
      intent.removeExtra(EXTRA_DELAY_SECONDS)
      intent.removeExtra(EXTRA_INTERNAL_NONCE)

      if (resolvedAction == "schedule_test") {
        if (!BuildConfig.DEBUG) return
        KallieScheduleAlarmReceiver.scheduleOneShotCall(
          context.applicationContext,
          resolvedSessionId,
          title,
          aiPrompt,
          delaySeconds * 1_000L,
          scheduleId
        )
        if (context is Activity) {
          context.moveTaskToBack(true)
        }
        return
      }

      // Validate per-install random nonce on exported MainActivity so external apps
      // cannot spoof internal call intents
      val expectedNonce = getOrCreateIntentNonce(context.applicationContext)
      if (incomingNonce != expectedNonce) {
        return
      }

      if (
        resolvedAction == "show" ||
        resolvedAction == "answer" ||
        resolvedAction == "open_active" ||
        resolvedAction == "wake_word"
      ) {
        if (context is Activity) {
          applyLockScreenMode(context, true)
        }
      }

      // Atomically transition ringing -> connecting and cancel 35s missed-call timeout BEFORE React boots
      if (resolvedAction == "answer") {
        KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(context.applicationContext, resolvedSessionId)
        KallieCallStateStore.transitionState(
          context = context.applicationContext,
          sessionId = resolvedSessionId,
          allowedFromStates = setOf("ringing"),
          nextState = "connecting",
          outcomeSource = "native_action",
          writeToJournal = false
        )
      }

      if (resolvedAction == "callback_missed" || resolvedAction == "open_call_history") {
        val missedNotifId = notificationIdFor("missed_$resolvedSessionId", slot = 0)
        NotificationManagerCompat.from(context).cancel(missedNotifId)
        postedMissedNotificationIds.remove(missedNotifId)
      }

      if (resolvedAction == "answer" || resolvedAction == "decline" || resolvedAction == "hangup") {
        KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(context.applicationContext, resolvedSessionId)
        NotificationManagerCompat.from(context).cancel(notificationIdFor(resolvedSessionId, slot = 0))
        untrackIncomingSession(resolvedSessionId)
      }

      emitOrQueueIntent(resolvedAction, resolvedSessionId, title, aiPrompt, scheduleId)
    }

    fun emitIfReactActive(
      action: String,
      sessionId: String,
      title: String,
      aiPrompt: String = "",
      scheduleId: String? = null
    ): Boolean {
      val ctx = activeContextRef?.get() ?: return false
      if (!ctx.hasActiveReactInstance()) return false
      return try {
        val map = Arguments.createMap().apply {
          putString("action", action)
          putString("sessionId", sessionId)
          putString("title", title)
          if (aiPrompt.isNotBlank()) putString("aiPrompt", aiPrompt)
          if (!scheduleId.isNullOrBlank()) putString("scheduleId", scheduleId)
        }
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_INCOMING_INTENT, map)
        true
      } catch (_: Throwable) {
        false
      }
    }

    fun emitOrQueueIntent(
      action: String,
      sessionId: String,
      title: String,
      aiPrompt: String = "",
      scheduleId: String? = null
    ) {
      if (jsIntentListenerReady && emitIfReactActive(action, sessionId, title, aiPrompt, scheduleId)) {
        clearPendingIfMatches(sessionId)
        return
      }
      synchronized(pendingLock) {
        pendingIntent = PendingCallIntent(
          action = action,
          sessionId = sessionId,
          scheduleId = scheduleId,
          title = title,
          aiPrompt = aiPrompt
        )
      }
      emitIfReactActive(action, sessionId, title, aiPrompt, scheduleId)
    }
  }

  private fun createChannelsInternal() {
    ensureChannels(reactContext)
  }

  @ReactMethod
  fun ensureChannels() {
    ensureChannels(reactContext, force = true)
    KallieAlarmReplenishWorker.ensureScheduled(reactContext)
  }

  @ReactMethod
  fun setIntentListenerReady(ready: Boolean) {
    jsIntentListenerReady = ready
  }

  @ReactMethod
  fun setCallLockScreenMode(enabled: Boolean) {
    val activity = reactContext.currentActivity ?: return
    applyLockScreenMode(activity, enabled)
  }

  @ReactMethod
  fun showIncomingCall(
    sessionId: String,
    title: String,
    declineUrl: String?,
    declineToken: String?
  ) {
    showIncomingCallNotification(reactContext, sessionId, title, null, null, null)
  }

  @ReactMethod
  fun scheduleTestCall(delaySeconds: Int, title: String, aiPrompt: String?) {
    val safeDelay = delaySeconds.coerceIn(3, 300)
    val safeTitle = if (title.isBlank()) "Kallie Call" else title
    KallieScheduleAlarmReceiver.scheduleOneShotCall(
      reactContext.applicationContext,
      "test_${System.currentTimeMillis()}",
      safeTitle,
      aiPrompt ?: "",
      safeDelay * 1_000L
    )
  }

  @ReactMethod
  fun moveToBackground() {
    Handler(Looper.getMainLooper()).post {
      try {
        reactContext.currentActivity?.moveTaskToBack(true)
      } catch (_: Throwable) {}
    }
  }

  @ReactMethod
  fun dismissIncomingCall(sessionId: String) {
    val manager = NotificationManagerCompat.from(reactContext)
    if (sessionId.isBlank()) {
      val snapshot = ArrayList(activeIncomingSessions)
      activeIncomingSessions.clear()
      for (sid in snapshot) {
        KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, sid)
        manager.cancel(notificationIdFor(sid, slot = 0))
      }
      clearPendingIfMatches("")
    } else {
      KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, sessionId)
      manager.cancel(notificationIdFor(sessionId, slot = 0))
      untrackIncomingSession(sessionId)
      clearPendingIfMatches(sessionId)
    }
  }

  @ReactMethod
  fun peekPendingCallEvents(promise: Promise) {
    try {
      promise.resolve(KallieCallStateStore.peekPendingEventsJson(reactContext))
    } catch (_: Throwable) {
      promise.resolve("[]")
    }
  }

  @ReactMethod
  fun ackPendingCallEvents(sessionIdsJson: String, promise: Promise) {
    try {
      val arr = JSONArray(sessionIdsJson)
      val ids = mutableListOf<String>()
      for (i in 0 until arr.length()) {
        val sid = arr.optString(i, "")
        if (sid.isNotBlank()) ids.add(sid)
      }
      KallieCallStateStore.ackPendingEvents(reactContext, ids)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun transitionCallState(
    sessionId: String,
    nextState: String,
    reason: String?,
    outcomeSource: String?,
    writeJournal: Boolean,
    promise: Promise
  ) {
    try {
      if (nextState != "ringing") {
        KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, sessionId)
      }
      val updated = KallieCallStateStore.transitionState(
        context = reactContext,
        sessionId = sessionId,
        allowedFromStates = null,
        nextState = nextState,
        failureReason = reason,
        outcomeSource = outcomeSource,
        endedAtMs = System.currentTimeMillis(),
        writeToJournal = writeJournal
      )
      promise.resolve(updated != null)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun cancelRingingCallForSchedule(scheduleId: String, reason: String?) {
    if (scheduleId.isBlank()) return
    val ringing = KallieCallStateStore.getActiveRingingForSchedule(reactContext, scheduleId)
    val manager = NotificationManagerCompat.from(reactContext)
    for (rec in ringing) {
      KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, rec.sessionId)
      KallieCallStateStore.transitionState(
        context = reactContext,
        sessionId = rec.sessionId,
        allowedFromStates = setOf("ringing"),
        nextState = "cancelled",
        failureReason = reason ?: "schedule_cancelled",
        outcomeSource = "schedule_cancelled",
        endedAtMs = System.currentTimeMillis(),
        writeToJournal = true
      )
      manager.cancel(notificationIdFor(rec.sessionId, slot = 0))
      untrackIncomingSession(rec.sessionId)
      clearPendingIfMatches(rec.sessionId)
      emitIfReactActive("decline", rec.sessionId, rec.title, rec.aiPrompt, rec.scheduleId)
    }
  }

  @ReactMethod
  fun triggerMissedCallTimeoutIfRinging(sessionId: String) {
    if (sessionId.isBlank()) return
    val missed = KallieCallStateStore.transitionToMissedIfRinging(
      context = reactContext,
      sessionId = sessionId,
      endedAtMs = System.currentTimeMillis(),
      outcomeSource = "js_timeout_fallback"
    ) ?: return
    KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, sessionId)
    NotificationManagerCompat.from(reactContext)
      .cancel(notificationIdFor(sessionId, slot = 0))
    untrackIncomingSession(sessionId)
    clearPendingIfMatches(sessionId)
    showMissedCallNotification(reactContext, missed)
    emitIfReactActive("missed_timeout", sessionId, missed.title, missed.aiPrompt, missed.scheduleId)
  }

  @ReactMethod
  fun clearMissedCallNotifications() {
    val manager = NotificationManagerCompat.from(reactContext)
    val snapshot = ArrayList(postedMissedNotificationIds)
    postedMissedNotificationIds.clear()
    for (id in snapshot) {
      try {
        manager.cancel(id)
      } catch (_: Throwable) {}
    }
  }

  @ReactMethod
  fun clearAllCallStateAndJournal() {
    clearMissedCallNotifications()
    KallieCallStateStore.clearAll(reactContext)
  }

  @ReactMethod
  fun startCallForegroundService(sessionId: String, title: String, promise: Promise) {
    if (!KallieCallForegroundService.hasMicrophonePermission(reactContext)) {
      promise.resolve(false)
      return
    }
    createChannelsInternal()
    if (sessionId.isNotBlank()) {
      KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(reactContext, sessionId)
      KallieCallStateStore.transitionState(
        context = reactContext,
        sessionId = sessionId,
        allowedFromStates = setOf("ringing"),
        nextState = "connecting",
        outcomeSource = "voice_session",
        writeToJournal = false
      )
      NotificationManagerCompat.from(reactContext).cancel(notificationIdFor(sessionId, slot = 0))
      untrackIncomingSession(sessionId)
    }
    val settled = AtomicBoolean(false)
    val mainHandler = Handler(Looper.getMainLooper())
    var startToken = -1L

    val timeoutRunnable = Runnable {
      if (settled.compareAndSet(false, true)) {
        val running = KallieCallForegroundService.isForegroundRunning
        if (!running) {
          if (startToken > 0L) {
            KallieCallForegroundService.cancelPendingStart(reactContext, startToken)
          }
          KallieHeadlessKeepAlive.release(KallieCallForegroundService.KEEP_ALIVE_OWNER)
        }
        promise.resolve(running)
      }
    }
    mainHandler.postDelayed(timeoutRunnable, FGS_START_TIMEOUT_MS)

    KallieHeadlessKeepAlive.acquire(KallieCallForegroundService.KEEP_ALIVE_OWNER)
    startToken = KallieCallForegroundService.start(
      reactContext,
      sessionId,
      if (title.isBlank()) "Kallie" else title
    ) { started ->
      mainHandler.removeCallbacks(timeoutRunnable)
      if (!started) {
        KallieHeadlessKeepAlive.release(KallieCallForegroundService.KEEP_ALIVE_OWNER)
      }
      if (settled.compareAndSet(false, true)) {
        promise.resolve(started)
      }
    }
    if (startToken <= 0L) {
      mainHandler.removeCallbacks(timeoutRunnable)
      KallieHeadlessKeepAlive.release(KallieCallForegroundService.KEEP_ALIVE_OWNER)
      if (settled.compareAndSet(false, true)) {
        promise.resolve(false)
      }
    }
  }

  @ReactMethod
  fun stopCallForegroundService() {
    KallieHeadlessKeepAlive.release(KallieCallForegroundService.KEEP_ALIVE_OWNER)
    KallieCallForegroundService.stop(reactContext)
  }

  @ReactMethod
  fun getActiveCallSessionId(promise: Promise) {
    promise.resolve(KallieCallForegroundService.activeSessionId)
  }

  @ReactMethod
  fun showReminderNotification(scheduleId: String, title: String, body: String) {
    createChannelsInternal()
    val prefs = reactContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val dedupePrefKey = "delivered_rem_$scheduleId"
    if (prefs.getLong(dedupePrefKey, 0L) > 0L) {
      return
    }
    prefs.edit().putLong(dedupePrefKey, System.currentTimeMillis()).apply()

    val notifId = notificationIdFor("reminder_$scheduleId", slot = 0)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    val openIntent = Intent(reactContext, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val pendingOpen = PendingIntent.getActivity(reactContext, notifId, openIntent, flags)

    val notification = NotificationCompat.Builder(reactContext, CHANNEL_REMINDERS)
      .setSmallIcon(getNotificationSmallIcon(reactContext))
      .setContentTitle(if (title.isBlank()) "Kallie" else title)
      .setContentText(body)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setAutoCancel(true)
      .setContentIntent(pendingOpen)
      .build()

    try {
      NotificationManagerCompat.from(reactContext).notify(notifId, notification)
    } catch (_: SecurityException) {}
  }

  @ReactMethod
  fun syncLocalReminderAlarms(alarmsJson: String) {
    createChannelsInternal()
    KallieScheduleAlarmReceiver.syncAlarmsFromJson(reactContext, alarmsJson)
  }

  @ReactMethod
  fun syncAllActiveSchedules(schedulesJson: String) {
    KallieScheduleAlarmReceiver.syncAllActiveSchedulesJson(reactContext, schedulesJson)
  }

  @ReactMethod
  fun setKeepScreenOn(enabled: Boolean) {
    Handler(Looper.getMainLooper()).post {
      try {
        val window = reactContext.currentActivity?.window ?: return@post
        if (enabled) {
          window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      } catch (_: Throwable) {}
    }
  }

  private fun takePendingIntentLocked(): PendingCallIntent? {
    synchronized(pendingLock) {
      val current = pendingIntent ?: return null
      pendingIntent = null
      return current
    }
  }

  private fun pendingToWritableMap(item: PendingCallIntent): com.facebook.react.bridge.WritableMap {
    return Arguments.createMap().apply {
      putString("action", item.action)
      putString("sessionId", item.sessionId)
      putString("title", item.title)
      if (item.aiPrompt.isNotBlank()) putString("aiPrompt", item.aiPrompt)
      if (!item.scheduleId.isNullOrBlank()) putString("scheduleId", item.scheduleId)
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun consumePendingCallIntentSync(): com.facebook.react.bridge.WritableMap? {
    val item = takePendingIntentLocked() ?: return null
    return pendingToWritableMap(item)
  }

  @ReactMethod
  fun consumePendingCallIntent(promise: Promise) {
    val item = takePendingIntentLocked()
    if (item == null) {
      promise.resolve(null)
      return
    }
    promise.resolve(pendingToWritableMap(item))
  }

  @ReactMethod
  fun canUseFullScreenIntent(promise: Promise) {
    if (Build.VERSION.SDK_INT >= 34) {
      val manager = reactContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      promise.resolve(manager.canUseFullScreenIntent())
    } else {
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun openFullScreenIntentSettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= 34) {
        Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, reactContext.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun openNotificationSettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, reactContext.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun canScheduleExactAlarms(promise: Promise) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val am = reactContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
      promise.resolve(am?.canScheduleExactAlarms() == true)
    } else {
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun openExactAlarmSettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun isIgnoringBatteryOptimizations(promise: Promise) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      val pm = reactContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      promise.resolve(pm?.isIgnoringBatteryOptimizations(reactContext.packageName) == true)
    } else {
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun openBatteryOptimizationSettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun canDrawOverlays(promise: Promise) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      promise.resolve(Settings.canDrawOverlays(reactContext))
    } else {
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun openOverlaySettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.parse("package:${reactContext.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }
}

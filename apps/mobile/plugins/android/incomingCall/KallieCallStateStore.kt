package com.kallie.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * Single atomic native source of truth for incoming/active call lifecycle states and
 * crash-safe terminal call-event journaling across cold BroadcastReceiver processes.
 *
 * All mutations hold [stateLock] and commit synchronously via SharedPreferences.Editor.commit()
 * so state is never lost when Android terminates a cold receiver immediately after onReceive().
 */
object KallieCallStateStore {
  private const val KEY_STATE_PREFIX = "call_state_"
  private const val KEY_ACTIVE_RINGING = "active_ringing_sessions_v1"
  private const val KEY_PENDING_JOURNAL = "pending_call_events_v1"
  private const val MAX_JOURNAL_ENTRIES = 100
  private const val STATE_TTL_MS = 7L * 24L * 60L * 60L * 1000L

  val TERMINAL_STATES: Set<String> = setOf(
    "missed",
    "declined",
    "answered",
    "failed",
    "cancelled"
  )

  private val stateLock = Any()

  data class CallStateRecord(
    val sessionId: String,
    val scheduleId: String?,
    val dedupeKey: String?,
    val title: String,
    val aiPrompt: String,
    val state: String,
    val rangAtMs: Long,
    val timeoutAtMs: Long,
    val endedAtMs: Long,
    val updatedAtMs: Long,
    val failureReason: String?,
    val outcomeSource: String?
  ) {
    fun toJson(): JSONObject = JSONObject().apply {
      put("sessionId", sessionId)
      if (!scheduleId.isNullOrBlank()) put("scheduleId", scheduleId)
      if (!dedupeKey.isNullOrBlank()) put("dedupeKey", dedupeKey)
      put("title", title)
      if (aiPrompt.isNotBlank()) put("aiPrompt", aiPrompt)
      put("state", state)
      put("status", state)
      put("rangAtMs", rangAtMs)
      put("timeoutAtMs", timeoutAtMs)
      put("endedAtMs", endedAtMs)
      put("updatedAtMs", updatedAtMs)
      if (!failureReason.isNullOrBlank()) put("failureReason", failureReason)
      if (!outcomeSource.isNullOrBlank()) put("outcomeSource", outcomeSource)
    }

    companion object {
      fun fromJson(obj: JSONObject): CallStateRecord? {
        val sid = obj.optString("sessionId", "")
        val state = obj.optString("state", "")
        if (sid.isBlank() || state.isBlank()) return null
        return CallStateRecord(
          sessionId = sid,
          scheduleId = obj.optString("scheduleId", "").ifBlank { null },
          dedupeKey = obj.optString("dedupeKey", "").ifBlank { null },
          title = obj.optString("title", "Kallie"),
          aiPrompt = obj.optString("aiPrompt", ""),
          state = state,
          rangAtMs = obj.optLong("rangAtMs", 0L),
          timeoutAtMs = obj.optLong("timeoutAtMs", 0L),
          endedAtMs = obj.optLong("endedAtMs", 0L),
          updatedAtMs = obj.optLong("updatedAtMs", 0L),
          failureReason = obj.optString("failureReason", "").ifBlank { null },
          outcomeSource = obj.optString("outcomeSource", "").ifBlank { null }
        )
      }
    }
  }

  private fun prefs(context: Context) =
    context.applicationContext.getSharedPreferences(
      KallieIncomingCallModule.PREFS_NAME,
      Context.MODE_PRIVATE
    )

  private fun readRecordLocked(context: Context, sessionId: String): CallStateRecord? {
    val raw = prefs(context).getString("$KEY_STATE_PREFIX$sessionId", null) ?: return null
    return try {
      CallStateRecord.fromJson(JSONObject(raw))
    } catch (_: Throwable) {
      null
    }
  }

  private fun readActiveRingingLocked(context: Context): MutableSet<String> {
    val out = LinkedHashSet<String>()
    val raw = prefs(context).getString(KEY_ACTIVE_RINGING, "[]") ?: "[]"
    try {
      val arr = JSONArray(raw)
      for (i in 0 until arr.length()) {
        val sid = arr.optString(i, "")
        if (sid.isNotBlank()) out.add(sid)
      }
    } catch (_: Throwable) {
      // Ignore malformed legacy entry
    }
    return out
  }

  private fun readJournalLocked(context: Context): JSONObject {
    val raw = prefs(context).getString(KEY_PENDING_JOURNAL, "{}") ?: "{}"
    return try {
      JSONObject(raw)
    } catch (_: Throwable) {
      JSONObject()
    }
  }

  private fun upsertJournalLocked(journal: JSONObject, record: CallStateRecord) {
    journal.put(record.sessionId, record.toJson())
    if (journal.length() <= MAX_JOURNAL_ENTRIES) return
    val keys = mutableListOf<Pair<String, Long>>()
    val iter = journal.keys()
    while (iter.hasNext()) {
      val k = iter.next()
      val ts = journal.optJSONObject(k)?.optLong("updatedAtMs", 0L) ?: 0L
      keys.add(k to ts)
    }
    keys.sortBy { it.second }
    val toRemove = keys.size - MAX_JOURNAL_ENTRIES
    for (i in 0 until toRemove) {
      journal.remove(keys[i].first)
    }
  }

  fun getRecord(context: Context, sessionId: String): CallStateRecord? {
    if (sessionId.isBlank()) return null
    synchronized(stateLock) {
      return readRecordLocked(context, sessionId)
    }
  }

  /**
   * Marks an incoming call as actively ringing ONLY after notification delivery has been
   * verified. Fails atomically if this session already reached a terminal state.
   */
  fun recordRinging(
    context: Context,
    sessionId: String,
    scheduleId: String?,
    dedupeKey: String?,
    title: String,
    aiPrompt: String,
    rangAtMs: Long,
    timeoutAtMs: Long
  ): Boolean {
    if (sessionId.isBlank()) return false
    synchronized(stateLock) {
      val existing = readRecordLocked(context, sessionId)
      if (existing != null && existing.state in TERMINAL_STATES) {
        return false
      }
      val record = CallStateRecord(
        sessionId = sessionId,
        scheduleId = scheduleId?.ifBlank { null },
        dedupeKey = dedupeKey?.ifBlank { null },
        title = title.ifBlank { "Kallie" },
        aiPrompt = aiPrompt,
        state = "ringing",
        rangAtMs = rangAtMs,
        timeoutAtMs = timeoutAtMs,
        endedAtMs = 0L,
        updatedAtMs = rangAtMs,
        failureReason = null,
        outcomeSource = null
      )
      val activeRinging = readActiveRingingLocked(context)
      activeRinging.add(sessionId)
      val arr = JSONArray()
      activeRinging.forEach { arr.put(it) }

      prefs(context).edit()
        .putString("$KEY_STATE_PREFIX$sessionId", record.toJson().toString())
        .putString(KEY_ACTIVE_RINGING, arr.toString())
        .commit()
      return true
    }
  }

  /**
   * Records a pre-ring terminal outcome (`failed` or `cancelled`) directly into state + journal
   * without ever entering `ringing`, guaranteeing it can never become a false `missed` call.
   */
  fun recordPreRingTerminal(
    context: Context,
    sessionId: String,
    scheduleId: String?,
    dedupeKey: String?,
    title: String,
    aiPrompt: String,
    status: String,
    failureReason: String?,
    outcomeSource: String,
    nowMs: Long = System.currentTimeMillis()
  ): Boolean {
    if (sessionId.isBlank() || status !in TERMINAL_STATES || status == "missed") return false
    synchronized(stateLock) {
      val existing = readRecordLocked(context, sessionId)
      if (existing != null && existing.state in TERMINAL_STATES) {
        return false
      }
      val record = CallStateRecord(
        sessionId = sessionId,
        scheduleId = scheduleId?.ifBlank { null },
        dedupeKey = dedupeKey?.ifBlank { null },
        title = title.ifBlank { "Kallie" },
        aiPrompt = aiPrompt,
        state = status,
        rangAtMs = 0L,
        timeoutAtMs = 0L,
        endedAtMs = nowMs,
        updatedAtMs = nowMs,
        failureReason = failureReason,
        outcomeSource = outcomeSource
      )
      val journal = readJournalLocked(context)
      upsertJournalLocked(journal, record)
      prefs(context).edit()
        .putString("$KEY_STATE_PREFIX$sessionId", record.toJson().toString())
        .putString(KEY_PENDING_JOURNAL, journal.toString())
        .commit()
      return true
    }
  }

  /**
   * Atomic CAS transition. Enforces the write-once terminal invariant:
   * - Never overwrites an existing terminal state.
   * - Transition into `missed` strictly requires current state == `ringing`.
   */
  fun transitionState(
    context: Context,
    sessionId: String,
    allowedFromStates: Set<String>?,
    nextState: String,
    failureReason: String? = null,
    outcomeSource: String? = null,
    endedAtMs: Long = System.currentTimeMillis(),
    writeToJournal: Boolean = nextState in TERMINAL_STATES
  ): CallStateRecord? {
    if (sessionId.isBlank() || nextState.isBlank()) return null
    synchronized(stateLock) {
      val existing = readRecordLocked(context, sessionId)
      if (existing != null && existing.state in TERMINAL_STATES) {
        return null
      }
      if (nextState == "missed" && existing?.state != "ringing") {
        return null
      }
      if (allowedFromStates != null) {
        val currentState = existing?.state ?: ""
        if (currentState !in allowedFromStates) {
          return null
        }
      }

      val nowMs = endedAtMs.coerceAtLeast(System.currentTimeMillis())
      val updated = CallStateRecord(
        sessionId = sessionId,
        scheduleId = existing?.scheduleId,
        dedupeKey = existing?.dedupeKey,
        title = existing?.title ?: "Kallie",
        aiPrompt = existing?.aiPrompt ?: "",
        state = nextState,
        rangAtMs = existing?.rangAtMs ?: 0L,
        timeoutAtMs = existing?.timeoutAtMs ?: 0L,
        endedAtMs = if (nextState in TERMINAL_STATES) endedAtMs else 0L,
        updatedAtMs = nowMs,
        failureReason = failureReason ?: existing?.failureReason,
        outcomeSource = outcomeSource ?: existing?.outcomeSource
      )

      val editor = prefs(context).edit()
      editor.putString("$KEY_STATE_PREFIX$sessionId", updated.toJson().toString())

      if (nextState != "ringing") {
        val activeRinging = readActiveRingingLocked(context)
        if (activeRinging.remove(sessionId)) {
          val arr = JSONArray()
          activeRinging.forEach { arr.put(it) }
          editor.putString(KEY_ACTIVE_RINGING, arr.toString())
        }
      }

      if (writeToJournal && nextState in TERMINAL_STATES) {
        val journal = readJournalLocked(context)
        upsertJournalLocked(journal, updated)
        editor.putString(KEY_PENDING_JOURNAL, journal.toString())
      }

      editor.commit()
      return updated
    }
  }

  fun transitionToMissedIfRinging(
    context: Context,
    sessionId: String,
    endedAtMs: Long = System.currentTimeMillis(),
    outcomeSource: String = "native_timeout"
  ): CallStateRecord? {
    return transitionState(
      context = context,
      sessionId = sessionId,
      allowedFromStates = setOf("ringing"),
      nextState = "missed",
      failureReason = null,
      outcomeSource = outcomeSource,
      endedAtMs = endedAtMs,
      writeToJournal = true
    )
  }

  fun getActiveRingingForSchedule(context: Context, scheduleId: String): List<CallStateRecord> {
    if (scheduleId.isBlank()) return emptyList()
    synchronized(stateLock) {
      val active = readActiveRingingLocked(context)
      val matches = mutableListOf<CallStateRecord>()
      for (sid in active) {
        val rec = readRecordLocked(context, sid) ?: continue
        if (rec.state == "ringing" && rec.scheduleId == scheduleId) {
          matches.add(rec)
        }
      }
      return matches
    }
  }

  /**
   * Resolves any ringing sessions interrupted by a device reboot. Sessions whose 35s ring window
   * had already elapsed become `missed`; sessions interrupted mid-ring become `cancelled`.
   */
  fun sweepActiveRingingOnBoot(
    context: Context,
    nowMs: Long = System.currentTimeMillis()
  ): List<CallStateRecord> {
    synchronized(stateLock) {
      val active = readActiveRingingLocked(context)
      if (active.isEmpty()) return emptyList()
      val missedRecords = mutableListOf<CallStateRecord>()
      val journal = readJournalLocked(context)
      val editor = prefs(context).edit()

      for (sid in active) {
        val rec = readRecordLocked(context, sid) ?: continue
        if (rec.state != "ringing") continue
        val alreadyExpired = rec.timeoutAtMs > 0L && nowMs >= rec.timeoutAtMs
        val resolved = rec.copy(
          state = if (alreadyExpired) "missed" else "cancelled",
          endedAtMs = if (alreadyExpired) rec.timeoutAtMs else nowMs,
          updatedAtMs = nowMs,
          failureReason = if (alreadyExpired) null else "device_rebooted",
          outcomeSource = "native_timeout"
        )
        editor.putString("$KEY_STATE_PREFIX$sid", resolved.toJson().toString())
        upsertJournalLocked(journal, resolved)
        if (alreadyExpired) {
          missedRecords.add(resolved)
        }
      }

      editor.putString(KEY_ACTIVE_RINGING, "[]")
      editor.putString(KEY_PENDING_JOURNAL, journal.toString())
      editor.commit()
      return missedRecords
    }
  }

  fun peekPendingEventsJson(context: Context): String {
    synchronized(stateLock) {
      val journal = readJournalLocked(context)
      val arr = JSONArray()
      val iter = journal.keys()
      while (iter.hasNext()) {
        val k = iter.next()
        val item = journal.optJSONObject(k) ?: continue
        arr.put(item)
      }
      return arr.toString()
    }
  }

  fun ackPendingEvents(context: Context, sessionIds: Collection<String>) {
    if (sessionIds.isEmpty()) return
    synchronized(stateLock) {
      val journal = readJournalLocked(context)
      var changed = false
      for (sid in sessionIds) {
        if (journal.has(sid)) {
          journal.remove(sid)
          changed = true
        }
      }
      if (changed) {
        prefs(context).edit()
          .putString(KEY_PENDING_JOURNAL, journal.toString())
          .commit()
      }
    }
  }

  fun pruneOldStates(context: Context, nowMs: Long = System.currentTimeMillis()) {
    val cutoff = nowMs - STATE_TTL_MS
    synchronized(stateLock) {
      val all = prefs(context).all
      val editor = prefs(context).edit()
      var removed = false
      for ((key, value) in all) {
        if (!key.startsWith(KEY_STATE_PREFIX)) continue
        val raw = value as? String ?: continue
        try {
          val obj = JSONObject(raw)
          val updated = obj.optLong("updatedAtMs", 0L)
          val state = obj.optString("state", "")
          if (state in TERMINAL_STATES && updated > 0L && updated < cutoff) {
            editor.remove(key)
            removed = true
          }
        } catch (_: Throwable) {
          editor.remove(key)
          removed = true
        }
      }
      if (removed) {
        editor.apply()
      }
    }
  }

  fun clearAll(context: Context) {
    synchronized(stateLock) {
      val all = prefs(context).all
      val editor = prefs(context).edit()
      for (key in all.keys) {
        if (
          key.startsWith(KEY_STATE_PREFIX) ||
          key == KEY_ACTIVE_RINGING ||
          key == KEY_PENDING_JOURNAL
        ) {
          editor.remove(key)
        }
      }
      editor.commit()
    }
  }
}

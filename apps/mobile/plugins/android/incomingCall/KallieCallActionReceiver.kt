package com.kallie.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat

/**
 * Handles local notification action broadcasts (Decline incoming call, Android 14+ notification
 * swipe dismissal, and Hang Up active call) atomically via [KallieCallStateStore] without opening UI.
 */
class KallieCallActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val sessionId = intent.getStringExtra(KallieIncomingCallModule.EXTRA_SESSION_ID) ?: return
    val action = intent.getStringExtra(KallieIncomingCallModule.EXTRA_ACTION) ?: "decline"
    val title = intent.getStringExtra(KallieIncomingCallModule.EXTRA_TITLE) ?: "Kallie"
    val aiPrompt = intent.getStringExtra(KallieIncomingCallModule.EXTRA_AI_PROMPT) ?: ""
    val scheduleId = intent.getStringExtra(KallieIncomingCallModule.EXTRA_SCHEDULE_ID)

    when (action) {
      "decline" -> handleDecline(context, sessionId, scheduleId, null)
      "notification_dismissed" -> handleNotificationDismissed(context, sessionId, scheduleId)
      "hangup" -> handleHangUp(context, sessionId)
      else -> {
        NotificationManagerCompat.from(context)
          .cancel(KallieIncomingCallModule.notificationIdFor(sessionId, slot = 0))
        KallieIncomingCallModule.emitOrQueueIntent(action, sessionId, title, aiPrompt, scheduleId)
      }
    }
  }

  private fun handleDecline(
    context: Context,
    sessionId: String,
    scheduleId: String?,
    reason: String?
  ) {
    // 1. Cancel 35s missed-call timeout alarm immediately before recording declined state
    KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(context, sessionId)
    KallieCallStateStore.transitionState(
      context = context,
      sessionId = sessionId,
      allowedFromStates = setOf("ringing"),
      nextState = "declined",
      failureReason = reason,
      outcomeSource = "native_action",
      endedAtMs = System.currentTimeMillis(),
      writeToJournal = true
    )

    // 2. Immediately stop ringing and dismiss notification without opening any UI
    NotificationManagerCompat.from(context)
      .cancel(KallieIncomingCallModule.notificationIdFor(sessionId, slot = 0))
    KallieIncomingCallModule.untrackIncomingSession(sessionId)
    KallieIncomingCallModule.clearPendingIfMatches(sessionId)

    // 3. Notify active JS runtime if mounted so in-app modal/state stays synchronized
    KallieIncomingCallModule.emitIfReactActive("decline", sessionId, "", "", scheduleId)
  }

  /**
   * Handles Android 14+ swipe-away of an ongoing CallStyle notification via setDeleteIntent:
   * - Early user swipe (< 33.5s) while still ringing -> classify as explicit `declined`.
   * - Late dismissal (>= 33.5s, e.g. OS setTimeoutAfter) -> trigger missed-call timeout CAS.
   */
  private fun handleNotificationDismissed(
    context: Context,
    sessionId: String,
    scheduleId: String?
  ) {
    val rec = KallieCallStateStore.getRecord(context, sessionId) ?: return
    if (rec.state != "ringing") return
    val elapsedMs = System.currentTimeMillis() - rec.rangAtMs
    if (rec.rangAtMs > 0L && elapsedMs < 33_500L) {
      handleDecline(context, sessionId, scheduleId ?: rec.scheduleId, "notification_swiped")
    } else {
      val missed = KallieCallStateStore.transitionToMissedIfRinging(
        context = context,
        sessionId = sessionId,
        endedAtMs = System.currentTimeMillis(),
        outcomeSource = "native_timeout"
      ) ?: return
      KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(context, sessionId)
      KallieIncomingCallModule.untrackIncomingSession(sessionId)
      KallieIncomingCallModule.clearPendingIfMatches(sessionId)
      KallieIncomingCallModule.showMissedCallNotification(context, missed)
      KallieIncomingCallModule.emitIfReactActive(
        action = "missed_timeout",
        sessionId = sessionId,
        title = missed.title,
        aiPrompt = missed.aiPrompt,
        scheduleId = missed.scheduleId
      )
    }
  }

  private fun handleHangUp(context: Context, sessionId: String) {
    KallieScheduleAlarmReceiver.cancelMissedCallTimeoutAlarm(context, sessionId)
    KallieCallForegroundService.stop(context)
    NotificationManagerCompat.from(context)
      .cancel(KallieIncomingCallModule.notificationIdFor(sessionId, slot = 0))
    KallieIncomingCallModule.untrackIncomingSession(sessionId)
    KallieIncomingCallModule.clearPendingIfMatches(sessionId)

    // Emit to live JS runtime only — never re-queue a stale "hangup" into pendingIntent
    KallieIncomingCallModule.emitIfReactActive("hangup", sessionId, "")
  }
}

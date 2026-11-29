package com.kallie.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Short-lived Android Foreground Service (foregroundServiceType="shortService")
 * used when Text Chat initiates cross-app automation outside an active voice call.
 *
 * Keeps the process unfrozen after open_app backgrounds Kallie and handles Android 14/15
 * shortService onTimeout() cleanly without crashing with RemoteServiceException.
 */
class KallieAutomationForegroundService : Service() {
  companion object {
    const val CHANNEL_AUTOMATION = "kallie_background_automation"
    const val NOTIFICATION_ID = 44012
    const val ACTION_START = "com.kallie.app.action.START_CHAT_AUTOMATION"
    const val ACTION_STOP = "com.kallie.app.action.STOP_CHAT_AUTOMATION"
    const val EXTRA_LABEL = "kallie_automation_label"
    const val OWNER_KEY = "chat_automation"

    @Volatile
    var isRunning: Boolean = false
      private set

    fun start(context: Context, label: String? = null): Boolean {
      val intent = Intent(context, KallieAutomationForegroundService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_LABEL, label?.takeIf { it.isNotBlank() } ?: "Kallie is completing your action…")
      }
      return try {
        ContextCompat.startForegroundService(context, intent)
        true
      } catch (_: Throwable) {
        false
      }
    }

    fun stop(context: Context) {
      isRunning = false
      KallieHeadlessKeepAlive.release(OWNER_KEY)
      try {
        context.stopService(Intent(context, KallieAutomationForegroundService::class.java))
      } catch (_: Throwable) {
        // Ignore if service was not running
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      isRunning = false
      KallieHeadlessKeepAlive.release(OWNER_KEY)
      stopSelf()
      return START_NOT_STICKY
    }

    val label = intent?.getStringExtra(EXTRA_LABEL)?.takeIf { it.isNotBlank() }
      ?: "Kallie is completing your action…"

    ensureChannel()
    val notification = buildNotification(label)

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceCompat.startForeground(
          this,
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      isRunning = true
      KallieHeadlessKeepAlive.acquire(OWNER_KEY)
    } catch (_: Throwable) {
      isRunning = false
      KallieHeadlessKeepAlive.release(OWNER_KEY)
      stopSelf()
    }

    return START_NOT_STICKY
  }

  // Android 14 (API 34) shortService timeout callback
  override fun onTimeout(startId: Int) {
    handleShortServiceTimeout()
  }

  // Android 15+ (API 35+) typed FGS timeout callback
  override fun onTimeout(startId: Int, fgsType: Int) {
    handleShortServiceTimeout()
  }

  private fun handleShortServiceTimeout() {
    isRunning = false
    KallieHeadlessKeepAlive.release(OWNER_KEY)
    KalliePhoneControlModule.emitAutomationTimeout()
    stopSelf()
  }

  override fun onDestroy() {
    isRunning = false
    KallieHeadlessKeepAlive.release(OWNER_KEY)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Throwable) {
      // Ignore stopForeground teardown errors
    }
    super.onDestroy()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    if (manager.getNotificationChannel(CHANNEL_AUTOMATION) != null) return
    val channel = NotificationChannel(
      CHANNEL_AUTOMATION,
      "Background Phone Actions",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Shown briefly while Kallie completes a cross-app action."
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(label: String): Notification {
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val openIntent = Intent(this, MainActivity::class.java).apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
      )
    }
    val openPendingIntent = PendingIntent.getActivity(this, NOTIFICATION_ID, openIntent, flags)

    return NotificationCompat.Builder(this, CHANNEL_AUTOMATION)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("Kallie")
      .setContentText(label)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setOngoing(true)
      .setSilent(true)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(openPendingIntent)
      .build()
  }
}

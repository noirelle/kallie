package com.kallie.app

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

class KallieCallForegroundService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var instanceSessionId: String? = null
  private var instanceStartToken: Long = 0L

  companion object {
    const val CHANNEL_ONGOING_CALLS = "kallie_ongoing_calls_v2"
    const val LEGACY_CHANNEL_ONGOING_CALLS = "kallie_ongoing_calls"
    const val ONGOING_NOTIFICATION_ID = 44001
    const val ACTION_START = "com.kallie.app.action.START_ONGOING_CALL"
    const val ACTION_STOP = "com.kallie.app.action.STOP_ONGOING_CALL"
    const val EXTRA_START_TOKEN = "kallie_fgs_start_token"
    const val KEEP_ALIVE_OWNER = "voice_call"

    @Volatile
    var activeSessionId: String? = null
      private set

    @Volatile
    var isForegroundRunning: Boolean = false
      private set

    @Volatile
    private var activeStartToken: Long = 0L

    @Volatile
    private var cancelledThroughToken: Long = 0L

    private val startTokenGenerator = AtomicLong(0L)
    private val readyListeners = CopyOnWriteArrayList<Pair<Long, (Boolean) -> Unit>>()

    private fun notifyReadyListenersForToken(token: Long, started: Boolean) {
      val snapshot = ArrayList(readyListeners)
      for (entry in snapshot) {
        if (entry.first == token || token <= 0L) {
          readyListeners.remove(entry)
          try {
            entry.second(started)
          } catch (_: Throwable) {}
        }
      }
    }

    private fun notifyPendingUpToToken(maxToken: Long, started: Boolean) {
      val snapshot = ArrayList(readyListeners)
      for (entry in snapshot) {
        if (entry.first <= maxToken) {
          readyListeners.remove(entry)
          try {
            entry.second(started)
          } catch (_: Throwable) {}
        }
      }
    }

    fun hasMicrophonePermission(context: Context): Boolean {
      return ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.RECORD_AUDIO
      ) == PackageManager.PERMISSION_GRANTED
    }

    /**
     * Initiates microphone+mediaPlayback foreground service promotion and returns the
     * generation token (> 0) for this start request, or -1L if initiation failed.
     */
    fun start(
      context: Context,
      sessionId: String,
      title: String,
      onReady: ((Boolean) -> Unit)? = null
    ): Long {
      // CRITICAL (Android 12-16): NEVER invoke startForegroundService() unless RECORD_AUDIO
      // is already granted; otherwise onStartCommand cannot enter microphone FGS.
      if (!hasMicrophonePermission(context)) {
        onReady?.invoke(false)
        return -1L
      }
      if (isForegroundRunning && activeSessionId == sessionId && sessionId.isNotBlank()) {
        onReady?.invoke(true)
        return activeStartToken.coerceAtLeast(1L)
      }
      val token = startTokenGenerator.incrementAndGet()
      val listenerEntry = onReady?.let { Pair(token, it) }
      if (listenerEntry != null) {
        readyListeners.add(listenerEntry)
      }
      val intent = Intent(context, KallieCallForegroundService::class.java).apply {
        action = ACTION_START
        putExtra(KallieIncomingCallModule.EXTRA_SESSION_ID, sessionId)
        putExtra(KallieIncomingCallModule.EXTRA_TITLE, title)
        putExtra(EXTRA_START_TOKEN, token)
      }
      return try {
        ContextCompat.startForegroundService(context, intent)
        token
      } catch (_: Throwable) {
        if (listenerEntry != null) {
          readyListeners.remove(listenerEntry)
          onReady(false)
        }
        -1L
      }
    }

    /**
     * Cancels a timed-out or aborted in-flight start token safely without racing a newer start.
     * If onStartCommand has not yet run for this token, it will see cancelledThroughToken and
     * promote minimally + stopSelf() cleanly to avoid ForegroundServiceDidNotStartInTimeException.
     */
    fun cancelPendingStart(context: Context, token: Long) {
      if (token <= 0L) return
      if (token > cancelledThroughToken) {
        cancelledThroughToken = token
      }
      notifyReadyListenersForToken(token, false)
      if (isForegroundRunning && activeStartToken == token) {
        stop(context)
      } else if (!isForegroundRunning) {
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      }
    }

    fun stop(context: Context) {
      val currentToken = startTokenGenerator.get()
      if (currentToken > cancelledThroughToken) {
        cancelledThroughToken = currentToken
      }
      activeSessionId = null
      isForegroundRunning = false
      activeStartToken = 0L
      KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      KallieWakeWordForegroundService.resumeAfterCall(context)
      notifyPendingUpToToken(currentToken, false)
      try {
        context.stopService(Intent(context, KallieCallForegroundService::class.java))
      } catch (_: Throwable) {
        // Ignore if service was not running
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun promoteMinimalFallbackBeforeStop(notification: Notification) {
    // On Android 14-16 (targetSdk=36), 2-arg startForeground() attempts all manifest types
    // (microphone|mediaPlayback) and throws SecurityException when RECORD_AUDIO is missing.
    // Promote strictly with mediaPlayback before stopSelf() so the OS never raises
    // ForegroundServiceDidNotStartInTimeException.
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        ServiceCompat.startForeground(
          this,
          ONGOING_NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        )
      } else {
        startForeground(ONGOING_NOTIFICATION_ID, notification)
      }
    } catch (_: Throwable) {
      // Best-effort promotion before stopSelf
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val sessionId = intent?.getStringExtra(KallieIncomingCallModule.EXTRA_SESSION_ID) ?: ""
    val title = intent?.getStringExtra(KallieIncomingCallModule.EXTRA_TITLE) ?: "Kallie"
    val startToken = intent?.getLongExtra(EXTRA_START_TOKEN, 0L) ?: 0L

    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }

    ensureOngoingChannel()
    val notification = buildOngoingNotification(sessionId, title)

    // If this start request was already cancelled/timed out before onStartCommand ran,
    // satisfy Android's startForeground contract safely and immediately stopSelf().
    if (startToken > 0L && startToken <= cancelledThroughToken) {
      promoteMinimalFallbackBeforeStop(notification)
      notifyReadyListenersForToken(startToken, false)
      if (activeStartToken == 0L || activeStartToken == startToken) {
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
        stopSelf()
      }
      return START_NOT_STICKY
    }

    val hasMicPerm = hasMicrophonePermission(this)
    if (!hasMicPerm) {
      promoteMinimalFallbackBeforeStop(notification)
      if (activeStartToken == 0L || activeStartToken == startToken) {
        activeSessionId = null
        isForegroundRunning = false
        activeStartToken = 0L
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      }
      notifyReadyListenersForToken(startToken, false)
      stopSelf()
      return START_NOT_STICKY
    }

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        ServiceCompat.startForeground(
          this,
          ONGOING_NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        )
      } else {
        startForeground(ONGOING_NOTIFICATION_ID, notification)
      }
    } catch (_: Throwable) {
      if (activeStartToken == 0L || activeStartToken == startToken) {
        activeSessionId = null
        isForegroundRunning = false
        activeStartToken = 0L
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      }
      notifyReadyListenersForToken(startToken, false)
      stopSelf()
      return START_NOT_STICKY
    }

    val resolvedSessionId = sessionId.ifBlank { activeSessionId }
    instanceSessionId = resolvedSessionId
    instanceStartToken = startToken
    activeSessionId = resolvedSessionId
    activeStartToken = startToken
    isForegroundRunning = true
    KallieWakeWordForegroundService.pauseForCall(this)
    KallieHeadlessKeepAlive.acquire(KEEP_ALIVE_OWNER)
    acquirePartialWakeLock()
    acquireLowLatencyWifiLock()
    notifyReadyListenersForToken(startToken, true)

    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Swiping the app from Recents destroys MainActivity and unmounts the JS voice session.
    // Cleanly tear down the ongoing call service, WakeLock, and WifiLock so we never leave
    // a zombie Foreground Service running without active audio.
    val sid = instanceSessionId ?: activeSessionId
    if (!sid.isNullOrBlank()) {
      KallieIncomingCallModule.emitIfReactActive("hangup", sid, "")
    }
    if (instanceStartToken == 0L || activeStartToken == instanceStartToken) {
      activeSessionId = null
      isForegroundRunning = false
      activeStartToken = 0L
      KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      KallieWakeWordForegroundService.resumeAfterCall(this)
    }
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    val isCurrentGeneration =
      (instanceStartToken == 0L && activeStartToken == 0L) ||
        (instanceStartToken > 0L && activeStartToken == instanceStartToken)

    if (isCurrentGeneration) {
      activeSessionId = null
      isForegroundRunning = false
      activeStartToken = 0L
      KallieHeadlessKeepAlive.release(KEEP_ALIVE_OWNER)
      KallieWakeWordForegroundService.resumeAfterCall(this)
      if (instanceStartToken > 0L) {
        notifyReadyListenersForToken(instanceStartToken, false)
      }
    }
    releaseLowLatencyWifiLock()
    releasePartialWakeLock()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
    super.onDestroy()
  }

  private fun ensureOngoingChannel() {
    KallieIncomingCallModule.ensureChannels(this)
  }

  private fun buildOngoingNotification(sessionId: String, title: String): Notification {
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    val openAuraIntent = Intent(this, MainActivity::class.java).apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_CLEAR_TOP
      )
      putExtra(KallieIncomingCallModule.EXTRA_ACTION, "open_active")
      putExtra(KallieIncomingCallModule.EXTRA_SESSION_ID, sessionId)
      putExtra(KallieIncomingCallModule.EXTRA_TITLE, title)
      putExtra(
        KallieIncomingCallModule.EXTRA_INTERNAL_NONCE,
        KallieIncomingCallModule.getOrCreateIntentNonce(this@KallieCallForegroundService)
      )
    }
    val openAuraPendingIntent = PendingIntent.getActivity(
      this,
      ONGOING_NOTIFICATION_ID,
      openAuraIntent,
      flags
    )

    val hangUpIntent = Intent(this, KallieCallActionReceiver::class.java).apply {
      putExtra(KallieIncomingCallModule.EXTRA_ACTION, "hangup")
      putExtra(KallieIncomingCallModule.EXTRA_SESSION_ID, sessionId)
    }
    val hangUpPendingIntent = PendingIntent.getBroadcast(
      this,
      ONGOING_NOTIFICATION_ID + 1,
      hangUpIntent,
      flags
    )

    val caller = Person.Builder()
      .setName("Kallie")
      .setImportant(true)
      .build()

    val subtitle = if (title.isNotBlank() && title != "Kallie" && title != "Voice with Kallie") {
      "Ongoing call · $title"
    } else {
      "Ongoing call"
    }

    return NotificationCompat.Builder(this, CHANNEL_ONGOING_CALLS)
      .setSmallIcon(KallieIncomingCallModule.getNotificationSmallIcon(this))
      .setContentTitle("Kallie")
      .setContentText(subtitle)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setColor(Color.parseColor("#10B981"))
      .setColorized(true)
      .setOngoing(true)
      .setSilent(true)
      .setUsesChronometer(true)
      .setWhen(System.currentTimeMillis())
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(openAuraPendingIntent)
      .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, hangUpPendingIntent))
      .build()
  }

  private fun acquirePartialWakeLock() {
    if (wakeLock?.isHeld == true) return
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
    val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "kallie:active_call").apply {
      setReferenceCounted(false)
    }
    try {
      lock.acquire(2 * 60 * 60 * 1000L)
      wakeLock = lock
    } catch (_: Throwable) {
      // Ignore wake lock failures
    }
  }

  private fun releasePartialWakeLock() {
    val lock = wakeLock ?: return
    try {
      if (lock.isHeld) {
        lock.release()
      }
    } catch (_: Throwable) {
      // Ignore
    }
    wakeLock = null
  }

  private fun acquireLowLatencyWifiLock() {
    if (wifiLock?.isHeld == true) return
    val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
    val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      WifiManager.WIFI_MODE_FULL_LOW_LATENCY
    } else {
      @Suppress("DEPRECATION")
      WifiManager.WIFI_MODE_FULL_HIGH_PERF
    }
    try {
      val lock = wm.createWifiLock(mode, "kallie:active_call_wifi").apply {
        setReferenceCounted(false)
      }
      lock.acquire()
      wifiLock = lock
    } catch (_: Throwable) {
      // Ignore OEM wifi lock restrictions
    }
  }

  private fun releaseLowLatencyWifiLock() {
    val lock = wifiLock ?: return
    try {
      if (lock.isHeld) {
        lock.release()
      }
    } catch (_: Throwable) {
      // Ignore
    }
    wifiLock = null
  }
}

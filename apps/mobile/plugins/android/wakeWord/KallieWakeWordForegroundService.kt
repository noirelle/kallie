package com.kallie.app

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

/**
 * Always-listening offline wake-word Foreground Service ("Hello Kallie" / "Hey Kallie").
 *
 * Capabilities:
 * - Holds a quiet low-priority microphone Foreground Service notification with a Pause action
 * - Supports screen-off listening via PARTIAL_WAKE_LOCK (configurable via Settings toggle)
 * - Immediately wakes the display, pops up Kallie's Floating Solar Core Orb, and hands off
 *   to an active voice session (keeping user on their current app when unlocked, or displaying
 *   over the lock screen when locked)
 * - Auto-pauses cleanly during any active voice call and resumes the instant the call ends
 */
class KallieWakeWordForegroundService : Service() {
  companion object {
    private const val TAG = "KallieWakeWordSvc"
    const val CHANNEL_WAKE_WORD = "kallie_wake_word_v1"
    const val NOTIFICATION_ID = 44019
    const val PREFS_NAME = "kallie_wake_word_prefs"
    const val PREF_ENABLED = "wake_word_enabled"
    const val PREF_SCREEN_OFF = "wake_word_screen_off_enabled"

    const val ACTION_START = "com.kallie.app.action.WAKE_WORD_START"
    const val ACTION_STOP = "com.kallie.app.action.WAKE_WORD_STOP"
    const val ACTION_PAUSE_FOR_CALL = "com.kallie.app.action.WAKE_WORD_PAUSE_CALL"
    const val ACTION_RESUME_AFTER_CALL = "com.kallie.app.action.WAKE_WORD_RESUME_CALL"
    const val ACTION_UPDATE_CONFIG = "com.kallie.app.action.WAKE_WORD_UPDATE_CONFIG"
    const val EXTRA_SCREEN_OFF_ENABLED = "screen_off_enabled"
    const val KEEP_ALIVE_HANDOFF_OWNER = "wake_word_handoff"

    private const val HANDOFF_WATCHDOG_MS = 12_000L

    @Volatile var isRunning: Boolean = false
      private set

    @Volatile var isPausedForCall: Boolean = false
      private set

    @Volatile var isScreenOffListeningEnabled: Boolean = true
      private set

    fun isUserEnabled(context: Context): Boolean {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      return prefs.getBoolean(PREF_ENABLED, false)
    }

    fun getSavedScreenOffEnabled(context: Context): Boolean {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      return prefs.getBoolean(PREF_SCREEN_OFF, true)
    }

    fun savePrefs(context: Context, enabled: Boolean? = null, screenOffEnabled: Boolean? = null) {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val edit = prefs.edit()
      if (enabled != null) edit.putBoolean(PREF_ENABLED, enabled)
      if (screenOffEnabled != null) {
        edit.putBoolean(PREF_SCREEN_OFF, screenOffEnabled)
        isScreenOffListeningEnabled = screenOffEnabled
      }
      edit.apply()
    }

    fun hasMicrophonePermission(context: Context): Boolean {
      return ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.RECORD_AUDIO
      ) == PackageManager.PERMISSION_GRANTED
    }

    fun start(context: Context, screenOffEnabled: Boolean): Boolean {
      val appCtx = context.applicationContext
      if (!hasMicrophonePermission(appCtx)) {
        return false
      }
      savePrefs(appCtx, enabled = true, screenOffEnabled = screenOffEnabled)
      val intent = Intent(appCtx, KallieWakeWordForegroundService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_SCREEN_OFF_ENABLED, screenOffEnabled)
      }
      return try {
        ContextCompat.startForegroundService(appCtx, intent)
        true
      } catch (t: Throwable) {
        Log.e(TAG, "Unable to start wake-word FGS: ${t.message}", t)
        false
      }
    }

    fun stop(context: Context) {
      val appCtx = context.applicationContext
      savePrefs(appCtx, enabled = false)
      isPausedForCall = false
      KallieHeadlessKeepAlive.release(KEEP_ALIVE_HANDOFF_OWNER)
      try {
        appCtx.stopService(Intent(appCtx, KallieWakeWordForegroundService::class.java))
      } catch (_: Throwable) {}
    }

    fun updateScreenOffConfig(context: Context, screenOffEnabled: Boolean) {
      val appCtx = context.applicationContext
      savePrefs(appCtx, screenOffEnabled = screenOffEnabled)
      if (!isRunning) return
      val intent = Intent(appCtx, KallieWakeWordForegroundService::class.java).apply {
        action = ACTION_UPDATE_CONFIG
        putExtra(EXTRA_SCREEN_OFF_ENABLED, screenOffEnabled)
      }
      try {
        appCtx.startService(intent)
      } catch (_: Throwable) {}
    }

    fun pauseForCall(context: Context) {
      val appCtx = context.applicationContext
      isPausedForCall = true
      if (!isRunning) return
      val intent = Intent(appCtx, KallieWakeWordForegroundService::class.java).apply {
        action = ACTION_PAUSE_FOR_CALL
      }
      try {
        appCtx.startService(intent)
      } catch (_: Throwable) {}
    }

    fun resumeAfterCall(context: Context) {
      val appCtx = context.applicationContext
      isPausedForCall = false
      KallieHeadlessKeepAlive.release(KEEP_ALIVE_HANDOFF_OWNER)
      if (!isRunning) return
      val intent = Intent(appCtx, KallieWakeWordForegroundService::class.java).apply {
        action = ACTION_RESUME_AFTER_CALL
      }
      try {
        appCtx.startService(intent)
      } catch (_: Throwable) {}
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val workerExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "kallie-wake-svc-worker").apply { isDaemon = true }
  }

  private var engine: KallieWakeWordEngine? = null
  private var cpuWakeLock: PowerManager.WakeLock? = null
  private var screenReceiverRegistered = false
  private var isScreenInteractive = true
  private var handoffWatchdogRunnable: Runnable? = null

  private val screenStateReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      when (intent?.action) {
        Intent.ACTION_SCREEN_OFF -> {
          isScreenInteractive = false
          syncCaptureAndWakeLock()
        }
        Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
          isScreenInteractive = true
          syncCaptureAndWakeLock()
        }
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    isScreenInteractive = pm?.isInteractive != false
    isScreenOffListeningEnabled = getSavedScreenOffEnabled(this)

    engine = KallieWakeWordEngine(
      context = applicationContext,
      onWakeDetected = { phrase -> handleWakeDetected(phrase) },
      onCaptureError = { reason -> handleCaptureError(reason) }
    )

    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_SCREEN_ON)
      addAction(Intent.ACTION_USER_PRESENT)
    }
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        registerReceiver(screenStateReceiver, filter, RECEIVER_NOT_EXPORTED)
      } else {
        registerReceiver(screenStateReceiver, filter)
      }
      screenReceiverRegistered = true
    } catch (_: Throwable) {
      screenReceiverRegistered = false
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action ?: ACTION_START

    if (action == ACTION_STOP) {
      savePrefs(this, enabled = false)
      stopSelf()
      return START_NOT_STICKY
    }

    if (intent?.hasExtra(EXTRA_SCREEN_OFF_ENABLED) == true) {
      isScreenOffListeningEnabled = intent.getBooleanExtra(EXTRA_SCREEN_OFF_ENABLED, true)
      savePrefs(this, screenOffEnabled = isScreenOffListeningEnabled)
    }

    if (!isRunning) {
      ensureWakeChannel()
      val notification = buildNotification(pausedForCall = isPausedForCall)
      if (!hasMicrophonePermission(this)) {
        stopSelf()
        return START_NOT_STICKY
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
          )
        } else {
          startForeground(NOTIFICATION_ID, notification)
        }
        isRunning = true
      } catch (t: Throwable) {
        Log.e(TAG, "startForeground failed for wake word service: ${t.message}", t)
        isRunning = false
        KallieWakeWordModule.emitWakeState(false, false, "fgs_start_failed")
        stopSelf()
        return START_NOT_STICKY
      }
    }

    when (action) {
      ACTION_PAUSE_FOR_CALL -> {
        isPausedForCall = true
        cancelHandoffWatchdog()
        updateNotification(pausedForCall = true)
        syncCaptureAndWakeLock()
        KallieWakeWordModule.emitWakeState(true, true, "paused_for_call")
      }
      ACTION_RESUME_AFTER_CALL -> {
        isPausedForCall = false
        cancelHandoffWatchdog()
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_HANDOFF_OWNER)
        updateNotification(pausedForCall = false)
        syncCaptureAndWakeLock()
        KallieWakeWordModule.emitWakeState(true, false, "listening")
      }
      ACTION_UPDATE_CONFIG -> {
        updateNotification(pausedForCall = isPausedForCall)
        syncCaptureAndWakeLock()
        KallieWakeWordModule.emitWakeState(true, isPausedForCall, "config_updated")
      }
      else -> {
        isPausedForCall = KallieCallForegroundService.isForegroundRunning
        updateNotification(pausedForCall = isPausedForCall)
        syncCaptureAndWakeLock()
        KallieWakeWordModule.emitWakeState(true, isPausedForCall, if (isPausedForCall) "paused_for_call" else "listening")
      }
    }

    return START_STICKY
  }

  private fun syncCaptureAndWakeLock() {
    workerExecutor.execute {
      val callActive = isPausedForCall || KallieCallForegroundService.isForegroundRunning
      val shouldCaptureNow = isRunning && !callActive && (isScreenInteractive || isScreenOffListeningEnabled)

      if (shouldCaptureNow) {
        if (isScreenOffListeningEnabled) {
          acquireCpuWakeLock()
        } else {
          releaseCpuWakeLock()
        }
        val started = engine?.startCapture() == true
        if (!started && isRunning) {
          // Retry once shortly if mic was transiently busy right after call teardown
          mainHandler.postDelayed({
            if (isRunning && !isPausedForCall && !KallieCallForegroundService.isForegroundRunning) {
              workerExecutor.execute {
                engine?.startCapture()
              }
            }
          }, 900L)
        }
      } else {
        engine?.stopCapture()
        if (callActive || !isScreenOffListeningEnabled) {
          releaseCpuWakeLock()
        }
      }
    }
  }

  private fun handleCaptureError(reason: String) {
    Log.w(TAG, "Wake-word capture error: $reason")
    if (reason == "microphone_denied" || reason == "model_unavailable") {
      KallieWakeWordModule.emitWakeState(false, false, reason)
      mainHandler.post { stopSelf() }
      return
    }
    // Transient mic error: retry after brief cooldown if still active
    mainHandler.postDelayed({
      if (isRunning && !isPausedForCall && !KallieCallForegroundService.isForegroundRunning) {
        syncCaptureAndWakeLock()
      }
    }, 2_000L)
  }

  private fun handleWakeDetected(phrase: String) {
    if (!isRunning) return
    isPausedForCall = true
    updateNotification(pausedForCall = true)

    // Ensure AudioRecord is completely released on worker thread BEFORE voice call opens mic
    workerExecutor.execute {
      engine?.stopCapture()

      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      val wasScreenOff = pm?.isInteractive == false
      val wasLocked = km?.isKeyguardLocked == true

      hapticAcknowledge()

      if (wasScreenOff) {
        wakeScreenBriefly()
      }

      // Pop up Kallie's Floating Solar Core Orb right away for instant visual feedback
      KalliePhoneControlModule.showWakeOrbImmediate(applicationContext, "Waking…")

      // Keep JS timers alive during background/lock-screen voice handoff
      KallieHeadlessKeepAlive.acquire(KEEP_ALIVE_HANDOFF_OWNER)
      armHandoffWatchdog()

      val timestampMs = System.currentTimeMillis()
      val reactActive = KallieIncomingCallModule.hasActiveReactInstance()

      if (reactActive && !wasLocked) {
        // App is alive & phone is unlocked: stay over current app and drive conversation via Floating Orb
        val emitted = KallieWakeWordModule.emitOrQueueWakeDetected(
          phrase = phrase,
          timestampMs = timestampMs,
          wasScreenOff = wasScreenOff,
          wasLocked = false
        )
        if (!emitted) {
          launchMainActivityForWake(phrase, wasScreenOff, wasLocked = false)
        }
      } else {
        // Screen was locked OR React runtime was cold/killed: bring up MainActivity over lock screen / boot JS
        KallieWakeWordModule.emitOrQueueWakeDetected(
          phrase = phrase,
          timestampMs = timestampMs,
          wasScreenOff = wasScreenOff,
          wasLocked = wasLocked
        )
        launchMainActivityForWake(phrase, wasScreenOff, wasLocked)
      }

      KallieWakeWordModule.emitWakeState(true, true, "triggered")
    }
  }

  private fun launchMainActivityForWake(phrase: String, wasScreenOff: Boolean, wasLocked: Boolean) {
    val nonce = KallieIncomingCallModule.getOrCreateIntentNonce(applicationContext)
    val sessionId = "wake_${System.currentTimeMillis()}"
    val intent = Intent(applicationContext, MainActivity::class.java).apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_CLEAR_TOP
      )
      putExtra(KallieIncomingCallModule.EXTRA_ACTION, "wake_word")
      putExtra(KallieIncomingCallModule.EXTRA_SESSION_ID, sessionId)
      putExtra(KallieIncomingCallModule.EXTRA_TITLE, phrase)
      putExtra(KallieIncomingCallModule.EXTRA_AI_PROMPT, if (wasLocked || wasScreenOff) "wake_locked" else "wake_unlocked")
      putExtra(KallieIncomingCallModule.EXTRA_INTERNAL_NONCE, nonce)
    }
    try {
      val a11y = KallieAccessibilityService.instance
      if (a11y != null && a11y.launchIntent(intent)) {
        return
      }
      startActivity(intent)
    } catch (t: Throwable) {
      Log.w(TAG, "Unable to launch MainActivity on wake word: ${t.message}")
    }
  }

  private fun armHandoffWatchdog() {
    cancelHandoffWatchdog()
    val task = Runnable {
      handoffWatchdogRunnable = null
      if (isRunning && isPausedForCall && !KallieCallForegroundService.isForegroundRunning) {
        Log.w(TAG, "Wake-word handoff timed out without active call; resuming listener")
        isPausedForCall = false
        KallieHeadlessKeepAlive.release(KEEP_ALIVE_HANDOFF_OWNER)
        KalliePhoneControlModule.hideWakeOrbIfNoCall()
        updateNotification(pausedForCall = false)
        syncCaptureAndWakeLock()
        KallieWakeWordModule.emitWakeState(true, false, "handoff_timeout")
      }
    }
    handoffWatchdogRunnable = task
    mainHandler.postDelayed(task, HANDOFF_WATCHDOG_MS)
  }

  private fun cancelHandoffWatchdog() {
    handoffWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
    handoffWatchdogRunnable = null
  }

  private fun wakeScreenBriefly() {
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
    try {
      @Suppress("DEPRECATION")
      val screenLock = pm.newWakeLock(
        PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
          PowerManager.ACQUIRE_CAUSES_WAKEUP or
          PowerManager.ON_AFTER_RELEASE,
        "kallie:wake_word_screen"
      )
      screenLock.setReferenceCounted(false)
      screenLock.acquire(6_500L)
    } catch (_: Throwable) {}
  }

  private fun hapticAcknowledge() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        vm?.defaultVibrator?.vibrate(
          VibrationEffect.createOneShot(28L, VibrationEffect.DEFAULT_AMPLITUDE)
        )
      } else {
        @Suppress("DEPRECATION")
        val vib = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          vib?.vibrate(VibrationEffect.createOneShot(28L, VibrationEffect.DEFAULT_AMPLITUDE))
        } else {
          @Suppress("DEPRECATION")
          vib?.vibrate(28L)
        }
      }
    } catch (_: Throwable) {}
  }

  private fun acquireCpuWakeLock() {
    if (cpuWakeLock?.isHeld == true) return
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
    try {
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "kallie:wake_word_cpu").apply {
        setReferenceCounted(false)
      }
      lock.acquire()
      cpuWakeLock = lock
    } catch (_: Throwable) {}
  }

  private fun releaseCpuWakeLock() {
    val lock = cpuWakeLock ?: return
    cpuWakeLock = null
    try {
      if (lock.isHeld) lock.release()
    } catch (_: Throwable) {}
  }

  private fun ensureWakeChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (nm.getNotificationChannel(CHANNEL_WAKE_WORD) == null) {
      val ch = NotificationChannel(
        CHANNEL_WAKE_WORD,
        "Hands-Free Wake Word",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Listens locally on-device for \"Hello Kallie\" and \"Hey Kallie\""
        lockscreenVisibility = Notification.VISIBILITY_SECRET
        setShowBadge(false)
        setSound(null, null)
        enableVibration(false)
      }
      nm.createNotificationChannel(ch)
    }
  }

  private fun buildNotification(pausedForCall: Boolean): Notification {
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val openIntent = Intent(this, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val openPi = PendingIntent.getActivity(this, NOTIFICATION_ID, openIntent, flags)

    val stopIntent = Intent(this, KallieWakeWordForegroundService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPi = PendingIntent.getService(this, NOTIFICATION_ID + 1, stopIntent, flags)

    val subtitle = when {
      pausedForCall -> "Paused during active call"
      isScreenOffListeningEnabled -> "Say \"Hello Kallie\" or \"Hey Kallie\" anytime"
      else -> "Say \"Hello Kallie\" while screen is on"
    }

    return NotificationCompat.Builder(this, CHANNEL_WAKE_WORD)
      .setSmallIcon(KallieIncomingCallModule.getNotificationSmallIcon(this))
      .setContentTitle("Kallie is listening")
      .setContentText(subtitle)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(openPi)
      .addAction(0, "Turn Off", stopPi)
      .build()
  }

  private fun updateNotification(pausedForCall: Boolean) {
    if (!isRunning) return
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.notify(NOTIFICATION_ID, buildNotification(pausedForCall))
    } catch (_: Throwable) {}
  }

  override fun onDestroy() {
    cancelHandoffWatchdog()
    isRunning = false
    isPausedForCall = false
    KallieHeadlessKeepAlive.release(KEEP_ALIVE_HANDOFF_OWNER)
    if (screenReceiverRegistered) {
      screenReceiverRegistered = false
      try { unregisterReceiver(screenStateReceiver) } catch (_: Throwable) {}
    }
    releaseCpuWakeLock()
    try { engine?.release() } catch (_: Throwable) {}
    engine = null
    try { workerExecutor.shutdownNow() } catch (_: Throwable) {}
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
    KallieWakeWordModule.emitWakeState(false, false, "stopped")
    super.onDestroy()
  }
}

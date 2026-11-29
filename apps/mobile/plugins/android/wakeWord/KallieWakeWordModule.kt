package com.kallie.app

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference

/**
 * React Native bridge for Kallie's offline Sherpa-ONNX Wake-Word Service.
 */
class KallieWakeWordModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

  private data class PendingWakeEvent(
    val phrase: String,
    val timestampMs: Long,
    val wasScreenOff: Boolean,
    val wasLocked: Boolean
  )

  companion object {
    const val EVENT_WAKE_DETECTED = "KallieWakeWordDetected"
    const val EVENT_WAKE_STATE = "KallieWakeWordState"

    private val pendingLock = Any()
    private var pendingWake: PendingWakeEvent? = null

    @Volatile
    private var activeContextRef: WeakReference<ReactApplicationContext>? = null

    @Volatile
    private var jsWakeListenerReady: Boolean = false

    private fun getActiveContext(): ReactApplicationContext? {
      val ctx = activeContextRef?.get() ?: return null
      return if (ctx.hasActiveReactInstance()) ctx else null
    }

    fun emitOrQueueWakeDetected(
      phrase: String,
      timestampMs: Long,
      wasScreenOff: Boolean,
      wasLocked: Boolean
    ): Boolean {
      val ctx = getActiveContext()
      if (ctx != null && jsWakeListenerReady) {
        return try {
          val map = Arguments.createMap().apply {
            putString("phrase", phrase)
            putDouble("timestampMs", timestampMs.toDouble())
            putBoolean("wasScreenOff", wasScreenOff)
            putBoolean("wasLocked", wasLocked)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(EVENT_WAKE_DETECTED, map)
          true
        } catch (_: Throwable) {
          queuePending(phrase, timestampMs, wasScreenOff, wasLocked)
          false
        }
      }
      queuePending(phrase, timestampMs, wasScreenOff, wasLocked)
      return false
    }

    private fun queuePending(
      phrase: String,
      timestampMs: Long,
      wasScreenOff: Boolean,
      wasLocked: Boolean
    ) {
      synchronized(pendingLock) {
        pendingWake = PendingWakeEvent(phrase, timestampMs, wasScreenOff, wasLocked)
      }
    }

    fun clearPendingWake() {
      synchronized(pendingLock) {
        pendingWake = null
      }
    }

    fun emitWakeState(running: Boolean, pausedForCall: Boolean, reason: String) {
      val ctx = getActiveContext() ?: return
      try {
        val map = Arguments.createMap().apply {
          putBoolean("running", running)
          putBoolean("pausedForCall", pausedForCall)
          putString("reason", reason)
        }
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_WAKE_STATE, map)
      } catch (_: Throwable) {}
    }
  }

  init {
    activeContextRef = WeakReference(reactContext)
    KallieHeadlessKeepAlive.bindReactContext(reactContext)
  }

  override fun getName(): String = "KallieWakeWord"

  @ReactMethod
  fun addListener(eventName: String) {
    // Required by React Native NativeEventEmitter
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Required by React Native NativeEventEmitter
  }

  @ReactMethod
  fun setListenerReady(ready: Boolean) {
    jsWakeListenerReady = ready
  }

  @ReactMethod
  fun startListening(screenOffEnabled: Boolean, promise: Promise) {
    if (!KallieWakeWordForegroundService.hasMicrophonePermission(reactContext)) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putBoolean("running", false)
        putString("error", "microphone_denied")
      })
      return
    }
    if (!KallieWakeWordEngine.areModelAssetsBundled(reactContext)) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putBoolean("running", false)
        putString("error", "model_unavailable")
      })
      return
    }
    val started = KallieWakeWordForegroundService.start(reactContext, screenOffEnabled)
    promise.resolve(Arguments.createMap().apply {
      putBoolean("ok", started)
      putBoolean("running", started)
      if (!started) putString("error", "fgs_start_failed")
    })
  }

  @ReactMethod
  fun stopListening(promise: Promise) {
    KallieWakeWordForegroundService.stop(reactContext)
    clearPendingWake()
    promise.resolve(true)
  }

  @ReactMethod
  fun setScreenOffEnabled(enabled: Boolean) {
    KallieWakeWordForegroundService.updateScreenOffConfig(reactContext, enabled)
  }

  @ReactMethod
  fun pauseForCall() {
    KallieWakeWordForegroundService.pauseForCall(reactContext)
  }

  @ReactMethod
  fun resumeAfterCall() {
    KallieWakeWordForegroundService.resumeAfterCall(reactContext)
  }

  @ReactMethod
  fun consumePendingWake(promise: Promise) {
    val evt = synchronized(pendingLock) {
      val cur = pendingWake
      pendingWake = null
      cur
    }
    if (evt == null) {
      promise.resolve(null)
      return
    }
    // Discard stale buffered triggers older than 15 seconds
    if (System.currentTimeMillis() - evt.timestampMs > 15_000L) {
      promise.resolve(null)
      return
    }
    promise.resolve(Arguments.createMap().apply {
      putString("phrase", evt.phrase)
      putDouble("timestampMs", evt.timestampMs.toDouble())
      putBoolean("wasScreenOff", evt.wasScreenOff)
      putBoolean("wasLocked", evt.wasLocked)
    })
  }

  @ReactMethod
  fun getStatus(promise: Promise) {
    promise.resolve(Arguments.createMap().apply {
      putBoolean("available", true)
      putBoolean("modelReady", KallieWakeWordEngine.areModelAssetsBundled(reactContext))
      putBoolean("running", KallieWakeWordForegroundService.isRunning)
      putBoolean("enabled", KallieWakeWordForegroundService.isUserEnabled(reactContext))
      putBoolean("screenOffEnabled", KallieWakeWordForegroundService.getSavedScreenOffEnabled(reactContext))
      putBoolean("pausedForCall", KallieWakeWordForegroundService.isPausedForCall)
    })
  }

  override fun invalidate() {
    if (activeContextRef?.get() === reactContext) {
      activeContextRef = null
      jsWakeListenerReady = false
    }
    super.invalidate()
  }
}

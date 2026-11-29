package com.kallie.app

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Thin React Native bridge facade for Android Phone Control.
 * Delegates app indexing/scoring to KallieAppIndex, UI tree inspection to KallieUiTreeInspector,
 * and UI action execution to KallieActionExecutor.
 */
class KalliePhoneControlModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

  companion object {
    @Volatile
    private var activeContextRef: WeakReference<ReactApplicationContext>? = null

    @Volatile
    private var activeModuleRef: WeakReference<KalliePhoneControlModule>? = null

    private val SCHEME_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")

    private fun getActiveContext(): ReactApplicationContext? {
      val ctx = activeContextRef?.get() ?: return null
      return if (ctx.hasActiveReactInstance()) ctx else null
    }

    fun onAccessibilityConnected() {
      activeModuleRef?.get()?.clearFallbackNotchController()
      emitAccessibilityStatus(true)
    }

    fun emitNotchStop() {
      val ctx = getActiveContext() ?: return
      try {
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("KallieNotchStop", Arguments.createMap())
      } catch (_: Throwable) {}
    }

    fun emitNotchConfirm(requestId: String, approved: Boolean) {
      val ctx = getActiveContext() ?: return
      try {
        val map = Arguments.createMap().apply {
          putString("requestId", requestId)
          putBoolean("approved", approved)
        }
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("KallieNotchConfirm", map)
      } catch (_: Throwable) {}
    }

    fun emitAccessibilityStatus(connected: Boolean) {
      val ctx = getActiveContext() ?: return
      try {
        val map = Arguments.createMap().apply {
          putBoolean("connected", connected)
        }
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("KallieAccessibilityStatus", map)
      } catch (_: Throwable) {}
    }

    fun emitAutomationTimeout() {
      val ctx = getActiveContext() ?: return
      try {
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("KallieAutomationTimeout", Arguments.createMap())
      } catch (_: Throwable) {}
    }

    private val wakeOrbLock = Any()
    @Volatile
    private var wakeFallbackNotchController: KallieNotchOverlayController? = null

    fun showWakeOrbImmediate(context: Context, statusText: String = "Waking…") {
      val a11yNotch = KallieAccessibilityService.instance?.notchController
      if (a11yNotch != null) {
        a11yNotch.showOrUpdate("connecting", statusText, 0.42f, autoAttach = true)
        return
      }
      val activeMod = activeModuleRef?.get()
      if (activeMod != null) {
        activeMod.getActiveNotchController()?.showOrUpdate("connecting", statusText, 0.42f, autoAttach = true)
        return
      }
      val appCtx = context.applicationContext
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(appCtx)) {
        return
      }
      synchronized(wakeOrbLock) {
        if (wakeFallbackNotchController == null) {
          wakeFallbackNotchController = KallieNotchOverlayController(
            context = appCtx,
            isAccessibilityContext = false,
            onReturnToApp = {
              val launch = appCtx.packageManager.getLaunchIntentForPackage(appCtx.packageName)?.apply {
                addFlags(
                  Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                )
              }
              if (launch != null) {
                try { appCtx.startActivity(launch) } catch (_: Throwable) {}
              }
            },
            onStopPressed = {
              hideWakeOrbIfNoCall()
              emitNotchStop()
            },
            onConfirmResult = { reqId, approved -> emitNotchConfirm(reqId, approved) }
          )
        }
        wakeFallbackNotchController?.showOrUpdate("connecting", statusText, 0.42f, autoAttach = true)
      }
    }

    fun clearStandaloneWakeOrb() {
      synchronized(wakeOrbLock) {
        wakeFallbackNotchController?.hide()
        wakeFallbackNotchController = null
      }
    }

    fun hideWakeOrbIfNoCall() {
      if (KallieCallForegroundService.isForegroundRunning) return
      clearStandaloneWakeOrb()
      activeModuleRef?.get()?.clearFallbackNotchController()
      KallieAccessibilityService.instance?.notchController?.hide()
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val bgExecutor = Executors.newSingleThreadExecutor()
  private val appIndex = KallieAppIndex(reactContext, bgExecutor)
  private val notchLock = Any()
  private var fallbackNotchController: KallieNotchOverlayController? = null

  init {
    activeContextRef = WeakReference(reactContext)
    activeModuleRef = WeakReference(this)
    KallieHeadlessKeepAlive.bindReactContext(reactContext)
    appIndex.start()
  }

  override fun getName(): String = "KalliePhoneControl"

  @ReactMethod
  fun addListener(eventName: String) {
    // Required by NativeEventEmitter
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Required by NativeEventEmitter
  }

  private inline fun withAccessibility(
    promise: Promise,
    block: (KallieAccessibilityService) -> Unit
  ) {
    val svc = KallieAccessibilityService.instance
    if (svc == null) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", "Phone Control Accessibility is not enabled.")
      })
      return
    }
    block(svc)
  }

  private fun scheduleNativeTimeout(
    settled: AtomicBoolean,
    timeoutMs: Long,
    onTimeout: () -> Unit
  ): Runnable {
    val task = Runnable {
      if (settled.compareAndSet(false, true)) {
        onTimeout()
      }
    }
    mainHandler.postDelayed(task, timeoutMs)
    return task
  }

  private fun resolveWithOptionalSettle(
    delayMs: Long,
    resolveBlock: () -> Unit
  ) {
    if (delayMs > 0L) {
      mainHandler.postDelayed(resolveBlock, delayMs)
    } else {
      resolveBlock()
    }
  }

  private fun outcomeToMap(outcome: KallieActionExecutor.ActionOutcome): com.facebook.react.bridge.WritableMap {
    return Arguments.createMap().apply {
      putBoolean("ok", outcome.ok)
      if (outcome.ok) putString("message", outcome.message) else putString("error", outcome.message)
      outcome.uiChanged?.let { putBoolean("uiChanged", it) }
      outcome.reachedEnd?.let { putBoolean("reachedEnd", it) }
      outcome.snapshotId?.let { putDouble("snapshotId", it.toDouble()) }
    }
  }

  @ReactMethod
  fun beginBackgroundAutomation(label: String?, promise: Promise) {
    try {
      KallieHeadlessKeepAlive.acquire(KallieAutomationForegroundService.OWNER_KEY)
      val startedFgs = if (!KallieCallForegroundService.isForegroundRunning) {
        KallieAutomationForegroundService.start(reactContext, label)
      } else {
        true
      }
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", true)
        putBoolean("shortServiceStarted", startedFgs && !KallieCallForegroundService.isForegroundRunning)
      })
    } catch (err: Throwable) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", err.message ?: "Unable to start background automation service.")
      })
    }
  }

  @ReactMethod
  fun endBackgroundAutomation(promise: Promise) {
    try {
      KallieAutomationForegroundService.stop(reactContext)
      KallieHeadlessKeepAlive.release(KallieAutomationForegroundService.OWNER_KEY)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  private fun clearFallbackNotchController() {
    clearStandaloneWakeOrb()
    synchronized(notchLock) {
      fallbackNotchController?.hide()
      fallbackNotchController = null
    }
  }

  private fun isAccessibilityEnabledInSettings(): Boolean {
    if (KallieAccessibilityService.isConnected()) return true
    return try {
      val enabled = Settings.Secure.getString(
        reactContext.contentResolver,
        Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
      ) ?: return false
      val expected = ComponentName(reactContext, KallieAccessibilityService::class.java).flattenToString()
      enabled.split(':').any { it.equals(expected, ignoreCase = true) }
    } catch (_: Throwable) {
      false
    }
  }

  private fun isNotificationListenerEnabled(): Boolean {
    if (KallieNotificationListener.isConnected()) return true
    return try {
      val enabled = Settings.Secure.getString(
        reactContext.contentResolver,
        "enabled_notification_listeners"
      ) ?: return false
      val expected = ComponentName(reactContext, KallieNotificationListener::class.java).flattenToString()
      enabled.split(':').any { it.equals(expected, ignoreCase = true) }
    } catch (_: Throwable) {
      false
    }
  }

  private fun canDrawSystemOverlays(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      Settings.canDrawOverlays(reactContext)
    } else {
      true
    }
  }

  private fun getActiveNotchController(): KallieNotchOverlayController? {
    clearStandaloneWakeOrb()
    val a11yNotch = KallieAccessibilityService.instance?.notchController
    if (a11yNotch != null) {
      clearFallbackNotchController()
      return a11yNotch
    }
    if (canDrawSystemOverlays()) {
      synchronized(notchLock) {
        if (fallbackNotchController == null) {
          fallbackNotchController = KallieNotchOverlayController(
            context = reactContext.applicationContext,
            isAccessibilityContext = false,
            onReturnToApp = { launchSelf() },
            onStopPressed = { emitNotchStop() },
            onConfirmResult = { reqId, approved -> emitNotchConfirm(reqId, approved) }
          )
        }
        return fallbackNotchController
      }
    }
    return null
  }

  private fun startActivityReliable(intent: Intent): Boolean {
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val a11y = KallieAccessibilityService.instance
    if (a11y != null && a11y.launchIntent(intent)) {
      return true
    }
    return try {
      reactContext.startActivity(intent)
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun launchSelf(): Boolean {
    val a11y = KallieAccessibilityService.instance
    if (a11y != null && a11y.bringKallieToFront()) {
      return true
    }
    val intent = reactContext.packageManager.getLaunchIntentForPackage(reactContext.packageName)?.apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
      )
    } ?: return false
    return startActivityReliable(intent)
  }

  @ReactMethod
  fun getCapabilities(promise: Promise) {
    val a11yConnected = KallieAccessibilityService.isConnected()
    val a11yEnabled = isAccessibilityEnabledInSettings()
    val notifConnected = KallieNotificationListener.isConnected()
    val notifEnabled = isNotificationListenerEnabled()
    val overlayGranted = canDrawSystemOverlays()

    val map = Arguments.createMap().apply {
      putBoolean("accessibilityConnected", a11yConnected)
      putBoolean("accessibilityEnabled", a11yEnabled)
      putBoolean("notificationAccessConnected", notifConnected)
      putBoolean("notificationAccessEnabled", notifEnabled)
      putBoolean("overlayPermissionGranted", overlayGranted)
      putBoolean("notchAvailable", a11yConnected || overlayGranted)
    }
    promise.resolve(map)
  }

  @ReactMethod
  fun openAccessibilitySettings(promise: Promise) {
    promise.resolve(startActivityReliable(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)))
  }

  @ReactMethod
  fun openNotificationListenerSettings(promise: Promise) {
    promise.resolve(startActivityReliable(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)))
  }

  @ReactMethod
  fun openOverlaySettings(promise: Promise) {
    val intent = Intent(
      Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
      Uri.parse("package:" + reactContext.packageName)
    )
    promise.resolve(startActivityReliable(intent))
  }

  @ReactMethod
  fun openAppDetailsSettings(promise: Promise) {
    val intent = Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.parse("package:" + reactContext.packageName)
    )
    promise.resolve(startActivityReliable(intent))
  }

  @ReactMethod
  fun getInstallSource(promise: Promise) {
    try {
      val pm = reactContext.packageManager
      val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        pm.getInstallSourceInfo(reactContext.packageName).installingPackageName ?: ""
      } else {
        @Suppress("DEPRECATION")
        pm.getInstallerPackageName(reactContext.packageName) ?: ""
      }
      val isPlayStore = installer == "com.android.vending"
      promise.resolve(Arguments.createMap().apply {
        putString("installerPackage", installer)
        putBoolean("isSideloaded", !isPlayStore)
      })
    } catch (_: Throwable) {
      promise.resolve(Arguments.createMap().apply {
        putString("installerPackage", "")
        putBoolean("isSideloaded", true)
      })
    }
  }

  @ReactMethod
  fun listInstalledApps(query: String?, promise: Promise) {
    bgExecutor.execute {
      try {
        val apps = appIndex.getLauncherAppsCached()
        val q = query?.trim() ?: ""
        val filtered = if (q.isEmpty()) {
          apps
        } else {
          KallieAppIndex.rankApps(apps, q).map { it.first }
        }
        val arr = Arguments.createArray()
        for (entry in filtered.take(100)) {
          val item = Arguments.createMap().apply {
            putString("label", entry.label)
            putString("packageName", entry.packageName)
          }
          arr.pushMap(item)
        }
        promise.resolve(arr)
      } catch (err: Throwable) {
        promise.reject("LIST_APPS_ERR", err.message, err)
      }
    }
  }

  private fun launchAndVerify(
    intent: Intent,
    pkg: String,
    label: String,
    promise: Promise
  ) {
    val a11y = KallieAccessibilityService.instance
    if (a11y != null) {
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 5800L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("packageName", pkg)
          putString("label", label)
          putString("error", "Timed out waiting for $label to open.")
        })
      }
      a11y.launchAndWaitForForegroundPackage(intent, pkg, 3200L) { launched, verified, actualPkg ->
        if (!settled.compareAndSet(false, true)) return@launchAndWaitForForegroundPackage
        mainHandler.removeCallbacks(timeoutTask)
        if (!launched) {
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", false)
            putString("error", "Android blocked launching $label. Enable Phone Control Accessibility.")
          })
          return@launchAndWaitForForegroundPackage
        }
        if (!verified && actualPkg == reactContext.packageName && pkg != reactContext.packageName) {
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", false)
            putString("packageName", pkg)
            putString("label", label)
            putString("actualPackage", actualPkg)
            putString("error", "Could not bring $label to the foreground (still on Kallie).")
          })
          return@launchAndWaitForForegroundPackage
        }
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", true)
          putString("packageName", pkg)
          putString("label", label)
          putBoolean("verified", verified)
          if (actualPkg.isNotBlank()) putString("actualPackage", actualPkg)
        })
      }
      return
    }

    val started = startActivityReliable(intent)
    if (!started) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", "Android blocked launching $label. Enable Phone Control Accessibility.")
      })
      return
    }
    promise.resolve(Arguments.createMap().apply {
      putBoolean("ok", true)
      putString("packageName", pkg)
      putString("label", label)
      putBoolean("verified", false)
    })
  }

  @ReactMethod
  fun openApp(appNameOrPackage: String, promise: Promise) {
    val raw = appNameOrPackage.trim()
    if (raw.isEmpty()) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", "App name or package cannot be empty.")
      })
      return
    }

    bgExecutor.execute {
      try {
        val pm = reactContext.packageManager
        val directIntent = pm.getLaunchIntentForPackage(raw)
        if (directIntent != null) {
          val label = try {
            val info = pm.getApplicationInfo(raw, 0)
            pm.getApplicationLabel(info)?.toString()?.trim().orEmpty().ifBlank { raw }
          } catch (_: Throwable) {
            raw
          }
          launchAndVerify(directIntent, raw, label, promise)
          return@execute
        }

        var candidates = appIndex.getLauncherAppsCached()
        var ranked = KallieAppIndex.rankApps(candidates, raw)
        if (ranked.isEmpty()) {
          candidates = appIndex.getLauncherAppsCached(forceRefresh = true)
          ranked = KallieAppIndex.rankApps(candidates, raw)
        }

        val top = ranked.firstOrNull()
        if (top == null) {
          val installedArr = Arguments.createArray()
          for (entry in candidates.take(60)) {
            installedArr.pushString(entry.label)
          }
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", false)
            putString("error", "No installed app matched \"$raw\". Check installedApps to pick the exact app or ask the user.")
            putArray("installedApps", installedArr)
          })
          return@execute
        }

        if (ranked.size >= 2) {
          val topScore = top.second
          val secondScore = ranked[1].second
          if (topScore < 1000 && (topScore - secondScore) < 80) {
            val closeMatches = ranked
              .filter { topScore - it.second < 80 }
              .take(6)
              .map { it.first.label }
            val matchesArr = Arguments.createArray()
            for (name in closeMatches) {
              matchesArr.pushString(name)
            }
            promise.resolve(Arguments.createMap().apply {
              putBoolean("ok", false)
              putBoolean("ambiguous", true)
              putArray("matches", matchesArr)
              putString(
                "error",
                "Multiple installed apps match \"$raw\": ${closeMatches.joinToString(", ")}. Ask the user which one to open."
              )
            })
            return@execute
          }
        }

        val best = top.first
        val launchIntent = pm.getLaunchIntentForPackage(best.packageName)
        if (launchIntent == null) {
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", false)
            putString("error", "Found ${best.label} but it has no launchable activity.")
          })
          return@execute
        }

        launchAndVerify(launchIntent, best.packageName, best.label, promise)
      } catch (err: Throwable) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", err.message ?: "Failed to launch app")
        })
      }
    }
  }

  @ReactMethod
  fun openUrl(url: String, promise: Promise) {
    val raw = url.trim()
    if (raw.isEmpty()) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", "URL cannot be empty.")
      })
      return
    }
    val normalized = if (!SCHEME_REGEX.containsMatchIn(raw) && raw.contains('.') && !raw.contains(' ')) {
      "https://$raw"
    } else {
      raw
    }

    try {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(normalized))
      val a11y = KallieAccessibilityService.instance
      if (a11y != null) {
        val settled = AtomicBoolean(false)
        val timeoutTask = scheduleNativeTimeout(settled, 4500L) {
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", false)
            putString("error", "Timed out opening URL.")
          })
        }
        a11y.launchAndWaitForForegroundLeave(intent, reactContext.packageName, 1800L) { launched, leftApp, actualPkg ->
          if (!settled.compareAndSet(false, true)) return@launchAndWaitForForegroundLeave
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", launched)
            putBoolean("verified", leftApp)
            if (actualPkg.isNotBlank()) putString("actualPackage", actualPkg)
            if (!launched) putString("error", "No app installed to handle this link or Android blocked launch.")
          })
        }
        return
      }

      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      reactContext.startActivity(intent)
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", true)
        putBoolean("verified", false)
      })
    } catch (_: ActivityNotFoundException) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", "No app installed to handle this link.")
      })
    } catch (err: Throwable) {
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("error", err.message ?: "Failed to open URL.")
      })
    }
  }

  @ReactMethod
  fun bringKallieToFront(promise: Promise) {
    val a11y = KallieAccessibilityService.instance
    val launch = reactContext.packageManager.getLaunchIntentForPackage(reactContext.packageName)?.apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
      )
    }
    if (a11y != null && launch != null) {
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 2500L) {
        promise.resolve(false)
      }
      a11y.launchAndWaitForForegroundPackage(launch, reactContext.packageName, 1200L) { launched, verified, _ ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(launched && verified)
        }
      }
      return
    }
    promise.resolve(launchSelf())
  }

  @ReactMethod
  fun getDeviceStatus(promise: Promise) {
    try {
      val batteryIntent = reactContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
      val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
      val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
      val batteryPct = if (level >= 0 && scale > 0) (level * 100) / scale else -1
      val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
      val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
        status == BatteryManager.BATTERY_STATUS_FULL

      val audioManager = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val maxMusic = audioManager?.getStreamMaxVolume(AudioManager.STREAM_MUSIC) ?: 15
      val curMusic = audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 0
      val musicVolumePct = if (maxMusic > 0) (curMusic * 100) / maxMusic else 0

      val fgPkg = KallieAccessibilityService.instance?.currentForegroundPackage
        ?.ifBlank { KallieAccessibilityService.instance?.lastForegroundPackage ?: "" } ?: ""

      val map = Arguments.createMap().apply {
        putInt("batteryPercent", batteryPct)
        putBoolean("isCharging", isCharging)
        putInt("mediaVolumePercent", musicVolumePct)
        putString("foregroundPackage", fgPkg)
        putBoolean("accessibilityConnected", KallieAccessibilityService.isConnected())
        putBoolean("notificationAccessConnected", KallieNotificationListener.isConnected())
      }
      promise.resolve(map)
    } catch (err: Throwable) {
      promise.reject("DEVICE_STATUS_ERR", err.message, err)
    }
  }

  @ReactMethod
  fun setMediaVolume(percent: Int, promise: Promise) {
    try {
      val audioManager = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (audioManager == null) {
        promise.resolve(false)
        return
      }
      val clamped = percent.coerceIn(0, 100)
      val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
      val target = (maxVol * clamped + 50) / 100
      audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
      promise.resolve(true)
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun getScreenUi(maxNodes: Int, promise: Promise) {
    getScreenUiWithOptions(maxNodes, false, promise)
  }

  @ReactMethod
  fun getScreenUiWithOptions(maxNodes: Int, compact: Boolean, promise: Promise) {
    val svc = KallieAccessibilityService.instance
    if (svc == null) {
      promise.resolve(
        """{"ok":false,"error":"Phone Control Accessibility is not enabled. Enable Kallie in Android Accessibility settings."}"""
      )
      return
    }
    val settled = AtomicBoolean(false)
    val timeoutTask = scheduleNativeTimeout(settled, 4200L) {
      promise.resolve("""{"ok":false,"error":"Timed out reading screen UI."}""")
    }
    svc.dumpScreenUiJsonAsync(maxNodes, compact) { json ->
      if (settled.compareAndSet(false, true)) {
        mainHandler.removeCallbacks(timeoutTask)
        promise.resolve(json)
      }
    }
  }

  @ReactMethod
  fun inspectNodeLabel(nodeIndex: Int, promise: Promise) {
    val svc = KallieAccessibilityService.instance
    if (svc == null) {
      promise.resolve("")
      return
    }
    val settled = AtomicBoolean(false)
    val timeoutTask = scheduleNativeTimeout(settled, 1800L) {
      promise.resolve("")
    }
    svc.inspectNodeLabelAsync(nodeIndex, null) { label ->
      if (settled.compareAndSet(false, true)) {
        mainHandler.removeCallbacks(timeoutTask)
        promise.resolve(label)
      }
    }
  }

  @ReactMethod
  fun inspectNodeAt(x: Double, y: Double, promise: Promise) {
    val svc = KallieAccessibilityService.instance
    if (svc == null) {
      promise.resolve("""{"ok":false,"found":false,"label":""}""")
      return
    }
    val settled = AtomicBoolean(false)
    val timeoutTask = scheduleNativeTimeout(settled, 2000L) {
      promise.resolve("""{"ok":false,"found":false,"label":""}""")
    }
    svc.inspectNodeAtAsync(x.toInt(), y.toInt()) { json ->
      if (settled.compareAndSet(false, true)) {
        mainHandler.removeCallbacks(timeoutTask)
        promise.resolve(json)
      }
    }
  }

  @ReactMethod
  fun waitForUiSettle(quietMs: Int, maxWaitMs: Int, promise: Promise) {
    val svc = KallieAccessibilityService.instance
    if (svc == null) {
      promise.resolve(false)
      return
    }
    val settled = AtomicBoolean(false)
    val safeMax = maxWaitMs.coerceIn(100, 4000).toLong()
    val timeoutTask = scheduleNativeTimeout(settled, safeMax + 400L) {
      promise.resolve(true)
    }
    svc.waitForUiSettle(quietMs = quietMs.toLong(), maxWaitMs = safeMax) {
      if (settled.compareAndSet(false, true)) {
        mainHandler.removeCallbacks(timeoutTask)
        promise.resolve(true)
      }
    }
  }

  @ReactMethod
  fun tapElement(query: String?, nodeIndex: Int, promise: Promise) {
    tapElementPinned(query, nodeIndex, -1.0, promise)
  }

  @ReactMethod
  fun tapElementPinned(query: String?, nodeIndex: Int, snapshotId: Double, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 4800L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Tap timed out.")
        })
      }
      val idxOrNull = if (nodeIndex >= 0) nodeIndex else null
      val snapOrNull = if (snapshotId > 0.0) snapshotId.toLong() else null
      svc.actionExecutor.tapElement(query, idxOrNull, snapOrNull) { outcome ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(outcomeToMap(outcome))
        }
      }
    }
  }

  @ReactMethod
  fun longPressElement(query: String?, nodeIndex: Int, snapshotId: Double, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 5200L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Long press timed out.")
        })
      }
      val idxOrNull = if (nodeIndex >= 0) nodeIndex else null
      val snapOrNull = if (snapshotId > 0.0) snapshotId.toLong() else null
      svc.actionExecutor.longPressElement(query, idxOrNull, snapOrNull) { outcome ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(outcomeToMap(outcome))
        }
      }
    }
  }

  @ReactMethod
  fun tapXY(x: Double, y: Double, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 4800L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Tap gesture timed out.")
        })
      }
      svc.actionExecutor.tapXY(x.toFloat(), y.toFloat()) { ok, err ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          resolveWithOptionalSettle(if (ok) 140L else 0L) {
            promise.resolve(Arguments.createMap().apply {
              putBoolean("ok", ok)
              if (!ok && err != null) putString("error", err)
            })
          }
        }
      }
    }
  }

  @ReactMethod
  fun typeText(text: String, targetQuery: String?, submitMode: String, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 6200L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Text entry timed out.")
        })
      }
      svc.actionExecutor.typeText(text, targetQuery, submitMode) { outcome ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(outcomeToMap(outcome))
        }
      }
    }
  }

  @ReactMethod
  fun scrollScreen(direction: String, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 4800L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Scroll timed out.")
        })
      }
      svc.actionExecutor.scrollDirection(direction) { outcome ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(outcomeToMap(outcome))
        }
      }
    }
  }

  @ReactMethod
  fun swipeScreen(
    x1: Double,
    y1: Double,
    x2: Double,
    y2: Double,
    durationMs: Int,
    promise: Promise
  ) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 4800L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Swipe timed out.")
        })
      }
      svc.actionExecutor.swipe(x1.toFloat(), y1.toFloat(), x2.toFloat(), y2.toFloat(), durationMs.toLong()) { ok, err ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          resolveWithOptionalSettle(if (ok) 140L else 0L) {
            promise.resolve(Arguments.createMap().apply {
              putBoolean("ok", ok)
              if (!ok && err != null) putString("error", err)
            })
          }
        }
      }
    }
  }

  @ReactMethod
  fun performSystemAction(action: String, promise: Promise) {
    withAccessibility(promise) { svc ->
      val (ok, err) = svc.runSystemAction(action)
      resolveWithOptionalSettle(if (ok) 180L else 0L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", ok)
          if (!ok && err != null) putString("error", err)
        })
      }
    }
  }

  @ReactMethod
  fun takeScreenshot(maxWidth: Int, promise: Promise) {
    withAccessibility(promise) { svc ->
      val settled = AtomicBoolean(false)
      val timeoutTask = scheduleNativeTimeout(settled, 4500L) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", false)
          putString("error", "Screenshot timed out.")
        })
      }
      svc.captureScreenshotBase64(maxWidth) { base64, err ->
        if (settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(timeoutTask)
          promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", base64 != null)
            if (base64 != null) putString("jpegBase64", base64)
            if (err != null) putString("error", err)
          })
        }
      }
    }
  }

  @ReactMethod
  fun listRecentNotifications(appFilter: String?, promise: Promise) {
    bgExecutor.execute {
      try {
        promise.resolve(KallieNotificationListener.listRecentEnvelopeJson(appFilter))
      } catch (_: Throwable) {
        promise.resolve("""{"notificationAccessConnected":false,"notifications":[]}""")
      }
    }
  }

  @ReactMethod
  fun hasReplyableNotification(key: String, promise: Promise) {
    promise.resolve(KallieNotificationListener.hasReplyableNotification(key))
  }

  @ReactMethod
  fun replyToNotification(key: String, replyText: String, promise: Promise) {
    bgExecutor.execute {
      val (ok, msg) = KallieNotificationListener.replyToKey(key, replyText)
      promise.resolve(Arguments.createMap().apply {
        putBoolean("ok", ok)
        if (ok) putString("message", msg) else putString("error", msg)
      })
    }
  }

  @ReactMethod
  fun showNotch(state: String, statusText: String, audioLevel: Double) {
    getActiveNotchController()?.showOrUpdate(state, statusText, audioLevel.toFloat(), autoAttach = true)
  }

  @ReactMethod
  fun updateNotch(state: String, statusText: String, audioLevel: Double) {
    getActiveNotchController()?.showOrUpdate(state, statusText, audioLevel.toFloat(), autoAttach = false)
  }

  @ReactMethod
  fun setNotchAudioLevel(audioLevel: Double) {
    getActiveNotchController()?.setAudioLevel(audioLevel.toFloat())
  }

  @ReactMethod
  fun clearNotchAction() {
    getActiveNotchController()?.clearActionState()
  }

  @ReactMethod
  fun showNotchConfirm(requestId: String, title: String, preview: String, approveLabel: String) {
    val controller = getActiveNotchController()
    if (controller == null || !controller.showConfirm(requestId, title, preview, approveLabel)) {
      emitNotchConfirm(requestId, false)
    }
  }

  /**
   * Attempts to display the Confirm Card and resolves `true` if visible or `false` if no
   * overlay window is available — without auto-emitting a denial so Tier-2 actions can
   * fall back to voice confirmation while Tier-3 actions fail closed.
   */
  @ReactMethod
  fun tryShowNotchConfirm(
    requestId: String,
    title: String,
    preview: String,
    approveLabel: String,
    promise: Promise
  ) {
    val controller = getActiveNotchController()
    val shown = controller != null && controller.showConfirm(requestId, title, preview, approveLabel)
    promise.resolve(shown)
  }

  @ReactMethod
  fun clearNotchConfirm(requestId: String?) {
    getActiveNotchController()?.clearConfirm(requestId)
  }

  @ReactMethod
  fun hideNotch() {
    KallieAccessibilityService.instance?.notchController?.hide()
    clearFallbackNotchController()
  }

  @ReactMethod
  fun showTapIndicator(x: Double, y: Double) {
    getActiveNotchController()?.showTapIndicator(x.toFloat(), y.toFloat())
  }

  override fun invalidate() {
    clearFallbackNotchController()
    KallieAutomationForegroundService.stop(reactContext)
    KallieHeadlessKeepAlive.unbindReactContext(reactContext)
    appIndex.stop()
    try { bgExecutor.shutdownNow() } catch (_: Throwable) {}
    if (activeContextRef?.get() === reactContext) {
      activeContextRef = null
    }
    if (activeModuleRef?.get() === this) {
      activeModuleRef = null
    }
    super.invalidate()
  }
}

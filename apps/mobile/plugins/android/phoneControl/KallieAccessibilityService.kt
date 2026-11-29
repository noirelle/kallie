package com.kallie.app

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.res.Resources
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Thin Android AccessibilityService lifecycle shell with:
 * - Event-driven UI settle waiters (zero idle CPU overhead when not awaiting)
 * - Accurate foreground package tracking (gated to TYPE_WINDOW_STATE_CHANGED)
 * - Full physical display bounds (WindowManager.maximumWindowMetrics / Display.getRealMetrics)
 * - Off-main-thread system shade checks with legacy AccessibilityWindowInfo recycling
 * - Delegates UI inspection to KallieUiTreeInspector and actions to KallieActionExecutor
 */
class KallieAccessibilityService : AccessibilityService() {
  companion object {
    @Volatile
    var instance: KallieAccessibilityService? = null
      private set

    fun isConnected(): Boolean = instance != null

    private val SENSITIVE_PRIVACY_PACKAGE_KEYWORDS = listOf(
      "1password", "bitwarden", "keepass", "lastpass", "dashlane", "enpass", "nordpass", "protonpass",
      "authenticator", "authy",
      "gcash", "paymaya", "maya", "bpi", "bdo", "unionbank", "metrobank", "landbank", "rcbc", "seabank", "gotyme", "tonik",
      "paypal", "venmo", "cashapp", "chase", "bankofamerica", "wellsfargo", "citibank", "capitalone", "revolut", "wise", "monzo", "chime",
      "metamask", "coinbase", "binance", "trustwallet", "phantom", "exodus",
      "walletnfcrel", "wallet", "banking", "mbanking"
    )

    private val IME_PACKAGE_KEYWORDS = listOf(
      "inputmethod", "keyboard", "gboard", "swiftkey", "latinime", "honeyboard"
    )

    fun isSensitivePrivacyPackage(pkg: String?): Boolean {
      val lower = pkg?.trim()?.lowercase() ?: return false
      if (lower.isEmpty()) return false
      return SENSITIVE_PRIVACY_PACKAGE_KEYWORDS.any { lower.contains(it) }
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val bgExecutor = Executors.newFixedThreadPool(3)
  private val foregroundListeners = CopyOnWriteArrayList<(String) -> Unit>()

  // Event-driven UI settle state (zero idle overhead when awaitingSettle == false)
  private val awaitingSettle = AtomicBoolean(false)
  private val settleListeners = CopyOnWriteArrayList<() -> Unit>()

  lateinit var uiInspector: KallieUiTreeInspector
    private set

  lateinit var actionExecutor: KallieActionExecutor
    private set

  var notchController: KallieNotchOverlayController? = null
    private set

  @Volatile
  var lastForegroundPackage: String = ""
    private set

  @Volatile
  var currentForegroundPackage: String = ""
    private set

  @Volatile
  private var systemShadeOpen = false

  private val shadeRestorePoll: Runnable = object : Runnable {
    override fun run() {
      if (!systemShadeOpen) return
      if (notchController?.needsSystemShadeSuppression() != true) {
        updateSystemShadeSuppression(false)
        return
      }
      bgExecutor.execute {
        val stillOpen = isSystemShadeOrPanelOpen()
        mainHandler.post {
          if (!stillOpen) {
            updateSystemShadeSuppression(false)
          } else if (systemShadeOpen) {
            mainHandler.postDelayed(this, 240L)
          }
        }
      }
    }
  }

  fun isSystemUiPackage(pkg: String): Boolean {
    return pkg == "com.android.systemui" ||
      pkg.startsWith("com.oplus.systemui") ||
      pkg.startsWith("com.coloros.systemui")
  }

  private fun isImePackage(pkg: String): Boolean {
    val lower = pkg.lowercase()
    return IME_PACKAGE_KEYWORDS.any { lower.contains(it) }
  }

  /**
   * Returns full physical display bounds matching getBoundsInScreen() and dispatchGesture(),
   * avoiding Resources.getSystem().displayMetrics clipping/clamping on edge-to-edge Android 11–15.
   */
  fun getRealScreenBounds(): Rect {
    try {
      val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
      if (wm != null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          val bounds = wm.maximumWindowMetrics.bounds
          if (bounds.width() > 0 && bounds.height() > 0) {
            return Rect(bounds)
          }
        } else {
          val dm = DisplayMetrics()
          @Suppress("DEPRECATION")
          wm.defaultDisplay?.getRealMetrics(dm)
          if (dm.widthPixels > 0 && dm.heightPixels > 0) {
            return Rect(0, 0, dm.widthPixels, dm.heightPixels)
          }
        }
      }
    } catch (_: Throwable) {
      // Fallback below
    }
    val fallback = Resources.getSystem().displayMetrics
    return Rect(0, 0, fallback.widthPixels.coerceAtLeast(1), fallback.heightPixels.coerceAtLeast(1))
  }

  fun <T> runOnMainSync(timeoutMs: Long = 1000L, block: () -> T): T? {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return try { block() } catch (_: Throwable) { null }
    }
    val ref = AtomicReference<T?>(null)
    val latch = CountDownLatch(1)
    mainHandler.post {
      try {
        ref.set(block())
      } catch (_: Throwable) {
        ref.set(null)
      } finally {
        latch.countDown()
      }
    }
    try {
      latch.await(timeoutMs, TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      return null
    }
    return ref.get()
  }

  private fun isSystemShadeOrPanelOpen(evType: Int = 0, evPkg: String = "", evClass: String = ""): Boolean {
    try {
      val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      if (km?.isKeyguardLocked == true) {
        return true
      }
    } catch (_: Throwable) {}

    val screenBounds = getRealScreenBounds()
    val minShadeHeight = (screenBounds.height() * 0.24f).toInt()
    val minShadeWidth = (screenBounds.width() * 0.45f).toInt()

    val windowList = try { windows } catch (_: Throwable) { null }
    if (!windowList.isNullOrEmpty()) {
      val bounds = Rect()
      try {
        for (win in windowList) {
          val root = try { win.root } catch (_: Throwable) { null }
          val pkg = root?.packageName?.toString() ?: ""
          KallieUiTreeInspector.recycleNodeIfLegacy(root)
          val isSystemUiPkg = isSystemUiPackage(pkg)
          val isSystemType = win.type == AccessibilityWindowInfo.TYPE_SYSTEM

          if (!isSystemType && !isSystemUiPkg) continue

          win.getBoundsInScreen(bounds)
          val isLargePanel = bounds.height() >= minShadeHeight && bounds.width() >= minShadeWidth
          if (isLargePanel && (isSystemUiPkg || win.isFocused || win.isActive)) {
            return true
          }
        }
      } finally {
        for (win in windowList) {
          KallieUiTreeInspector.recycleWindowIfLegacy(win)
        }
      }
    }

    if (evType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
      if (
        (evPkg == "com.android.systemui" || evPkg.contains("systemui")) &&
        (evClass.contains("Shade", ignoreCase = true) ||
          evClass.contains("QuickSettings", ignoreCase = true) ||
          evClass.contains("ControlCenter", ignoreCase = true) ||
          evClass.contains("StatusBar", ignoreCase = true) ||
          evClass.contains("Panel", ignoreCase = true))
      ) {
        return true
      }
    }

    return false
  }

  private fun updateSystemShadeSuppression(suppressed: Boolean) {
    if (systemShadeOpen == suppressed) return
    systemShadeOpen = suppressed
    notchController?.setSystemOverlaySuppressed(suppressed)
    mainHandler.removeCallbacks(shadeRestorePoll)
    if (suppressed) {
      mainHandler.postDelayed(shadeRestorePoll, 240L)
    }
  }

  override fun onServiceConnected() {
    super.onServiceConnected()
    uiInspector = KallieUiTreeInspector(this)
    actionExecutor = KallieActionExecutor(this, uiInspector, mainHandler, bgExecutor)
    instance = this
    notchController = KallieNotchOverlayController(
      context = this,
      isAccessibilityContext = true,
      onReturnToApp = { bringKallieToFront() },
      onStopPressed = { KalliePhoneControlModule.emitNotchStop() },
      onConfirmResult = { reqId, approved ->
        KalliePhoneControlModule.emitNotchConfirm(reqId, approved)
      }
    )
    KalliePhoneControlModule.onAccessibilityConnected()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    val evType = event?.eventType ?: return

    // Fast-path event-driven UI settle notification (0 work when awaitingSettle == false)
    if (awaitingSettle.get() && (
        evType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
        evType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED ||
        evType == AccessibilityEvent.TYPE_VIEW_SCROLLED
      )
    ) {
      for (listener in settleListeners) {
        try { listener() } catch (_: Throwable) {}
      }
    }

    if (
      evType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
      evType == AccessibilityEvent.TYPE_WINDOWS_CHANGED
    ) {
      if (notchController?.needsSystemShadeSuppression() == true) {
        val evPkg = event.packageName?.toString() ?: ""
        val evClass = event.className?.toString() ?: ""
        bgExecutor.execute {
          val open = isSystemShadeOrPanelOpen(evType, evPkg, evClass)
          mainHandler.post { updateSystemShadeSuppression(open) }
        }
      } else if (systemShadeOpen) {
        updateSystemShadeSuppression(false)
      }
    }

    // Gate foreground package updates strictly to TYPE_WINDOW_STATE_CHANGED of real app windows
    // so toasts, keyboards, and background content updates cannot corrupt currentForegroundPackage.
    if (evType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
      val pkg = event.packageName?.toString() ?: return
      if (pkg.isNotBlank() && !isSystemUiPackage(pkg) && !isImePackage(pkg)) {
        if (pkg != currentForegroundPackage && ::uiInspector.isInitialized) {
          uiInspector.clearCache()
        }
        currentForegroundPackage = pkg
        if (pkg != packageName) {
          lastForegroundPackage = pkg
        }
        for (listener in foregroundListeners) {
          try { listener(pkg) } catch (_: Throwable) {}
        }
      }
    }
  }

  override fun onInterrupt() {
    // No-op
  }

  override fun onUnbind(intent: Intent?): Boolean {
    teardownState()
    KalliePhoneControlModule.emitAccessibilityStatus(false)
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    teardownState()
    try { bgExecutor.shutdownNow() } catch (_: Throwable) {}
    super.onDestroy()
  }

  private fun teardownState() {
    mainHandler.removeCallbacks(shadeRestorePoll)
    foregroundListeners.clear()
    settleListeners.clear()
    awaitingSettle.set(false)
    systemShadeOpen = false
    if (::uiInspector.isInitialized) {
      uiInspector.clearCache()
    }
    notchController?.hide()
    notchController = null
    instance = null
  }

  /**
   * Event-driven UI settle waiter. Resolves once accessibility events stay quiet for `quietMs`
   * (and if `minSemanticNodes > 0`, once at least that many semantic nodes exist), bounded by `maxWaitMs`.
   */
  fun waitForUiSettle(
    quietMs: Long = 160L,
    maxWaitMs: Long = 1200L,
    minSemanticNodes: Int = 0,
    onSettled: () -> Unit
  ) {
    val safeQuiet = quietMs.coerceIn(60L, 600L)
    val safeMax = maxWaitMs.coerceIn(safeQuiet, 4000L)
    val done = AtomicBoolean(false)
    lateinit var listener: () -> Unit
    lateinit var quietRunnable: Runnable
    lateinit var maxRunnable: Runnable

    val finish = {
      if (done.compareAndSet(false, true)) {
        settleListeners.remove(listener)
        if (settleListeners.isEmpty()) awaitingSettle.set(false)
        mainHandler.removeCallbacks(quietRunnable)
        mainHandler.removeCallbacks(maxRunnable)
        onSettled()
      }
    }

    quietRunnable = Runnable {
      if (done.get()) return@Runnable
      if (minSemanticNodes > 0 && ::uiInspector.isInitialized) {
        bgExecutor.execute {
          val snap = try { uiInspector.captureSnapshot(maxNodes = 25, cacheResult = false) } catch (_: Throwable) { null }
          val count = snap?.nodes?.size ?: 0
          if (snap != null) KallieUiTreeInspector.recycleNodesIfLegacy(snap.allVisited)
          if (count >= minSemanticNodes) {
            mainHandler.post { finish() }
          } else if (!done.get()) {
            // Splash screen still inflating; re-arm quiet check until maxWaitMs expires
            mainHandler.postDelayed(quietRunnable, safeQuiet)
          }
        }
      } else {
        finish()
      }
    }

    maxRunnable = Runnable { finish() }

    listener = {
      if (!done.get()) {
        mainHandler.removeCallbacks(quietRunnable)
        mainHandler.postDelayed(quietRunnable, safeQuiet)
      }
    }

    settleListeners.add(listener)
    awaitingSettle.set(true)
    mainHandler.postDelayed(quietRunnable, safeQuiet)
    mainHandler.postDelayed(maxRunnable, safeMax)
  }

  fun readActiveRootPackage(): String {
    val root = try { rootInActiveWindow } catch (_: Throwable) { null }
    val pkg = root?.packageName?.toString() ?: currentForegroundPackage
    KallieUiTreeInspector.recycleNodeIfLegacy(root)
    return pkg
  }

  /**
   * Launches an Activity using the AccessibilityService context, which holds Android 10–16
   * Background Activity Launch (BAL) exemption for reliable cross-app switching.
   */
  fun launchIntent(intent: Intent): Boolean {
    return try {
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      startActivity(intent)
      true
    } catch (_: Throwable) {
      false
    }
  }

  fun bringKallieToFront(): Boolean {
    val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
      )
    } ?: return false
    return launchIntent(launch)
  }

  /**
   * Pre-registers a foreground listener BEFORE calling startActivity() so fast window
   * switches never race, then waits via event-driven waitForUiSettle (skipping splash skeletons).
   */
  fun launchAndWaitForForegroundPackage(
    intent: Intent,
    expectedPkg: String,
    timeoutMs: Long = 3200L,
    onDone: (launched: Boolean, verified: Boolean, actualPkg: String) -> Unit
  ) {
    val settled = AtomicBoolean(false)
    lateinit var listener: (String) -> Unit

    val timeoutRunnable = Runnable {
      foregroundListeners.remove(listener)
      if (settled.compareAndSet(false, true)) {
        val active = readActiveRootPackage()
        onDone(true, active == expectedPkg, active)
      }
    }

    listener = { pkg ->
      if (pkg == expectedPkg && settled.compareAndSet(false, true)) {
        foregroundListeners.remove(listener)
        mainHandler.removeCallbacks(timeoutRunnable)
        // Event-driven settle waits out Android 12+ cold-start splash screens while finishing fast on warm apps
        waitForUiSettle(quietMs = 200L, maxWaitMs = 2000L, minSemanticNodes = 2) {
          onDone(true, true, pkg)
        }
      }
    }

    foregroundListeners.add(listener)

    if (!launchIntent(intent)) {
      foregroundListeners.remove(listener)
      if (settled.compareAndSet(false, true)) {
        onDone(false, false, readActiveRootPackage())
      }
      return
    }

    val alreadyPkg = readActiveRootPackage()
    if (alreadyPkg == expectedPkg && settled.compareAndSet(false, true)) {
      foregroundListeners.remove(listener)
      waitForUiSettle(quietMs = 150L, maxWaitMs = 600L, minSemanticNodes = 1) {
        onDone(true, true, alreadyPkg)
      }
      return
    }

    mainHandler.postDelayed(timeoutRunnable, timeoutMs)
  }

  fun launchAndWaitForForegroundLeave(
    intent: Intent,
    leavePkg: String,
    timeoutMs: Long = 1800L,
    onDone: (launched: Boolean, leftApp: Boolean, actualPkg: String) -> Unit
  ) {
    val settled = AtomicBoolean(false)
    lateinit var listener: (String) -> Unit

    val timeoutRunnable = Runnable {
      foregroundListeners.remove(listener)
      if (settled.compareAndSet(false, true)) {
        val active = readActiveRootPackage()
        onDone(true, active.isNotBlank() && active != leavePkg, active)
      }
    }

    listener = { pkg ->
      if (pkg.isNotBlank() && pkg != leavePkg && settled.compareAndSet(false, true)) {
        foregroundListeners.remove(listener)
        mainHandler.removeCallbacks(timeoutRunnable)
        waitForUiSettle(quietMs = 200L, maxWaitMs = 1400L, minSemanticNodes = 2) {
          onDone(true, true, pkg)
        }
      }
    }

    foregroundListeners.add(listener)

    if (!launchIntent(intent)) {
      foregroundListeners.remove(listener)
      if (settled.compareAndSet(false, true)) {
        onDone(false, false, readActiveRootPackage())
      }
      return
    }

    mainHandler.postDelayed(timeoutRunnable, timeoutMs)
  }

  fun dumpScreenUiJsonAsync(
    maxNodes: Int = KallieUiTreeInspector.DEFAULT_MAX_NODES,
    compact: Boolean = false,
    onDone: (String) -> Unit
  ) {
    bgExecutor.execute {
      try {
        onDone(uiInspector.dumpScreenUiJson(maxNodes, compact))
      } catch (err: Throwable) {
        val screenBounds = getRealScreenBounds()
        onDone(
          JSONObject().apply {
            put("ok", false)
            put("error", err.message ?: "Failed to inspect screen UI.")
            put("w", screenBounds.width())
            put("h", screenBounds.height())
          }.toString()
        )
      }
    }
  }

  fun inspectNodeLabelAsync(nodeIndex: Int, snapshotId: Long? = null, onDone: (String) -> Unit) {
    bgExecutor.execute {
      try {
        onDone(uiInspector.inspectNodeLabel(nodeIndex, snapshotId))
      } catch (_: Throwable) {
        onDone("")
      }
    }
  }

  fun inspectNodeAtAsync(x: Int, y: Int, onDone: (String) -> Unit) {
    bgExecutor.execute {
      try {
        onDone(uiInspector.inspectNodeAt(x, y).toString())
      } catch (_: Throwable) {
        onDone("""{"ok":false,"found":false,"label":""}""")
      }
    }
  }

  fun runSystemAction(action: String): Pair<Boolean, String?> {
    val code = when (action.lowercase()) {
      "back" -> GLOBAL_ACTION_BACK
      "home" -> GLOBAL_ACTION_HOME
      "recents" -> GLOBAL_ACTION_RECENTS
      "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
      "quick_settings" -> GLOBAL_ACTION_QUICK_SETTINGS
      "lock_screen" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        GLOBAL_ACTION_LOCK_SCREEN
      } else {
        return Pair(false, "Lock screen requires Android 9.0 or higher.")
      }
      else -> return Pair(false, "Unknown system action: $action")
    }
    if (::uiInspector.isInitialized) uiInspector.clearCache()
    val ok = performGlobalAction(code)
    return if (ok) Pair(true, null) else Pair(false, "Android rejected system action '$action'.")
  }

  fun captureScreenshotBase64(maxWidth: Int, onDone: (String?, String?) -> Unit) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      onDone(null, "On-device Accessibility screenshots require Android 11+")
      return
    }
    val activePkg = readActiveRootPackage()
    if (isSensitivePrivacyPackage(activePkg) || isSensitivePrivacyPackage(currentForegroundPackage)) {
      onDone(null, "Screenshot blocked for privacy on banking or password-manager app.")
      return
    }
    try {
      takeScreenshot(
        Display.DEFAULT_DISPLAY,
        bgExecutor,
        object : TakeScreenshotCallback {
          override fun onSuccess(screenshot: ScreenshotResult) {
            var hwBitmap: Bitmap? = null
            var swBitmap: Bitmap? = null
            var scaled: Bitmap? = null
            try {
              hwBitmap = Bitmap.wrapHardwareBuffer(
                screenshot.hardwareBuffer,
                screenshot.colorSpace
              )
              screenshot.hardwareBuffer.close()
              if (hwBitmap == null) {
                onDone(null, "Failed to decode screenshot buffer.")
                return
              }
              val copied = hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
              hwBitmap.recycle()
              hwBitmap = null
              if (copied == null) {
                onDone(null, "Failed to copy screenshot bitmap.")
                return
              }
              swBitmap = copied
              val targetW = maxWidth.coerceIn(240, 1080)
              val finalBitmap = if (copied.width > targetW) {
                val targetH = (copied.height.toFloat() * (targetW.toFloat() / copied.width)).toInt()
                Bitmap.createScaledBitmap(copied, targetW, maxOf(1, targetH), true).also {
                  copied.recycle()
                  swBitmap = null
                }
              } else {
                copied.also { swBitmap = null }
              }
              scaled = finalBitmap
              val out = ByteArrayOutputStream()
              finalBitmap.compress(Bitmap.CompressFormat.JPEG, 65, out)
              val base64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
              onDone(base64, null)
            } catch (err: Throwable) {
              onDone(null, err.message ?: "Screenshot processing error")
            } finally {
              try { hwBitmap?.recycle() } catch (_: Throwable) {}
              try { swBitmap?.recycle() } catch (_: Throwable) {}
              try { scaled?.recycle() } catch (_: Throwable) {}
            }
          }

          override fun onFailure(errorCode: Int) {
            onDone(null, "Screenshot blocked or failed (code $errorCode). Secure screens cannot be captured.")
          }
        }
      )
    } catch (err: Throwable) {
      onDone(null, err.message ?: "Unable to capture screenshot")
    }
  }
}

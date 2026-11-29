package com.kallie.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.view.accessibility.AccessibilityNodeInfo
import java.util.concurrent.ExecutorService

/**
 * Reliable UI action executor backed by KallieUiTreeInspector and event-driven UI settle detection.
 *
 * Improvements over monolithic Phase-1 execution:
 * - Ref-pinned tapElement & longPressElement (eliminates 55-vs-90 drift and editable self-tap)
 * - Relaxed clickable ancestor traversal (maxDepth=5, supports full-width chat/list rows)
 * - targetQuery-first search-bar expansion before unrelated EditText fallback
 * - Verified ACTION_SET_TEXT (refresh + text check) with main-Looper ClipboardManager paste fallback
 * - Live-filter search recognition (uiChanged=true returns ok=true even without Search button)
 * - Localized & spatial Send button detection + ACTION_IME_ENTER + TYPE_INPUT_METHOD key fallback
 * - Container-aware ACTION_SCROLL_* before container-bounded gesture swipe
 * - Honest post-action uiChanged & reachedEnd verification via structural screen hashing
 */
class KallieActionExecutor(
  private val service: KallieAccessibilityService,
  private val inspector: KallieUiTreeInspector,
  private val mainHandler: Handler,
  private val executor: ExecutorService
) {
  data class ActionOutcome(
    val ok: Boolean,
    val message: String,
    val uiChanged: Boolean? = null,
    val reachedEnd: Boolean? = null,
    val snapshotId: Long? = null
  )

  companion object {
    private val SEND_ID_REGEX = Regex(
      "(^|_)(send|btn_send|send_btn|send_button|composer_send|message_send|chat_send)(_|$)",
      RegexOption.IGNORE_CASE
    )
    private val SEND_LABEL_KEYWORDS = setOf(
      "send", "send message", "send sms", "ipadala", "post", "reply"
    )
    private val SEARCH_LABEL_KEYWORDS = setOf(
      "search", "go", "submit", "done", "find"
    )
  }

  private fun clampCoord(value: Float, maxExclusive: Int): Float {
    val maxValid = (maxExclusive - 1).coerceAtLeast(0).toFloat()
    return value.coerceIn(0f, maxValid)
  }

  private fun dispatchGestureWithPassthrough(
    gesture: GestureDescription,
    gestureIntersectsOrb: Boolean,
    cancelError: String,
    unableError: String,
    afterDispatched: (() -> Unit)? = null,
    onDone: (Boolean, String?) -> Unit
  ) {
    mainHandler.post {
      val notch = service.notchController
      val needsPassthrough = gestureIntersectsOrb && notch?.isAttachedNow() == true
      if (needsPassthrough) {
        notch?.setGesturePassthrough(true, hideTemporarily = true)
      }

      val runDispatch = Runnable {
        val dispatched = try {
          service.dispatchGesture(
            gesture,
            object : AccessibilityService.GestureResultCallback() {
              override fun onCompleted(gestureDescription: GestureDescription?) {
                if (needsPassthrough) notch?.setGesturePassthrough(false, hideTemporarily = true)
                onDone(true, null)
              }

              override fun onCancelled(gestureDescription: GestureDescription?) {
                if (needsPassthrough) notch?.setGesturePassthrough(false, hideTemporarily = true)
                onDone(false, cancelError)
              }
            },
            null
          )
        } catch (err: Throwable) {
          if (needsPassthrough) notch?.setGesturePassthrough(false, hideTemporarily = true)
          onDone(false, err.message ?: unableError)
          return@Runnable
        }
        if (!dispatched) {
          if (needsPassthrough) notch?.setGesturePassthrough(false, hideTemporarily = true)
          onDone(false, unableError)
        } else {
          afterDispatched?.invoke()
        }
      }

      if (needsPassthrough) {
        mainHandler.postDelayed(runDispatch, 48L)
      } else {
        runDispatch.run()
      }
    }
  }

  fun tapXY(
    x: Float,
    y: Float,
    durationMs: Long = 65L,
    showRipple: Boolean = true,
    onDone: (Boolean, String?) -> Unit
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
      onDone(false, "Gesture injection requires Android 7.0+")
      return
    }
    if (!x.isFinite() || !y.isFinite()) {
      onDone(false, "Invalid tap coordinates.")
      return
    }
    val screenBounds = service.getRealScreenBounds()
    val cx = clampCoord(x, screenBounds.width())
    val cy = clampCoord(y, screenBounds.height())

    val gesture = try {
      val path = Path().apply { moveTo(cx, cy) }
      val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(30L, 1000L))
      GestureDescription.Builder().addStroke(stroke).build()
    } catch (err: Throwable) {
      onDone(false, err.message ?: "Unable to build tap gesture.")
      return
    }

    val overlapsOrb = service.notchController?.intersectsOrbBounds(cx, cy) == true
    dispatchGestureWithPassthrough(
      gesture = gesture,
      gestureIntersectsOrb = overlapsOrb,
      cancelError = "Tap gesture was cancelled by the system.",
      unableError = "Unable to dispatch tap gesture.",
      afterDispatched = if (showRipple) ({ service.notchController?.showTapIndicator(cx, cy) }) else null,
      onDone = onDone
    )
  }

  fun swipe(
    x1: Float,
    y1: Float,
    x2: Float,
    y2: Float,
    durationMs: Long = 380L,
    onDone: (Boolean, String?) -> Unit
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
      onDone(false, "Swipe gesture requires Android 7.0+")
      return
    }
    if (!x1.isFinite() || !y1.isFinite() || !x2.isFinite() || !y2.isFinite()) {
      onDone(false, "Invalid swipe coordinates.")
      return
    }
    val screenBounds = service.getRealScreenBounds()
    val sx1 = clampCoord(x1, screenBounds.width())
    val sy1 = clampCoord(y1, screenBounds.height())
    val sx2 = clampCoord(x2, screenBounds.width())
    val sy2 = clampCoord(y2, screenBounds.height())

    val gesture = try {
      val path = Path().apply {
        moveTo(sx1, sy1)
        lineTo(sx2, sy2)
      }
      val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(100L, 1200L))
      GestureDescription.Builder().addStroke(stroke).build()
    } catch (err: Throwable) {
      onDone(false, err.message ?: "Unable to build swipe gesture.")
      return
    }

    val overlapsOrb = service.notchController?.intersectsOrbPath(sx1, sy1, sx2, sy2) == true
    dispatchGestureWithPassthrough(
      gesture = gesture,
      gestureIntersectsOrb = overlapsOrb,
      cancelError = "Swipe cancelled.",
      unableError = "Unable to dispatch swipe.",
      onDone = onDone
    )
  }

  private fun findClickableAncestor(
    node: AccessibilityNodeInfo,
    targetRect: Rect? = null,
    extraToRecycle: MutableList<AccessibilityNodeInfo>,
    maxDepth: Int = 5
  ): AccessibilityNodeInfo? {
    val screenBounds = service.getRealScreenBounds()
    val screenArea = (screenBounds.width().toLong() * screenBounds.height().toLong()).coerceAtLeast(1L)
    val targetArea = if (targetRect != null) {
      (targetRect.width().toLong() * targetRect.height().toLong()).coerceAtLeast(1L)
    } else {
      0L
    }

    var cursor: AccessibilityNodeInfo? = node
    var depth = 0
    while (cursor != null && depth <= maxDepth) {
      if (cursor.isEnabled && KallieUiTreeInspector.supportsClickAction(cursor)) {
        if (depth == 0 || targetArea == 0L) return cursor
        val ancRect = Rect()
        cursor.getBoundsInScreen(ancRect)
        val ancArea = ancRect.width().toLong() * ancRect.height().toLong()
        // Allow normal full-width list rows / contact cards while rejecting whole-screen containers (>45% screen)
        if (ancArea < (screenArea * 0.45).toLong() && (ancArea <= targetArea * 18L || ancRect.height() <= (screenBounds.height() * 0.22f).toInt())) {
          return cursor
        }
        return null
      }
      val parent = cursor.parent
      if (parent != null) {
        extraToRecycle.add(parent)
      }
      cursor = parent
      depth++
    }
    return null
  }

  private fun findLongClickableAncestor(
    node: AccessibilityNodeInfo,
    extraToRecycle: MutableList<AccessibilityNodeInfo>,
    maxDepth: Int = 4
  ): AccessibilityNodeInfo? {
    var cursor: AccessibilityNodeInfo? = node
    var depth = 0
    while (cursor != null && depth <= maxDepth) {
      if (cursor.isEnabled && KallieUiTreeInspector.supportsLongClickAction(cursor)) {
        return cursor
      }
      val parent = cursor.parent
      if (parent != null) extraToRecycle.add(parent)
      cursor = parent
      depth++
    }
    return null
  }

  private fun settleAndVerify(
    beforeHash: String,
    quietMs: Long = 160L,
    maxWaitMs: Long = 850L,
    onVerified: (uiChanged: Boolean) -> Unit
  ) {
    service.waitForUiSettle(quietMs = quietMs, maxWaitMs = maxWaitMs) {
      executor.execute {
        val afterHash = try { inspector.captureLightweightHash() } catch (_: Throwable) { "" }
        val changed = beforeHash.isEmpty() || afterHash.isEmpty() || afterHash != beforeHash
        onVerified(changed)
      }
    }
  }

  fun tapElement(
    query: String?,
    nodeIndex: Int?,
    snapshotId: Long? = null,
    onDone: (ActionOutcome) -> Unit
  ) {
    executor.execute {
      val extraNodes = ArrayList<AccessibilityNodeInfo>(8)
      try {
        val (target, snap) = inspector.resolveTargetNode(
          query = query,
          nodeIndex = nodeIndex,
          snapshotId = snapshotId,
          allowEditable = false
        )
        if (target == null) {
          val msg = if (nodeIndex != null && !query.isNullOrBlank()) {
            "Screen changed since last inspection and element no longer matches. Call get_screen_ui again."
          } else {
            "Could not find matching UI element on screen."
          }
          onDone(ActionOutcome(false, msg))
          return@execute
        }

        val beforeHash = snap?.screenHash ?: inspector.captureLightweightHash()
        val cx = target.rect.centerX().toFloat()
        val cy = target.rect.centerY().toFloat()
        val label = target.primaryLabel().ifBlank { "element" }

        val clickableNode = findClickableAncestor(target.node, target.rect, extraNodes, maxDepth = 5)
        if (clickableNode != null && clickableNode.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
          service.notchController?.showTapIndicator(cx, cy)
          inspector.clearCache()
          settleAndVerify(beforeHash) { changed ->
            if (changed) {
              onDone(ActionOutcome(true, "Tapped $label", uiChanged = true))
            } else {
              // Some Litho/Compose/WebView nodes return true on ACTION_CLICK as a no-op -> real touch fallback
              tapXY(cx, cy, 65L, showRipple = false) { ok, err ->
                if (ok) {
                  settleAndVerify(beforeHash, quietMs = 150L, maxWaitMs = 700L) { changed2 ->
                    onDone(ActionOutcome(true, "Tapped $label at (${cx.toInt()}, ${cy.toInt()})", uiChanged = changed2))
                  }
                } else {
                  onDone(ActionOutcome(false, err ?: "Tap failed", uiChanged = false))
                }
              }
            }
          }
          return@execute
        }

        // Real touch hit-testing handles Compose/Litho/WebView non-clickable leaves accurately
        inspector.clearCache()
        tapXY(cx, cy, 65L, showRipple = true) { ok, err ->
          if (ok) {
            settleAndVerify(beforeHash) { changed ->
              onDone(ActionOutcome(true, "Tapped $label at (${cx.toInt()}, ${cy.toInt()})", uiChanged = changed))
            }
          } else {
            onDone(ActionOutcome(false, err ?: "Tap failed", uiChanged = false))
          }
        }
      } catch (err: Throwable) {
        onDone(ActionOutcome(false, err.message ?: "Failed to tap UI element."))
      } finally {
        KallieUiTreeInspector.recycleNodesIfLegacy(extraNodes)
      }
    }
  }

  fun longPressElement(
    query: String?,
    nodeIndex: Int?,
    snapshotId: Long? = null,
    onDone: (ActionOutcome) -> Unit
  ) {
    executor.execute {
      val extraNodes = ArrayList<AccessibilityNodeInfo>(8)
      try {
        val (target, snap) = inspector.resolveTargetNode(
          query = query,
          nodeIndex = nodeIndex,
          snapshotId = snapshotId,
          allowEditable = true
        )
        if (target == null) {
          onDone(ActionOutcome(false, "Could not find matching UI element to long-press."))
          return@execute
        }
        val beforeHash = snap?.screenHash ?: inspector.captureLightweightHash()
        val cx = target.rect.centerX().toFloat()
        val cy = target.rect.centerY().toFloat()
        val label = target.primaryLabel().ifBlank { "element" }

        val longNode = findLongClickableAncestor(target.node, extraNodes, maxDepth = 4)
        if (longNode != null && longNode.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)) {
          service.notchController?.showTapIndicator(cx, cy)
          inspector.clearCache()
          settleAndVerify(beforeHash) { changed ->
            onDone(ActionOutcome(true, "Long-pressed $label", uiChanged = changed))
          }
          return@execute
        }

        inspector.clearCache()
        tapXY(cx, cy, durationMs = 620L, showRipple = true) { ok, err ->
          if (ok) {
            settleAndVerify(beforeHash) { changed ->
              onDone(ActionOutcome(true, "Long-pressed $label", uiChanged = changed))
            }
          } else {
            onDone(ActionOutcome(false, err ?: "Long press failed", uiChanged = false))
          }
        }
      } catch (err: Throwable) {
        onDone(ActionOutcome(false, err.message ?: "Failed to long-press UI element."))
      } finally {
        KallieUiTreeInspector.recycleNodesIfLegacy(extraNodes)
      }
    }
  }

  private fun verifyNodeContainsText(editNode: AccessibilityNodeInfo, expected: String): Boolean {
    return try {
      editNode.refresh()
      if (editNode.isPassword) return true
      val actual = editNode.text?.toString() ?: ""
      if (expected.isEmpty()) return actual.isEmpty()
      actual.contains(expected) || actual.equals(expected, ignoreCase = true)
    } catch (_: Throwable) {
      false
    }
  }

  private fun pasteTextViaMainLooper(editNode: AccessibilityNodeInfo, text: String): Boolean {
    return try {
      val curLen = editNode.text?.length ?: 0
      if (curLen > 0) {
        val selArgs = Bundle().apply {
          putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
          putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, curLen)
        }
        editNode.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selArgs)
      }
      val clipResult = service.runOnMainSync(timeoutMs = 1000L) {
        val cm = service.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          ?: return@runOnMainSync Pair(false, null as ClipData?)
        val prev = try { cm.primaryClip } catch (_: Throwable) { null }
        cm.setPrimaryClip(ClipData.newPlainText("kallie_input", text))
        Pair(true, prev)
      }
      if (clipResult?.first != true) return false
      try { Thread.sleep(60L) } catch (_: InterruptedException) {}
      val pasted = editNode.performAction(AccessibilityNodeInfo.ACTION_PASTE)
      val previousClip = clipResult.second
      if (previousClip != null) {
        mainHandler.postDelayed({
          try {
            val cm = service.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(previousClip)
          } catch (_: Throwable) {}
        }, 350L)
      }
      pasted
    } catch (_: Throwable) {
      false
    }
  }

  private fun injectTextWithVerification(
    editNode: AccessibilityNodeInfo,
    editRect: Rect,
    text: String,
    onDone: (Boolean) -> Unit
  ) {
    val performInjection = { targetNode: AccessibilityNodeInfo ->
      val args = Bundle().apply {
        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
      }
      val setOk = targetNode.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
      if (setOk && verifyNodeContainsText(targetNode, text)) {
        onDone(true)
      } else {
        // Fallback to main-Looper clipboard paste when ACTION_SET_TEXT fails or is a WebView/Litho no-op
        val pasted = pasteTextViaMainLooper(targetNode, text)
        onDone(pasted || setOk)
      }
    }

    if (editNode.isFocused) {
      performInjection(editNode)
      return
    }

    editNode.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
    editNode.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    mainHandler.postDelayed({
      executor.execute {
        try { editNode.refresh() } catch (_: Throwable) {}
        if (editNode.isFocused || editRect.width() <= 4 || editRect.height() <= 4) {
          performInjection(editNode)
        } else {
          // Real touch focus fallback for Compose/WebView/Litho inputs that ignore ACTION_FOCUS
          tapXY(editRect.centerX().toFloat(), editRect.centerY().toFloat(), 65L, showRipple = false) { _, _ ->
            mainHandler.postDelayed({
              executor.execute {
                try { editNode.refresh() } catch (_: Throwable) {}
                performInjection(editNode)
              }
            }, 180L)
          }
        }
      }
    }, 100L)
  }

  private fun findMatchingEditable(
    snap: KallieUiTreeInspector.ScreenSnapshot,
    targetQuery: String?
  ): KallieUiTreeInspector.CapturedNode? {
    if (!targetQuery.isNullOrBlank()) {
      val qLower = targetQuery.trim().lowercase()
      return snap.nodes
        .filter { it.editable }
        .map { Pair(it, KallieUiTreeInspector.scoreQueryMatch(it, qLower, allowEditable = true)) }
        .filter { it.second > 0 }
        .maxByOrNull { it.second }
        ?.first
    }

    // No targetQuery -> prefer currently focused editable, else bottom-most composer/editable
    val focused = snap.nodes.firstOrNull { it.editable && it.focused }
    if (focused != null) return focused
    return snap.nodes.lastOrNull { it.editable }
  }

  fun typeText(
    text: String,
    targetQuery: String?,
    submitMode: String,
    onDone: (ActionOutcome) -> Unit
  ) {
    executor.execute {
      val extraNodes = ArrayList<AccessibilityNodeInfo>(8)
      try {
        val snap = inspector.captureSnapshot(KallieUiTreeInspector.DEFAULT_MAX_NODES, cacheResult = true)
        if (snap == null) {
          onDone(ActionOutcome(false, "No active window available for typing."))
          return@execute
        }

        val beforeHash = snap.screenHash
        // 1. If targetQuery was specified, match editable by query FIRST
        var editItem = findMatchingEditable(snap, targetQuery)

        // 2. If targetQuery was specified and no matching editable exists, expand a matching trigger
        //    BEFORE falling back to an unrelated EditText (e.g. Meta AI bar on Messenger).
        if (editItem == null && !targetQuery.isNullOrBlank()) {
          val qLower = targetQuery.trim().lowercase()
          val trigger = snap.nodes
            .map { Pair(it, KallieUiTreeInspector.scoreQueryMatch(it, qLower, allowEditable = true)) }
            .filter { it.second > 0 }
            .maxByOrNull { it.second }
            ?.first

          if (trigger != null) {
            val triggerRect = Rect(trigger.rect)
            val clickable = findClickableAncestor(trigger.node, triggerRect, extraNodes, maxDepth = 4)
            val clicked = clickable?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
            if (clicked) {
              service.notchController?.showTapIndicator(triggerRect.centerX().toFloat(), triggerRect.centerY().toFloat())
            }
            val continueAfterExpand = {
              service.waitForUiSettle(quietMs = 200L, maxWaitMs = 1100L) {
                executor.execute {
                  val expandedSnap = inspector.captureSnapshot(KallieUiTreeInspector.DEFAULT_MAX_NODES, cacheResult = true)
                  if (expandedSnap == null) {
                    onDone(ActionOutcome(false, "No active window available after opening input."))
                    return@execute
                  }
                  val expandedEdit = findMatchingEditable(expandedSnap, targetQuery)
                    ?: findMatchingEditable(expandedSnap, null)
                  if (expandedEdit == null) {
                    onDone(ActionOutcome(false, "Opened element but no editable input field appeared."))
                    return@execute
                  }
                  injectAndSubmit(expandedEdit, text, submitMode, expandedSnap.screenHash, onDone)
                }
              }
            }
            if (!clicked) {
              tapXY(triggerRect.centerX().toFloat(), triggerRect.centerY().toFloat(), 65L, showRipple = true) { _, _ ->
                continueAfterExpand()
              }
            } else {
              continueAfterExpand()
            }
            return@execute
          }

          // Only fall back to generic focused/any editable if no trigger matched targetQuery either
          editItem = findMatchingEditable(snap, null)
        }

        if (editItem != null) {
          injectAndSubmit(editItem, text, submitMode, beforeHash, onDone)
          return@execute
        }

        onDone(ActionOutcome(false, "No editable text field found on screen. Tap the input field first."))
      } catch (err: Throwable) {
        onDone(ActionOutcome(false, err.message ?: "Failed to type text."))
      } finally {
        KallieUiTreeInspector.recycleNodesIfLegacy(extraNodes)
      }
    }
  }

  private fun injectAndSubmit(
    editItem: KallieUiTreeInspector.CapturedNode,
    text: String,
    submitMode: String,
    beforeHash: String,
    onDone: (ActionOutcome) -> Unit
  ) {
    val editRect = Rect(editItem.rect)
    if (editRect.width() > 4 && editRect.height() > 4) {
      service.notchController?.showTapIndicator(editRect.centerX().toFloat(), editRect.centerY().toFloat())
    }
    injectTextWithVerification(editItem.node, editRect, text) { setOk ->
      if (!setOk) {
        onDone(ActionOutcome(false, "Failed to inject text into the input field."))
        return@injectTextWithVerification
      }
      completeTypeSubmit(editItem.node, editRect, submitMode, beforeHash, onDone)
    }
  }

  private fun completeTypeSubmit(
    editNode: AccessibilityNodeInfo,
    editRect: Rect,
    submitMode: String,
    beforeHash: String,
    onDone: (ActionOutcome) -> Unit
  ) {
    val mode = submitMode.trim().lowercase()
    if (mode.isEmpty() || mode == "none" || mode == "false") {
      inspector.clearCache()
      settleAndVerify(beforeHash, quietMs = 140L, maxWaitMs = 550L) { changed ->
        onDone(ActionOutcome(true, "Text entered successfully.", uiChanged = changed))
      }
      return
    }

    val preSubmitHash = try { inspector.captureLightweightHash() } catch (_: Throwable) { beforeHash }

    // 1. For search/enter: try Android 11+ ACTION_IME_ENTER first
    if ((mode == "search" || mode == "enter") && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      try { editNode.refresh() } catch (_: Throwable) {}
      if (editNode.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
        inspector.clearCache()
        settleAndVerify(preSubmitHash, quietMs = 200L, maxWaitMs = 950L) { changed ->
          onDone(ActionOutcome(true, "Typed and submitted via keyboard.", uiChanged = changed))
        }
        return
      }
    }

    // 2. Wait for UI to settle (Send button appears after typing, or live-filter search results populate)
    service.waitForUiSettle(quietMs = 220L, maxWaitMs = 950L) {
      executor.execute {
        val extraNodes = ArrayList<AccessibilityNodeInfo>(8)
        try {
          val refreshedSnap = inspector.captureSnapshot(KallieUiTreeInspector.DEFAULT_MAX_NODES, cacheResult = true)
          if (refreshedSnap != null) {
            val isSearchLike = mode == "search" || mode == "enter"
            val matchingButtons = refreshedSnap.nodes.filter { node ->
              if (node.editable || !node.enabled) return@filter false
              val d = node.desc.lowercase()
              val t = node.text.lowercase()
              val id = node.viewId.lowercase()
              if (isSearchLike) {
                SEARCH_LABEL_KEYWORDS.any { kw -> d == kw || t == kw || d.startsWith("$kw ") || t.startsWith("$kw ") } ||
                  id.contains("search_go") || id.contains("search_button") || id.contains("search_submit")
              } else {
                if (id.contains("sender")) return@filter false
                SEND_LABEL_KEYWORDS.any { kw -> d == kw || t == kw || d.startsWith("$kw ") || t.startsWith("$kw ") } ||
                  SEND_ID_REGEX.containsMatchIn(id)
              }
            }

            // Spatial fallback for chat Send: clickable button immediately to the right of the composer
            val spatialSendFallback = if (!isSearchLike && matchingButtons.isEmpty()) {
              refreshedSnap.nodes
                .filter { node ->
                  !node.editable && node.enabled && node.clickable &&
                    node.rect.left >= editRect.right - 24 &&
                    kotlin.math.abs(node.rect.centerY() - editRect.centerY()) <= (editRect.height().coerceAtLeast(48) * 1.4f)
                }
                .maxByOrNull { it.rect.centerX() }
            } else {
              null
            }

            val actionTarget = if (isSearchLike) {
              matchingButtons.firstOrNull()
            } else {
              matchingButtons.maxByOrNull { it.rect.centerY() } ?: spatialSendFallback
            }

            if (actionTarget != null) {
              val cx = actionTarget.rect.centerX().toFloat()
              val cy = actionTarget.rect.centerY().toFloat()
              val clickable = findClickableAncestor(actionTarget.node, actionTarget.rect, extraNodes, maxDepth = 3)
              val successMsg = if (mode == "search") "Searched successfully." else "Typed and sent message."
              if (clickable != null && clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                service.notchController?.showTapIndicator(cx, cy)
                inspector.clearCache()
                settleAndVerify(refreshedSnap.screenHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
                  onDone(ActionOutcome(true, successMsg, uiChanged = changed))
                }
                return@execute
              }
              inspector.clearCache()
              tapXY(cx, cy, 65L, showRipple = true) { ok, err ->
                if (ok) {
                  settleAndVerify(refreshedSnap.screenHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
                    onDone(ActionOutcome(true, successMsg, uiChanged = changed))
                  }
                } else {
                  onDone(ActionOutcome(false, err ?: "Could not tap the $mode button.", uiChanged = false))
                }
              }
              return@execute
            }

            // 3. For live-filter search bars (e.g. Messenger, Contacts, Settings), typing already
            //    updated visible results without needing a Search button -> return ok=true!
            if (mode == "search" && refreshedSnap.screenHash != beforeHash) {
              onDone(ActionOutcome(true, "Typed search query and live results updated.", uiChanged = true))
              return@execute
            }
          }

          // 4. Fallback: try ACTION_IME_ENTER for send mode (some web/chat apps send on Enter)
          if (mode == "send" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try { editNode.refresh() } catch (_: Throwable) {}
            if (editNode.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
              inspector.clearCache()
              settleAndVerify(preSubmitHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
                if (changed) {
                  onDone(ActionOutcome(true, "Typed and sent via keyboard.", uiChanged = true))
                } else {
                  tryImeKeyFallback(mode, preSubmitHash, onDone)
                }
              }
              return@execute
            }
          }

          // 5. Final fallback: inspect TYPE_INPUT_METHOD keyboard action key
          tryImeKeyFallback(mode, preSubmitHash, onDone)
        } catch (err: Throwable) {
          onDone(ActionOutcome(false, err.message ?: "Failed to submit text."))
        } finally {
          KallieUiTreeInspector.recycleNodesIfLegacy(extraNodes)
        }
      }
    }
  }

  private fun tryImeKeyFallback(
    mode: String,
    preSubmitHash: String,
    onDone: (ActionOutcome) -> Unit
  ) {
    val imeKeyRect = inspector.findImeActionKeyBounds(mode)
    if (imeKeyRect != null) {
      inspector.clearCache()
      tapXY(imeKeyRect.centerX().toFloat(), imeKeyRect.centerY().toFloat(), 65L, showRipple = true) { ok, _ ->
        if (ok) {
          settleAndVerify(preSubmitHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
            onDone(
              ActionOutcome(
                ok = true,
                message = if (mode == "search") "Searched via keyboard key." else "Typed and submitted via keyboard key.",
                uiChanged = changed
              )
            )
          }
        } else {
          onDone(
            ActionOutcome(
              false,
              "Text was entered, but the $mode button could not be triggered automatically. Inspect screen and tap it."
            )
          )
        }
      }
      return
    }
    onDone(
      ActionOutcome(
        false,
        "Text was entered, but the $mode button could not be triggered automatically. Inspect screen and tap it."
      )
    )
  }

  fun scrollDirection(direction: String, onDone: (ActionOutcome) -> Unit) {
    val dir = direction.trim().lowercase()
    if (dir != "up" && dir != "down" && dir != "left" && dir != "right") {
      onDone(ActionOutcome(false, "Unknown scroll direction: $direction"))
      return
    }

    executor.execute {
      try {
        val snap = inspector.captureSnapshot(KallieUiTreeInspector.DEFAULT_MAX_NODES, cacheResult = true)
        val beforeHash = snap?.screenHash ?: ""

        // 1. Container-aware semantic ACTION_SCROLL_* on the largest visible scrollable container
        val scrollContainer = snap?.nodes
          ?.filter { it.scrollable && it.enabled }
          ?.maxByOrNull { it.rect.width().toLong() * it.rect.height().toLong() }

        if (scrollContainer != null) {
          val semanticActionId = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            when (dir) {
              "down" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id
              "up" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id
              "right" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id
              "left" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id
              else -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
            }
          } else {
            if (dir == "down" || dir == "right") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
            else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
          }

          val fallbackForwardBack = if (dir == "down" || dir == "right") {
            AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
          } else {
            AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
          }

          val scrolled = scrollContainer.node.performAction(semanticActionId) ||
            (semanticActionId != fallbackForwardBack && scrollContainer.node.performAction(fallbackForwardBack))

          if (scrolled) {
            inspector.clearCache()
            settleAndVerify(beforeHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
              onDone(
                ActionOutcome(
                  ok = true,
                  message = if (changed) "Scrolled $dir." else "Scrolled $dir (reached end of list).",
                  uiChanged = changed,
                  reachedEnd = !changed
                )
              )
            }
            return@execute
          }
        }

        // 2. Fallback: container-bounded (or non-IME screen-bounded) gesture swipe
        val screenBounds = service.getRealScreenBounds()
        val imeTop = inspector.getSoftKeyboardTopY(screenBounds.height())
        val area = if (scrollContainer != null && scrollContainer.rect.width() > 120 && scrollContainer.rect.height() > 180) {
          Rect(scrollContainer.rect).apply { bottom = minOf(bottom, imeTop) }
        } else {
          Rect(0, 0, screenBounds.width(), imeTop)
        }

        val left = area.left.toFloat()
        val top = area.top.toFloat()
        val width = area.width().coerceAtLeast(100).toFloat()
        val height = area.height().coerceAtLeast(160).toFloat()

        val cx = left + width * 0.5f
        val safeBottom = top + height * 0.76f
        val safeTop = top + height * 0.24f
        val midY = top + height * 0.5f

        val onGestureDone: (Boolean, String?) -> Unit = { ok, err ->
          if (ok) {
            inspector.clearCache()
            settleAndVerify(beforeHash, quietMs = 180L, maxWaitMs = 800L) { changed ->
              onDone(
                ActionOutcome(
                  ok = true,
                  message = if (changed) "Scrolled $dir." else "Scrolled $dir (reached end of content).",
                  uiChanged = changed,
                  reachedEnd = !changed
                )
              )
            }
          } else {
            onDone(ActionOutcome(false, err ?: "Scroll failed", uiChanged = false))
          }
        }

        when (dir) {
          "down" -> swipe(cx, safeBottom, cx, safeTop, 420L, onGestureDone)
          "up" -> swipe(cx, safeTop, cx, safeBottom, 420L, onGestureDone)
          "right" -> swipe(left + width * 0.76f, midY, left + width * 0.24f, midY, 340L, onGestureDone)
          "left" -> swipe(left + width * 0.24f, midY, left + width * 0.76f, midY, 340L, onGestureDone)
        }
      } catch (err: Throwable) {
        onDone(ActionOutcome(false, err.message ?: "Failed to scroll screen."))
      }
    }
  }
}

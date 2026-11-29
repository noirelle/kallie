package com.kallie.app

import android.graphics.Rect
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong

/**
 * Multi-window, IME-aware, stratified UI tree inspector with snapshot-pinned node references.
 *
 * Key guarantees:
 * - Uses full physical screen bounds clipped above active IME (getSoftKeyboardTopY)
 * - Multi-window extraction (primary app + higher-layer popups/sheets + active system dialogs)
 * - Stratified priority budgeting (visitCap=2500, depth<=28) so feeds never starve bottom Send/composers
 * - Aggregates descendant text onto clickable icon/row wrappers and preserves scrollable containers
 * - Monotonic snapshotId cache eliminates 55-vs-90 index drift between get_screen_ui and tap_element
 * - Privacy guard masks isPassword nodes ("***") everywhere
 * - Dual serializer: backwards-compatible JSON + ~60% smaller compact line format (useCompactSnapshot flag)
 */
class KallieUiTreeInspector(
  private val service: KallieAccessibilityService
) {
  companion object {
    const val DEFAULT_MAX_NODES = 65
    private const val MIN_MAX_NODES = 15
    private const val MAX_MAX_NODES = 110
    private const val VISIT_CAP = 2500
    private const val MAX_TREE_DEPTH = 28
    private const val SNAPSHOT_TTL_MS = 5_000L

    private val INTERRUPT_DIALOG_PACKAGES = setOf(
      "com.android.permissioncontroller",
      "com.google.android.permissioncontroller",
      "com.google.android.packageinstaller",
      "com.android.packageinstaller",
      "android"
    )

    private val ACTION_HINT_REGEX = Regex(
      "\\b(send|post|reply|submit|search|go|done|next|confirm|allow|deny|cancel|ok|continue|ipadala)\\b",
      RegexOption.IGNORE_CASE
    )

    fun recycleWindowIfLegacy(win: AccessibilityWindowInfo?) {
      if (win == null || Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
      try {
        @Suppress("DEPRECATION")
        win.recycle()
      } catch (_: Throwable) {}
    }

    fun recycleNodeIfLegacy(node: AccessibilityNodeInfo?) {
      if (node == null || Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
      try {
        @Suppress("DEPRECATION")
        node.recycle()
      } catch (_: Throwable) {}
    }

    fun recycleNodesIfLegacy(nodes: Collection<AccessibilityNodeInfo>) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
      for (n in nodes) {
        try {
          @Suppress("DEPRECATION")
          n.recycle()
        } catch (_: Throwable) {}
      }
    }

    fun isEditableNode(node: AccessibilityNodeInfo): Boolean {
      if (node.isEditable) return true
      val cls = node.className?.toString() ?: ""
      if (cls.endsWith("EditText", ignoreCase = true) || cls.endsWith("AutoCompleteTextView", ignoreCase = true)) {
        return true
      }
      return node.actionList?.any { it.id == AccessibilityNodeInfo.ACTION_SET_TEXT } == true
    }

    fun supportsClickAction(node: AccessibilityNodeInfo): Boolean {
      if (node.isClickable) return true
      return node.actionList?.any { it.id == AccessibilityNodeInfo.ACTION_CLICK } == true
    }

    fun supportsLongClickAction(node: AccessibilityNodeInfo): Boolean {
      if (node.isLongClickable) return true
      return node.actionList?.any { it.id == AccessibilityNodeInfo.ACTION_LONG_CLICK } == true
    }

    fun matchesQuery(item: CapturedNode, qLower: String): Boolean {
      if (qLower.isEmpty()) return false
      return item.text.lowercase().contains(qLower) ||
        item.hint.lowercase().contains(qLower) ||
        item.desc.lowercase().contains(qLower) ||
        item.viewId.lowercase().contains(qLower)
    }

    fun scoreQueryMatch(item: CapturedNode, qLower: String, allowEditable: Boolean): Int {
      if (qLower.isEmpty()) return 0
      val t = item.text.lowercase()
      val d = item.desc.lowercase()
      val h = item.hint.lowercase()
      val id = item.viewId.lowercase()

      var score = when {
        t == qLower || d == qLower || id == qLower -> 100
        h == qLower -> 88
        t.startsWith(qLower) || d.startsWith(qLower) -> 76
        t.contains(qLower) || d.contains(qLower) -> 60
        h.contains(qLower) || id.contains(qLower) -> 48
        else -> return 0
      }

      if (!item.enabled) score -= 25
      if (item.clickable) score += 16
      // Deprioritize editable search inputs when tapping a result (e.g. searching "John" then tapping "John")
      if (item.editable && !allowEditable) {
        score -= 45
      }
      return score.coerceAtLeast(1)
    }
  }

  data class CapturedNode(
    val index: Int,
    val text: String,
    val hint: String,
    val desc: String,
    val stateDesc: String,
    val viewId: String,
    val className: String,
    val clickable: Boolean,
    val longClickable: Boolean,
    val editable: Boolean,
    val scrollable: Boolean,
    val checkable: Boolean,
    val checked: Boolean,
    val enabled: Boolean,
    val focused: Boolean,
    val selected: Boolean,
    val password: Boolean,
    val rect: Rect,
    val node: AccessibilityNodeInfo
  ) {
    fun primaryLabel(): String {
      return text.ifBlank { desc.ifBlank { hint.ifBlank { viewId } } }
    }

    fun combinedLabel(): String {
      return listOf(text, hint, desc, viewId)
        .filter { it.isNotBlank() }
        .distinct()
        .joinToString(" ")
    }
  }

  data class ScreenSnapshot(
    val snapshotId: Long,
    val createdAtMs: Long,
    val pkg: String,
    val screenW: Int,
    val screenH: Int,
    val imeOpen: Boolean,
    val imeTopY: Int,
    val interruptDialog: Boolean,
    val screenHash: String,
    val nodes: List<CapturedNode>,
    val allVisited: List<AccessibilityNodeInfo>
  )

  private val snapshotSeq = AtomicLong(0L)
  private val snapshotLock = Any()
  private var latestSnapshot: ScreenSnapshot? = null

  fun clearCache() {
    val old: ScreenSnapshot?
    synchronized(snapshotLock) {
      old = latestSnapshot
      latestSnapshot = null
    }
    if (old != null) {
      recycleNodesIfLegacy(old.allVisited)
    }
  }

  fun getSoftKeyboardTopY(screenH: Int): Int {
    val windowList = try { service.windows } catch (_: Throwable) { null } ?: return screenH
    val rect = Rect()
    var minTop = screenH
    try {
      for (win in windowList) {
        if (win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
          win.getBoundsInScreen(rect)
          if (rect.height() > 80 && rect.top in 1 until minTop) {
            minTop = rect.top
          }
        }
      }
    } finally {
      for (win in windowList) {
        recycleWindowIfLegacy(win)
      }
    }
    return minTop
  }

  /**
   * Returns interactive target window roots ordered by priority:
   * top-most popups/sheets/dialogs first, then the primary active application window.
   */
  fun findTargetRoots(): Pair<List<AccessibilityNodeInfo>, Boolean> {
    val windowList = try { service.windows } catch (_: Throwable) { null }
    val roots = ArrayList<AccessibilityNodeInfo>(3)
    var interruptDialog = false

    if (!windowList.isNullOrEmpty()) {
      data class WinEntry(
        val root: AccessibilityNodeInfo,
        val pkg: String,
        val isFocused: Boolean,
        val isActive: Boolean,
        val layer: Int,
        val isSystemDialog: Boolean,
        val bounds: Rect
      )

      val candidates = ArrayList<WinEntry>(windowList.size)
      val screenBounds = service.getRealScreenBounds()
      try {
        for (win in windowList) {
          if (win.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY ||
            win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD
          ) {
            continue
          }
          val root = try { win.root } catch (_: Throwable) { null } ?: continue
          val rootPkg = root.packageName?.toString() ?: ""
          val bounds = Rect()
          win.getBoundsInScreen(bounds)

          val hasContent = root.childCount > 0 ||
            !root.text.isNullOrBlank() ||
            !root.contentDescription.isNullOrBlank()
          val visibleBounds = Rect(bounds)
          val intersectsScreen = visibleBounds.intersect(0, 0, screenBounds.width(), screenBounds.height()) &&
            visibleBounds.width() > 20 && visibleBounds.height() > 20

          if (!hasContent || !intersectsScreen) {
            recycleNodeIfLegacy(root)
            continue
          }

          val isSysUi = service.isSystemUiPackage(rootPkg)
          val isAppWin = win.type == AccessibilityWindowInfo.TYPE_APPLICATION
          val isSystemDialog = win.type == AccessibilityWindowInfo.TYPE_SYSTEM &&
            (win.isFocused || win.isActive) &&
            !isSysUi &&
            bounds.height() >= (screenBounds.height() * 0.12f).toInt()

          if (isAppWin || isSystemDialog) {
            candidates.add(
              WinEntry(
                root = root,
                pkg = rootPkg,
                isFocused = win.isFocused,
                isActive = win.isActive,
                layer = win.layer,
                isSystemDialog = isSystemDialog,
                bounds = bounds
              )
            )
          } else {
            recycleNodeIfLegacy(root)
          }
        }
      } finally {
        for (win in windowList) {
          recycleWindowIfLegacy(win)
        }
      }

      if (candidates.isNotEmpty()) {
        val topFocused = candidates.firstOrNull { it.isFocused }
        val kallieFocused = topFocused != null && topFocused.pkg == service.packageName

        val filtered = if (kallieFocused) {
          candidates.filter { it.pkg == service.packageName || it.isSystemDialog }
        } else {
          val nonKallie = candidates.filter { it.pkg.isNotBlank() && it.pkg != service.packageName }
          if (nonKallie.isNotEmpty()) nonKallie else candidates
        }

        // Primary window = focused/active/highest-layer app or system dialog
        val sorted = filtered.sortedWith(
          compareByDescending<WinEntry> { it.isSystemDialog && it.isFocused }
            .thenByDescending { it.isFocused }
            .thenByDescending { it.isActive }
            .thenByDescending { it.layer }
        )

        val primary = sorted.first()
        val chosenSet = LinkedHashSet<WinEntry>()

        // Include higher-layer non-focusable popups/autocomplete/sheets of the same package first
        for (entry in sorted) {
          if (entry !== primary && entry.layer > primary.layer &&
            (entry.pkg == primary.pkg || entry.isSystemDialog)
          ) {
            chosenSet.add(entry)
          }
        }
        chosenSet.add(primary)

        for (entry in chosenSet) {
          roots.add(entry.root)
          if (entry.isSystemDialog || entry.pkg in INTERRUPT_DIALOG_PACKAGES) {
            interruptDialog = true
          }
        }
        for (entry in candidates) {
          if (entry !in chosenSet) {
            recycleNodeIfLegacy(entry.root)
          }
        }
        return Pair(roots, interruptDialog)
      }
    }

    val fallback = try { service.rootInActiveWindow } catch (_: Throwable) { null }
    if (fallback != null) {
      roots.add(fallback)
      val pkg = fallback.packageName?.toString() ?: ""
      if (pkg in INTERRUPT_DIALOG_PACKAGES) {
        interruptDialog = true
      }
    }
    return Pair(roots, interruptDialog)
  }

  private fun aggregateDescendantLabel(
    node: AccessibilityNodeInfo,
    maxDepth: Int,
    allVisited: MutableList<AccessibilityNodeInfo>
  ): String {
    if (maxDepth <= 0) return ""
    val parts = ArrayList<String>(4)
    val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
    val childCount = node.childCount.coerceAtMost(12)
    for (i in 0 until childCount) {
      val c = node.getChild(i) ?: continue
      allVisited.add(c)
      queue.add(Pair(c, 1))
    }
    var visited = 0
    while (queue.isNotEmpty() && visited < 18 && parts.size < 3) {
      val (cur, depth) = queue.removeFirst()
      visited++
      val raw = cur.text?.toString()?.trim() ?: ""
      val txt = if (cur.isPassword && raw.isNotEmpty()) "***" else raw
      val desc = cur.contentDescription?.toString()?.trim() ?: ""
      val label = txt.ifBlank { desc }
      if (label.isNotEmpty() && !parts.contains(label)) {
        parts.add(label.take(48))
      }
      if (depth < maxDepth && !supportsClickAction(cur)) {
        val cc = cur.childCount.coerceAtMost(8)
        for (i in 0 until cc) {
          val next = cur.getChild(i) ?: continue
          allVisited.add(next)
          queue.add(Pair(next, depth + 1))
        }
      }
    }
    return parts.joinToString(" · ").take(110)
  }

  private fun hasAnyLabeledChild(
    node: AccessibilityNodeInfo,
    allVisited: MutableList<AccessibilityNodeInfo>
  ): Boolean {
    val cc = node.childCount.coerceAtMost(8)
    for (i in 0 until cc) {
      val c = node.getChild(i) ?: continue
      allVisited.add(c)
      if (!c.text.isNullOrBlank() || !c.contentDescription.isNullOrBlank()) {
        return true
      }
    }
    return false
  }

  /**
   * Captures a fresh multi-window UI snapshot, caches it with a new monotonic snapshotId,
   * and recycles the previous cached snapshot's nodes on legacy Android (< API 33).
   */
  fun captureSnapshot(maxNodes: Int = DEFAULT_MAX_NODES, cacheResult: Boolean = true): ScreenSnapshot? {
    val clampedMax = maxNodes.coerceIn(MIN_MAX_NODES, MAX_MAX_NODES)
    val screenBounds = service.getRealScreenBounds()
    val screenW = screenBounds.width()
    val screenH = screenBounds.height()
    val imeTopY = getSoftKeyboardTopY(screenH)
    val imeOpen = imeTopY < screenH - 80
    val visibleBottomY = if (imeOpen) imeTopY else screenH

    val (roots, initialInterrupt) = findTargetRoots()
    if (roots.isEmpty()) return null

    var interruptDialog = initialInterrupt
    val allVisited = ArrayList<AccessibilityNodeInfo>(256)
    val editables = ArrayList<CapturedNode>(8)
    val bottomActions = ArrayList<CapturedNode>(10)
    val scrollables = ArrayList<CapturedNode>(4)
    val general = ArrayList<CapturedNode>(clampedMax + 16)

    val seenNodes = HashSet<Int>(256)
    val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
    for (r in roots) {
      allVisited.add(r)
      queue.add(Pair(r, 0))
    }

    var visitedCount = 0
    val bottomBandY = (visibleBottomY * 0.78f).toInt()
    val primaryPkg = roots.last().packageName?.toString()?.takeIf { it.isNotBlank() }
      ?: service.currentForegroundPackage

    while (queue.isNotEmpty() && visitedCount < VISIT_CAP) {
      val (current, depth) = queue.removeFirst()
      visitedCount++

      val childCount = current.childCount
      val visibleToUser = current.isVisibleToUser

      // Always enqueue children up to MAX_TREE_DEPTH even if an outer wrapper reports
      // isVisibleToUser == false (common in WebView, Compose, and RN FlatList containers).
      if (depth < MAX_TREE_DEPTH && childCount > 0) {
        val limit = childCount.coerceAtMost(60)
        for (i in 0 until limit) {
          val child = current.getChild(i) ?: continue
          allVisited.add(child)
          queue.add(Pair(child, depth + 1))
        }
      }

      if (!visibleToUser) continue

      val clsFull = current.className?.toString() ?: ""
      val clsShort = clsFull.substringAfterLast('.')
      if (clsShort.contains("AlertDialog", ignoreCase = true) ||
        clsShort.contains("Dialog", ignoreCase = true) && depth <= 2
      ) {
        interruptDialog = true
      }

      val isPwd = current.isPassword
      val rawText = current.text?.toString()?.trim() ?: ""
      val text = if (isPwd && rawText.isNotEmpty()) "***" else rawText
      val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        current.hintText?.toString()?.trim() ?: ""
      } else {
        ""
      }
      val desc = current.contentDescription?.toString()?.trim() ?: ""
      val stateDesc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        current.stateDescription?.toString()?.trim() ?: ""
      } else {
        ""
      }
      val rawId = current.viewIdResourceName?.trim() ?: ""
      val shortId = if (rawId.contains(":id/")) rawId.substringAfter(":id/") else rawId
      val clickable = supportsClickAction(current)
      val longClickable = supportsLongClickAction(current)
      val editable = isEditableNode(current)
      val scrollable = current.isScrollable
      val checkable = current.isCheckable
      @Suppress("DEPRECATION")
      val checked = current.isChecked
      val enabled = current.isEnabled
      val focused = current.isFocused
      val selected = current.isSelected

      // Clip bounds to physical viewport above active soft keyboard so IME-covered nodes
      // are never mistaken for visible touch targets.
      val rawRect = Rect()
      current.getBoundsInScreen(rawRect)
      val clipped = Rect(rawRect)
      val onScreen = clipped.intersect(0, 0, screenW, visibleBottomY) &&
        clipped.width() > 4 &&
        clipped.height() > 4

      if (!onScreen) continue

      // Preserve clickable icon wrappers (even with children) and aggregate descendant text if needed
      var effectiveText = if (text.isNotEmpty()) text else if (editable && hint.isNotEmpty()) hint else ""
      if (effectiveText.isEmpty() && desc.isEmpty() && clickable && childCount > 0) {
        if (!hasAnyLabeledChild(current, allVisited)) {
          // Icon-only clickable container (e.g. Send/Search/Back ImageView wrapper): keep via shortId/cls
        } else {
          effectiveText = aggregateDescendantLabel(current, maxDepth = 3, allVisited = allVisited)
        }
      }

      val isUnlabeledNonInteractiveWrapper = effectiveText.isEmpty() &&
        desc.isEmpty() &&
        hint.isEmpty() &&
        !clickable &&
        !editable &&
        !checkable &&
        !scrollable &&
        childCount > 0

      val hasSemanticSignal = effectiveText.isNotEmpty() ||
        desc.isNotEmpty() ||
        hint.isNotEmpty() ||
        clickable ||
        editable ||
        checkable ||
        scrollable

      if (!hasSemanticSignal || isUnlabeledNonInteractiveWrapper) continue

      val identityKey = System.identityHashCode(current)
      if (!seenNodes.add(identityKey)) continue

      val captured = CapturedNode(
        index = 0,
        text = effectiveText.take(110),
        hint = hint.take(80),
        desc = desc.take(80),
        stateDesc = stateDesc.take(40),
        viewId = shortId.take(48),
        className = clsShort.take(28),
        clickable = clickable,
        longClickable = longClickable,
        editable = editable,
        scrollable = scrollable,
        checkable = checkable,
        checked = checked,
        enabled = enabled,
        focused = focused,
        selected = selected,
        password = isPwd,
        rect = clipped,
        node = current
      )

      val isBottomComposerAction = !editable && clickable &&
        (clipped.centerY() >= bottomBandY || ACTION_HINT_REGEX.containsMatchIn(captured.combinedLabel()))

      when {
        editable && editables.size < 8 -> editables.add(captured)
        isBottomComposerAction && bottomActions.size < 10 -> bottomActions.add(captured)
        scrollable && !clickable && effectiveText.isEmpty() && desc.isEmpty() -> {
          if (scrollables.size < 3) scrollables.add(captured)
        }
        else -> {
          if (general.size < clampedMax + 20) general.add(captured)
        }
      }
    }

    // Stratified merge: guarantee editables, bottom/composer actions, and scrollables are never starved
    val merged = ArrayList<CapturedNode>(clampedMax)
    val reservedCount = editables.size + bottomActions.size + scrollables.size
    val generalBudget = (clampedMax - reservedCount).coerceAtLeast(clampedMax / 2)

    for (item in general.take(generalBudget)) {
      if (merged.size < clampedMax) merged.add(item)
    }
    for (item in editables) {
      if (merged.size < clampedMax) merged.add(item)
    }
    for (item in bottomActions) {
      if (merged.size < clampedMax) merged.add(item)
    }
    for (item in scrollables) {
      if (merged.size < clampedMax) merged.add(item)
    }
    // Fill any leftover budget with remaining general nodes
    if (merged.size < clampedMax && general.size > generalBudget) {
      for (item in general.subList(generalBudget, general.size)) {
        if (merged.size >= clampedMax) break
        merged.add(item)
      }
    }

    // Stable visual ordering (top-to-bottom, left-to-right) + contiguous index assignment
    merged.sortWith(compareBy<CapturedNode> { it.rect.top / 24 }.thenBy { it.rect.left })
    val indexed = merged.mapIndexed { idx, item -> item.copy(index = idx) }

    val focusedId = roots.last().findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.let { focused ->
      allVisited.add(focused)
      focused.viewIdResourceName ?: focused.text?.toString()?.take(24) ?: ""
    } ?: ""

    val hash = computeScreenHash(primaryPkg, focusedId, imeOpen, indexed)
    val snap = ScreenSnapshot(
      snapshotId = snapshotSeq.incrementAndGet(),
      createdAtMs = System.currentTimeMillis(),
      pkg = primaryPkg,
      screenW = screenW,
      screenH = screenH,
      imeOpen = imeOpen,
      imeTopY = imeTopY,
      interruptDialog = interruptDialog,
      screenHash = hash,
      nodes = indexed,
      allVisited = allVisited
    )

    if (cacheResult) {
      val prev: ScreenSnapshot?
      synchronized(snapshotLock) {
        prev = latestSnapshot
        latestSnapshot = snap
      }
      if (prev != null) {
        recycleNodesIfLegacy(prev.allVisited)
      }
    }

    return snap
  }

  fun getCachedSnapshot(expectedSnapshotId: Long? = null): ScreenSnapshot? {
    synchronized(snapshotLock) {
      val snap = latestSnapshot ?: return null
      val age = System.currentTimeMillis() - snap.createdAtMs
      if (age > SNAPSHOT_TTL_MS) return null
      if (expectedSnapshotId != null && expectedSnapshotId > 0L && snap.snapshotId != expectedSnapshotId) {
        return null
      }
      return snap
    }
  }

  fun computeScreenHash(
    pkg: String,
    focusedId: String,
    imeOpen: Boolean,
    nodes: List<CapturedNode>
  ): String {
    val sb = StringBuilder(192)
    sb.append(pkg).append('|').append(focusedId).append('|').append(imeOpen).append('|').append(nodes.size)
    val indices = listOf(0, 1, 2, nodes.size / 2, nodes.size - 2, nodes.size - 1)
    for (idx in indices) {
      if (idx in nodes.indices) {
        val n = nodes[idx]
        sb.append(';').append(n.primaryLabel().take(28))
          .append('@').append(n.rect.centerX() / 16).append(',').append(n.rect.centerY() / 16)
      }
    }
    return Integer.toHexString(sb.toString().hashCode())
  }

  fun captureLightweightHash(): String {
    val snap = captureSnapshot(maxNodes = 40, cacheResult = false) ?: return ""
    val h = snap.screenHash
    recycleNodesIfLegacy(snap.allVisited)
    return h
  }

  /**
   * Resolves a target node using pinned snapshotId first (with live node.refresh() verification),
   * falling back to a fresh stratified capture and scored query matching.
   */
  fun resolveTargetNode(
    query: String?,
    nodeIndex: Int?,
    snapshotId: Long? = null,
    allowEditable: Boolean = false
  ): Pair<CapturedNode?, ScreenSnapshot?> {
    val qLower = query?.trim()?.lowercase() ?: ""

    // 1. Pinned snapshot lookup (eliminates 55-vs-90 index drift!)
    if (nodeIndex != null && nodeIndex >= 0) {
      val cached = getCachedSnapshot(snapshotId)
      if (cached != null && nodeIndex in cached.nodes.indices) {
        val candidate = cached.nodes[nodeIndex]
        val refreshed = try { candidate.node.refresh() } catch (_: Throwable) { false }
        if (refreshed && candidate.node.isVisibleToUser &&
          (qLower.isEmpty() || matchesQuery(candidate, qLower))
        ) {
          val liveRect = Rect()
          candidate.node.getBoundsInScreen(liveRect)
          val updated = if (liveRect.width() > 4 && liveRect.height() > 4) {
            candidate.copy(rect = liveRect)
          } else {
            candidate
          }
          return Pair(updated, cached)
        }
      }
    }

    // 2. Fresh capture with unified DEFAULT_MAX_NODES
    val fresh = captureSnapshot(DEFAULT_MAX_NODES, cacheResult = true) ?: return Pair(null, null)

    if (nodeIndex != null && nodeIndex in fresh.nodes.indices) {
      val indexed = fresh.nodes[nodeIndex]
      if (qLower.isEmpty() || matchesQuery(indexed, qLower)) {
        return Pair(indexed, fresh)
      }
    }

    if (qLower.isNotEmpty()) {
      val best = fresh.nodes
        .map { Pair(it, scoreQueryMatch(it, qLower, allowEditable)) }
        .filter { it.second > 0 }
        .maxByOrNull { it.second }
        ?.first
      return Pair(best, fresh)
    }

    return Pair(null, fresh)
  }

  fun inspectNodeLabel(nodeIndex: Int, snapshotId: Long? = null): String {
    val cached = getCachedSnapshot(snapshotId)
    if (cached != null && nodeIndex in cached.nodes.indices) {
      return cached.nodes[nodeIndex].combinedLabel()
    }
    val fresh = captureSnapshot(DEFAULT_MAX_NODES, cacheResult = true) ?: return ""
    return if (nodeIndex in fresh.nodes.indices) fresh.nodes[nodeIndex].combinedLabel() else ""
  }

  /**
   * Hit-tests the deepest visible semantic node at physical screen coordinates (x, y).
   * Used for tap_xy safety classification (Tier 2 / Tier 3).
   */
  fun inspectNodeAt(x: Int, y: Int): JSONObject {
    val snap = getCachedSnapshot() ?: captureSnapshot(DEFAULT_MAX_NODES, cacheResult = true)
    if (snap == null) {
      return JSONObject().apply {
        put("ok", false)
        put("pkg", service.currentForegroundPackage)
      }
    }
    val hit = snap.nodes
      .filter { it.rect.contains(x, y) }
      .minByOrNull { it.rect.width().toLong() * it.rect.height().toLong() }

    return JSONObject().apply {
      put("ok", true)
      put("pkg", snap.pkg)
      put("snapshotId", snap.snapshotId)
      if (hit != null) {
        put("found", true)
        put("i", hit.index)
        put("label", hit.combinedLabel())
        put("t", hit.text)
        put("d", hit.desc)
        put("id", hit.viewId)
        put("click", hit.clickable)
        put("edit", hit.editable)
      } else {
        put("found", false)
        put("label", "")
      }
    }
  }

  /**
   * Inspects the active soft keyboard (TYPE_INPUT_METHOD) window for an action key
   * (Search / Send / Go / Done / Enter) as a final submit fallback.
   */
  fun findImeActionKeyBounds(mode: String): Rect? {
    val windowList = try { service.windows } catch (_: Throwable) { null } ?: return null
    val imeRoots = ArrayList<AccessibilityNodeInfo>(1)
    try {
      for (win in windowList) {
        if (win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
          win.root?.let { imeRoots.add(it) }
        }
      }
    } finally {
      for (win in windowList) {
        recycleWindowIfLegacy(win)
      }
    }
    if (imeRoots.isEmpty()) return null

    val visited = ArrayList<AccessibilityNodeInfo>(64)
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    imeRoots.forEach {
      visited.add(it)
      queue.add(it)
    }
    val targets = if (mode == "send") {
      setOf("send", "ipadala", "done", "enter", "return")
    } else {
      setOf("search", "go", "done", "enter", "next", "submit")
    }

    var bestBottomRight: Rect? = null
    try {
      var steps = 0
      while (queue.isNotEmpty() && steps < 180) {
        val cur = queue.removeFirst()
        steps++
        val cc = cur.childCount.coerceAtMost(32)
        for (i in 0 until cc) {
          val c = cur.getChild(i) ?: continue
          visited.add(c)
          queue.add(c)
        }
        if (!cur.isVisibleToUser) continue
        val label = listOfNotNull(
          cur.contentDescription?.toString(),
          cur.text?.toString()
        ).joinToString(" ").trim().lowercase()
        if (label.isNotEmpty() && targets.any { label == it || label.startsWith("$it ") }) {
          val r = Rect()
          cur.getBoundsInScreen(r)
          if (r.width() > 20 && r.height() > 20) {
            if (bestBottomRight == null || (r.centerY() + r.centerX()) > (bestBottomRight.centerY() + bestBottomRight.centerX())) {
              bestBottomRight = r
            }
          }
        }
      }
      return bestBottomRight
    } finally {
      recycleNodesIfLegacy(visited)
    }
  }

  fun serializeCompact(snap: ScreenSnapshot): String {
    val sb = StringBuilder(snap.nodes.size * 52 + 96)
    sb.append("pkg=").append(snap.pkg)
      .append(" snap=").append(snap.snapshotId)
      .append(" scr=").append(snap.screenW).append('x').append(snap.screenH)
      .append(" ime=").append(if (snap.imeOpen) snap.imeTopY else 0)
    if (snap.interruptDialog) sb.append(" dialog=1")
    sb.append('\n')

    for (item in snap.nodes) {
      val role = when {
        item.editable -> "edit"
        item.checkable -> if (item.checked) "chk:on" else "chk:off"
        item.scrollable && !item.clickable && item.text.isEmpty() && item.desc.isEmpty() -> "scroll"
        item.clickable -> "btn"
        else -> "txt"
      }
      sb.append('[').append(item.index).append("] ").append(role)
      val label = item.text.ifBlank { item.desc }.replace('\n', ' ').trim()
      if (label.isNotEmpty()) {
        sb.append(" \"").append(label.take(72)).append('"')
      }
      if (item.desc.isNotEmpty() && item.text.isNotEmpty() && !item.desc.equals(item.text, ignoreCase = true)) {
        sb.append(" (").append(item.desc.replace('\n', ' ').take(40)).append(')')
      }
      if (item.viewId.isNotEmpty()) {
        sb.append(" #").append(item.viewId.take(32))
      }
      if (item.scrollable) sb.append(" scroll")
      if (item.focused) sb.append(" focus")
      if (!item.enabled) sb.append(" off")
      sb.append(" (").append(item.rect.centerX()).append(',').append(item.rect.centerY()).append(")\n")
    }
    return sb.toString().trimEnd()
  }

  fun serializeJson(snap: ScreenSnapshot, compact: Boolean = false): String {
    val obj = JSONObject().apply {
      put("ok", true)
      put("pkg", snap.pkg)
      put("snapshotId", snap.snapshotId)
      put("screenHash", snap.screenHash)
      put("w", snap.screenW)
      put("h", snap.screenH)
      put("imeOpen", snap.imeOpen)
      if (snap.imeOpen) put("imeTopY", snap.imeTopY)
      if (snap.interruptDialog) put("interruptDialog", true)
      put("n", snap.nodes.size)
    }

    if (compact) {
      obj.put("compact", true)
      obj.put("screen", serializeCompact(snap))
      return obj.toString()
    }

    val nodesArr = JSONArray()
    for (item in snap.nodes) {
      val nObj = JSONObject().apply {
        put("i", item.index)
        if (item.text.isNotEmpty()) put("t", item.text)
        if (item.hint.isNotEmpty() && item.hint != item.text) put("hint", item.hint)
        if (item.desc.isNotEmpty()) put("d", item.desc)
        if (item.stateDesc.isNotEmpty()) put("sd", item.stateDesc)
        if (item.viewId.isNotEmpty()) put("id", item.viewId)
        if (item.editable || item.checkable || item.scrollable) put("cls", item.className)
        if (item.clickable) put("click", true)
        if (item.longClickable) put("longClick", true)
        if (item.editable) put("edit", true)
        if (item.scrollable) put("scroll", true)
        if (item.checkable) put("chk", item.checked)
        if (item.focused) put("focus", true)
        if (item.selected) put("sel", true)
        if (!item.enabled) put("off", true)
        put("x", item.rect.centerX())
        put("y", item.rect.centerY())
        put("b", JSONArray().apply {
          put(item.rect.left)
          put(item.rect.top)
          put(item.rect.right)
          put(item.rect.bottom)
        })
      }
      nodesArr.put(nObj)
    }
    obj.put("nodes", nodesArr)
    return obj.toString()
  }

  fun dumpScreenUiJson(maxNodes: Int = DEFAULT_MAX_NODES, compact: Boolean = false): String {
    val screenBounds = service.getRealScreenBounds()
    val snap = captureSnapshot(maxNodes, cacheResult = true)
    if (snap == null) {
      return JSONObject().apply {
        put("ok", false)
        put("error", "No active screen window available. Make sure the phone is unlocked.")
        put("w", screenBounds.width())
        put("h", screenBounds.height())
      }.toString()
    }
    return serializeJson(snap, compact)
  }
}

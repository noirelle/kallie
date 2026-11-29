package com.kallie.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import java.util.concurrent.ExecutorService
import kotlin.math.abs
import kotlin.math.min

/**
 * Dynamic, zero-hardcode Android launcher app index and fuzzy scorer.
 * Extracted from KalliePhoneControlModule for clean separation and JVM unit testability.
 */
class KallieAppIndex(
  private val context: Context,
  private val executor: ExecutorService
) {
  data class AppEntry(
    val label: String,
    val packageName: String,
    val lowerLabel: String,
    val normalizedLabel: String,
    val tokens: List<String>,
    val acronym: String,
    val pkgSegments: List<String>
  )

  companion object {
    private val CAMEL_SPLIT_REGEX = Regex("(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
    private val NON_ALNUM_REGEX = Regex("[^a-z0-9]+")
    private val IGNORE_PKG_SEGMENTS = setOf(
      "com", "org", "net", "io", "app", "android", "mobile", "google", "oplus", "coloros"
    )

    fun tokenizeLabel(raw: String): List<String> {
      val splitCamel = CAMEL_SPLIT_REGEX.replace(raw, " ")
      return NON_ALNUM_REGEX.split(splitCamel.lowercase()).filter { it.isNotEmpty() }
    }

    fun normalizeAlnum(raw: String): String {
      return NON_ALNUM_REGEX.replace(raw.lowercase(), "")
    }

    fun levenshtein(a: String, b: String, maxDist: Int): Int {
      if (a == b) return 0
      if (abs(a.length - b.length) > maxDist) return maxDist + 1
      val m = a.length
      val n = b.length
      var prev = IntArray(n + 1) { it }
      var curr = IntArray(n + 1)
      for (i in 1..m) {
        curr[0] = i
        var rowMin = i
        val ca = a[i - 1]
        for (j in 1..n) {
          val cost = if (ca == b[j - 1]) 0 else 1
          val v = min(min(curr[j - 1] + 1, prev[j] + 1), prev[j - 1] + cost)
          curr[j] = v
          if (v < rowMin) rowMin = v
        }
        if (rowMin > maxDist) return maxDist + 1
        val tmp = prev
        prev = curr
        curr = tmp
      }
      return prev[n]
    }

    fun buildEntry(label: String, packageName: String): AppEntry {
      val cleanLabel = label.trim().ifBlank { packageName }
      val tokens = tokenizeLabel(cleanLabel)
      val acronym = tokens.mapNotNull { it.firstOrNull() }.joinToString("")
      val pkgSegments = packageName.lowercase()
        .split('.', '_')
        .filter { it.length >= 2 && it !in IGNORE_PKG_SEGMENTS }
      return AppEntry(
        label = cleanLabel,
        packageName = packageName,
        lowerLabel = cleanLabel.lowercase(),
        normalizedLabel = normalizeAlnum(cleanLabel),
        tokens = tokens,
        acronym = acronym,
        pkgSegments = pkgSegments
      )
    }

    /**
     * Scores any installed Android app against natural spoken queries using:
     * exact label, normalized label, auto-generated camelCase/word acronyms (e.g. YT, WA, MLBB),
     * token coverage, substring, Levenshtein typo tolerance (for voice STT), and package segments.
     */
    fun scoreAppMatch(entry: AppEntry, rawQuery: String): Int {
      val cleaned = rawQuery.trim().lowercase()
        .removePrefix("open ")
        .removePrefix("launch ")
        .removePrefix("start ")
        .removeSuffix(" app")
        .trim()
        .ifBlank { rawQuery.trim().lowercase() }

      val qNorm = normalizeAlnum(cleaned)
      if (qNorm.isEmpty()) return 0
      val qTokens = tokenizeLabel(cleaned)

      // Tier 1: Exact label or normalized match
      if (entry.lowerLabel == cleaned || entry.normalizedLabel == qNorm) {
        return 1000
      }

      // Tier 2: Label prefix match (prefer shorter exact-head apps like "YouTube" over "YouTube Music")
      if (entry.lowerLabel.startsWith(cleaned) || entry.normalizedLabel.startsWith(qNorm)) {
        val lengthPenalty = (entry.normalizedLabel.length - qNorm.length).coerceIn(0, 60)
        return 880 - lengthPenalty
      }

      // Tier 3: Auto-generated acronym match from real app name (e.g. "yt" -> YouTube, "wa" -> WhatsApp)
      if (entry.acronym.isNotEmpty() && qNorm.length in 2..6) {
        if (entry.acronym == qNorm) {
          return 820
        }
        if (entry.acronym.startsWith(qNorm) && entry.tokens.size >= qNorm.length) {
          return 780 - (entry.acronym.length - qNorm.length) * 10
        }
      }

      // Tier 4: All query tokens match app word tokens (exact or prefix)
      if (qTokens.isNotEmpty() && entry.tokens.isNotEmpty()) {
        val allMatched = qTokens.all { qt ->
          entry.tokens.any { et -> et == qt || (qt.length >= 2 && et.startsWith(qt)) }
        }
        if (allMatched) {
          val extraTokensPenalty = (entry.tokens.size - qTokens.size).coerceAtLeast(0) * 12
          return 740 - extraTokensPenalty.coerceAtMost(60)
        }
      }

      // Tier 5: Substring inside label (require >= 3 chars to avoid stray 1-2 letter collisions)
      if (qNorm.length >= 3 && entry.normalizedLabel.contains(qNorm)) {
        val lengthPenalty = (entry.normalizedLabel.length - qNorm.length).coerceIn(0, 60)
        return 640 - lengthPenalty
      }

      // Tier 6: Typo-tolerant fuzzy match (handles voice STT misspellings like "mesenger", "shopi")
      if (qNorm.length >= 4) {
        val maxDist = if (qNorm.length >= 6) 2 else 1
        val fullDist = levenshtein(qNorm, entry.normalizedLabel, maxDist)
        if (fullDist <= maxDist) {
          return 590 - fullDist * 35
        }
        for (token in entry.tokens) {
          if (token.length >= 4) {
            val tokDist = levenshtein(qNorm, token, maxDist)
            if (tokDist <= maxDist) {
              return 555 - tokDist * 35
            }
          }
        }
      }

      // Tier 7: Package-name segment exact match (e.g. "spotify" in com.spotify.music)
      if (qNorm.length >= 3 && entry.pkgSegments.any { it == qNorm }) {
        return 480
      }

      return 0
    }

    fun rankApps(candidates: List<AppEntry>, query: String): List<Pair<AppEntry, Int>> {
      return candidates
        .mapNotNull { entry ->
          val score = scoreAppMatch(entry, query)
          if (score > 0) Pair(entry, score) else null
        }
        .sortedByDescending { it.second }
    }
  }

  private var packageChangeReceiver: BroadcastReceiver? = null
  @Volatile private var cachedLauncherApps: List<AppEntry> = emptyList()
  @Volatile private var cachedLauncherAppsAtMs: Long = 0L

  fun start() {
    registerPackageChangeReceiver()
    // Pre-warm dynamic app index asynchronously so the very first voice open_app is instant
    executor.execute {
      try {
        getLauncherAppsCached(forceRefresh = true)
      } catch (_: Throwable) {}
    }
  }

  fun stop() {
    packageChangeReceiver?.let { receiver ->
      try { context.unregisterReceiver(receiver) } catch (_: Throwable) {}
    }
    packageChangeReceiver = null
  }

  private fun registerPackageChangeReceiver() {
    if (packageChangeReceiver != null) return
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        cachedLauncherAppsAtMs = 0L
        executor.execute {
          try {
            getLauncherAppsCached(forceRefresh = true)
          } catch (_: Throwable) {}
        }
      }
    }
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_PACKAGE_ADDED)
      addAction(Intent.ACTION_PACKAGE_REMOVED)
      addAction(Intent.ACTION_PACKAGE_REPLACED)
      addDataScheme("package")
    }
    try {
      ContextCompat.registerReceiver(
        context,
        receiver,
        filter,
        ContextCompat.RECEIVER_EXPORTED
      )
      packageChangeReceiver = receiver
    } catch (_: Throwable) {
      packageChangeReceiver = null
    }
  }

  fun getLauncherAppsCached(forceRefresh: Boolean = false): List<AppEntry> {
    val now = System.currentTimeMillis()
    val existing = cachedLauncherApps
    if (!forceRefresh && existing.isNotEmpty() && now - cachedLauncherAppsAtMs < 300_000L) {
      return existing
    }
    val pm = context.packageManager
    val mainIntent = Intent(Intent.ACTION_MAIN, null).apply {
      addCategory(Intent.CATEGORY_LAUNCHER)
    }
    val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      pm.queryIntentActivities(mainIntent, PackageManager.ResolveInfoFlags.of(0L))
    } else {
      @Suppress("DEPRECATION")
      pm.queryIntentActivities(mainIntent, 0)
    }

    val seen = HashSet<String>()
    val apps = ArrayList<AppEntry>(resolved.size)
    for (info in resolved) {
      val pkg = info.activityInfo?.packageName ?: continue
      if (!seen.add(pkg)) continue
      val label = info.loadLabel(pm)?.toString()?.trim().orEmpty().ifBlank { pkg }
      apps.add(buildEntry(label, pkg))
    }
    apps.sortBy { it.lowerLabel }
    cachedLauncherApps = apps
    cachedLauncherAppsAtMs = now
    return apps
  }
}

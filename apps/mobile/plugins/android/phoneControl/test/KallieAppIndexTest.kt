package com.kallie.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class KallieAppIndexTest {

  private val sampleApps = listOf(
    KallieAppIndex.buildEntry("YouTube", "com.google.android.youtube"),
    KallieAppIndex.buildEntry("YouTube Music", "com.google.android.apps.youtube.music"),
    KallieAppIndex.buildEntry("Messenger", "com.facebook.orca"),
    KallieAppIndex.buildEntry("WhatsApp", "com.whatsapp"),
    KallieAppIndex.buildEntry("Spotify", "com.spotify.music"),
    KallieAppIndex.buildEntry("Mobile Legends: Bang Bang", "com.mobile.legends"),
    KallieAppIndex.buildEntry("GCash", "com.globe.gcash.android"),
    KallieAppIndex.buildEntry("Chrome", "com.android.chrome")
  )

  @Test
  fun exactMatchBeatsPrefixMatch() {
    val ranked = KallieAppIndex.rankApps(sampleApps, "YouTube")
    assertTrue(ranked.isNotEmpty())
    assertEquals("com.google.android.youtube", ranked[0].first.packageName)
    assertEquals(1000, ranked[0].second)
    assertEquals("com.google.android.apps.youtube.music", ranked[1].first.packageName)
    assertTrue(ranked[0].second > ranked[1].second)
  }

  @Test
  fun stripsSpokenCommandPrefixesAndSuffixes() {
    val ranked = KallieAppIndex.rankApps(sampleApps, "open Messenger app")
    assertTrue(ranked.isNotEmpty())
    assertEquals("com.facebook.orca", ranked[0].first.packageName)
    assertEquals(1000, ranked[0].second)
  }

  @Test
  fun matchesCamelCaseAndMultiWordAcronyms() {
    val yt = KallieAppIndex.rankApps(sampleApps, "yt")
    assertEquals("com.google.android.youtube", yt[0].first.packageName)

    val wa = KallieAppIndex.rankApps(sampleApps, "wa")
    assertEquals("com.whatsapp", wa[0].first.packageName)

    val mlbb = KallieAppIndex.rankApps(sampleApps, "mlbb")
    assertEquals("com.mobile.legends", mlbb[0].first.packageName)
  }

  @Test
  fun handlesVoiceSttMisspellingsViaLevenshtein() {
    val ranked = KallieAppIndex.rankApps(sampleApps, "mesenger")
    assertTrue(ranked.isNotEmpty())
    assertEquals("com.facebook.orca", ranked[0].first.packageName)
    assertTrue(ranked[0].second >= 500)
  }

  @Test
  fun fallsBackToPackageSegmentMatch() {
    val customApps = listOf(
      KallieAppIndex.buildEntry("Music Player", "com.spotify.music")
    )
    val ranked = KallieAppIndex.rankApps(customApps, "spotify")
    assertEquals(1, ranked.size)
    assertEquals("com.spotify.music", ranked[0].first.packageName)
    assertEquals(480, ranked[0].second)
  }

  @Test
  fun rejectsUnrelatedQueries() {
    val ranked = KallieAppIndex.rankApps(sampleApps, "zzzzzznotanapp")
    assertTrue(ranked.isEmpty())
  }
}

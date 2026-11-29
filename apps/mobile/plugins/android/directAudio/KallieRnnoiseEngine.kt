package com.kallie.app

import android.content.Context
import android.os.SystemClock

/**
 * Lightweight on-device RNNoise (v0.2 int8) neural noise suppressor + neural VAD bridge.
 *
 * Loads `assets/rnnoise_weights.bin` once per process and invokes `libkallie_rnnoise.so`
 * via JNI. Uses a 15-frame warmup grace window before checking the CPU-budget safeguard
 * so a single cold cache / CPU-ramp frame on startup never permanently bypasses RNNoise.
 */
class KallieRnnoiseEngine private constructor(
  private var nativeHandle: Long,
  private val frameBudgetUs: Long
) {
  private var avgProcessUs: Double = 0.0
  private var processedFrames: Int = 0
  private var bypassedForCpu: Boolean = false

  val isActive: Boolean
    get() = nativeHandle != 0L && !bypassedForCpu

  val averageProcessUs: Double
    get() = avgProcessUs

  val isBypassedForCpu: Boolean
    get() = bypassedForCpu

  /**
   * Denoises a PCM16 LE frame from [src] into [dst] (in-place supported).
   * Returns RNNoise neural VAD probability in [0f..1f], or -1f if bypassed/unavailable.
   */
  fun processPcm16(src: ByteArray, dst: ByteArray, byteLength: Int): Float {
    val handle = nativeHandle
    if (handle == 0L || bypassedForCpu) return -1f

    val t0 = SystemClock.elapsedRealtimeNanos()
    val vad = nativeProcessPcm16(handle, src, dst, byteLength)
    val dtUs = (SystemClock.elapsedRealtimeNanos() - t0) / 1000.0
    processedFrames++
    if (processedFrames <= 3) {
      // Seed EMA smoothly after cold cache frames
      avgProcessUs = dtUs
    } else {
      avgProcessUs = avgProcessUs * 0.90 + dtUs * 0.10
    }

    // Only engage CPU bypass after 15 warmup frames (~300ms) so initial SoC ramp never trips it
    if (processedFrames > 15 && avgProcessUs > frameBudgetUs * 0.65) {
      bypassedForCpu = true
      return -1f
    }
    return vad
  }

  fun close() {
    val handle = nativeHandle
    nativeHandle = 0L
    if (handle != 0L) {
      try {
        nativeDestroy(handle)
      } catch (_: Throwable) {
        // Ignore teardown race
      }
    }
  }

  companion object {
    private const val WEIGHTS_ASSET = "rnnoise_weights.bin"
    @Volatile private var libraryLoaded: Boolean = false
    @Volatile private var libraryChecked: Boolean = false
    @Volatile private var cachedWeights: ByteArray? = null

    private fun ensureLibraryLoaded(): Boolean {
      if (libraryChecked) return libraryLoaded
      synchronized(this) {
        if (libraryChecked) return libraryLoaded
        libraryLoaded = try {
          System.loadLibrary("kallie_rnnoise")
          true
        } catch (_: Throwable) {
          false
        }
        libraryChecked = true
        return libraryLoaded
      }
    }

    private fun loadWeightsOnce(context: Context): ByteArray? {
      cachedWeights?.let { return it }
      synchronized(this) {
        cachedWeights?.let { return it }
        return try {
          context.assets.open(WEIGHTS_ASSET).use { stream ->
            stream.readBytes()
          }.also { bytes ->
            if (bytes.size > 64) {
              cachedWeights = bytes
            }
          }
        } catch (_: Throwable) {
          null
        }
      }
    }

    fun create(context: Context, sampleRate: Int, frameDurationMs: Int): KallieRnnoiseEngine? {
      if (!ensureLibraryLoaded()) return null
      val weights = loadWeightsOnce(context) ?: return null
      val handle = try {
        nativeCreate(sampleRate, weights)
      } catch (_: Throwable) {
        0L
      }
      if (handle == 0L) return null
      return KallieRnnoiseEngine(handle, frameDurationMs.toLong() * 1000L)
    }

    @JvmStatic
    private external fun nativeCreate(sampleRate: Int, weightsBlob: ByteArray): Long

    @JvmStatic
    private external fun nativeProcessPcm16(
      handle: Long,
      src: ByteArray,
      dst: ByteArray,
      byteLength: Int
    ): Float

    @JvmStatic
    private external fun nativeDestroy(handle: Long)
  }
}

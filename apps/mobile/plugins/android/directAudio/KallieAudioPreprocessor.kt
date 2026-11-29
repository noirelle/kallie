package com.kallie.app

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Zero-allocation, pure-Kotlin real-time voice audio preprocessor (Latency-Optimized).
 *
 * Two-stage acoustically ordered pipeline:
 * Stage A — [prepareForDenoiser]:
 *   1. 85 Hz 2nd-order Butterworth High-Pass Filter (strips 50/60 Hz AC/fan hum & DC bias BEFORE RNNoise).
 *   2. Calibrated pre-gain (e.g. +6 dB on quiet internal BACK_MIC) + soft limiter so soft arm's-length
 *      speech enters RNNoise in its optimal -24..-16 dBFS range for instant frame-1 neural VAD onset.
 *
 * Stage B — [postProcess] (runs after RNNoise denoising):
 *   3. Neural-VAD speech detector with INSTANT 0ms attack (no destructive -16 dB pre-speech gate when
 *      RNNoise is active -> zero swallowed first syllables, zero 380 ms double-wait hangover!).
 *   4. Speech-gated digital AGC (updates ONLY during verified speech -> never pumps background noise)
 *      with fast 80 ms decay back to neutral so server VAD sees clean silence immediately after you finish.
 *   5. Multi-frame hysteresis speakerphone echo guard (requires 4 consecutive frames = 80 ms of strong
 *      speech clearly above live playback level -> eliminates false self-barge-in AudioTrack flushes).
 */
class KallieAudioPreprocessor(
  private val sampleRate: Int,
  frameSamples: Int
) {
  // 2nd-order Butterworth HPF coefficients (fc = 85 Hz, Q = 1/sqrt(2))
  private val b0: Double
  private val b1: Double
  private val b2: Double
  private val a1: Double
  private val a2: Double
  private var hpfZ1: Double = 0.0
  private var hpfZ2: Double = 0.0

  // Adaptive noise floor & speech state
  private var noiseFloorRms: Double = 260.0
  private var speechActive: Boolean = false
  private var onsetFrames: Int = 0
  private var hangoverFrames: Int = 0
  private var bargeOnsetFrames: Int = 0
  private var bargeHangoverFrames: Int = 0

  // Speech-gated digital AGC state (only adapts during verified speech)
  private var digitalGain: Double = 1.15
  private var appliedGain: Double = 1.0

  // Pre-allocated scratch buffer (zero per-frame heap allocations)
  private var floatBuf = DoubleArray(frameSamples)

  private val frameDurationMs: Double = (frameSamples * 1000.0) / sampleRate.toDouble()
  // Tight 80ms hangover when RNNoise is active so cloud VAD starts counting immediately after final word
  private val neuralHangoverMaxFrames: Int = max(1, (80.0 / frameDurationMs).toInt())
  private val fallbackHangoverMaxFrames: Int = max(1, (160.0 / frameDurationMs).toInt())
  private val bargeHangoverMaxFrames: Int = max(1, (360.0 / frameDurationMs).toInt())

  var lastLevel: Double = 0.0
    private set
  var lastRawRms: Double = 0.0
    private set
  var lastOutRms: Double = 0.0
    private set
  var lastSpeechActive: Boolean = false
    private set
  var lastNoiseFloorRms: Double = 260.0
    private set
  var lastDigitalGain: Double = 1.15
    private set
  var justTriggeredBargeIn: Boolean = false
    private set

  init {
    val fc = 85.0
    val w0 = 2.0 * PI * fc / sampleRate.toDouble()
    val cosW0 = cos(w0)
    val sinW0 = sin(w0)
    val alpha = sinW0 / sqrt(2.0) // Q = 0.7071 (Butterworth)
    val a0 = 1.0 + alpha
    b0 = ((1.0 + cosW0) * 0.5) / a0
    b1 = (-(1.0 + cosW0)) / a0
    b2 = ((1.0 + cosW0) * 0.5) / a0
    a1 = (-2.0 * cosW0) / a0
    a2 = (1.0 - alpha) / a0
  }

  fun reset() {
    hpfZ1 = 0.0
    hpfZ2 = 0.0
    noiseFloorRms = 260.0
    speechActive = false
    onsetFrames = 0
    hangoverFrames = 0
    bargeOnsetFrames = 0
    bargeHangoverFrames = 0
    digitalGain = 1.15
    appliedGain = 1.0
    lastLevel = 0.0
    lastRawRms = 0.0
    lastOutRms = 0.0
    lastSpeechActive = false
    lastNoiseFloorRms = 260.0
    lastDigitalGain = 1.15
    justTriggeredBargeIn = false
  }

  /**
   * Stage A (Pre-RNNoise): Applies 85 Hz Butterworth HPF + calibrated pre-gain + soft peak limiter.
   * Ensures low-frequency fan/AC hum is removed and quiet BACK_MIC speech is brought into RNNoise's
   * optimal sensitivity range before neural denoising & VAD run.
   */
  fun prepareForDenoiser(
    src: ByteArray,
    dst: ByteArray,
    length: Int,
    preGain: Double = 1.0
  ) {
    val samples = length / 2
    if (samples <= 0) {
      lastRawRms = 0.0
      return
    }
    var sumSqRaw = 0.0
    var i = 0
    var sIdx = 0
    while (sIdx < samples) {
      val raw = ((src[i + 1].toInt() shl 8) or (src[i].toInt() and 0xFF)).toShort().toDouble()
      val y = b0 * raw + hpfZ1
      hpfZ1 = b1 * raw - a1 * y + hpfZ2
      hpfZ2 = b2 * raw - a2 * y
      sumSqRaw += y * y
      val boosted = softLimitPcm16(y * preGain)
      val sampleInt = boosted.toInt().coerceIn(-32768, 32767)
      dst[i] = (sampleInt and 0xFF).toByte()
      dst[i + 1] = ((sampleInt shr 8) and 0xFF).toByte()
      i += 2
      sIdx++
    }
    lastRawRms = sqrt(sumSqRaw / samples.toDouble())
  }

  /**
   * Stage B (Post-RNNoise): Speech-gated digital AGC + instant speech onset + multi-frame echo guard.
   *
   * When [neuralVadProb] >= 0f (RNNoise active), RNNoise has already removed stationary noise, so we
   * NEVER crush onset syllables with a -16 dB gate: non-speech stays at clean 0.72x (-2.8 dB) and
   * speech snaps immediately to digitalGain (0 ms attack), eliminating swallowed first syllables and
   * the 380 ms double-wait hangover.
   */
  fun postProcess(
    src: ByteArray,
    dst: ByteArray,
    length: Int,
    guardSpeakerEcho: Boolean,
    playbackRms: Double = 0.0,
    enableNoiseGate: Boolean = true,
    neuralVadProb: Float = -1f
  ) {
    justTriggeredBargeIn = false
    val samples = length / 2
    if (samples <= 0) {
      lastLevel = 0.0
      lastOutRms = 0.0
      lastSpeechActive = false
      return
    }
    if (floatBuf.size < samples) {
      floatBuf = DoubleArray(samples)
    }

    // Decode post-denoiser PCM16 + compute RMS & ZCR
    var sumSq = 0.0
    var zeroCrossings = 0
    var prevSign = 0
    var i = 0
    var sIdx = 0
    while (sIdx < samples) {
      val y = ((src[i + 1].toInt() shl 8) or (src[i].toInt() and 0xFF)).toShort().toDouble()
      floatBuf[sIdx] = y
      sumSq += y * y
      val sign = if (y >= 0.0) 1 else -1
      if (prevSign != 0 && sign != prevSign) {
        zeroCrossings++
      }
      prevSign = sign
      i += 2
      sIdx++
    }

    val rms = sqrt(sumSq / samples.toDouble())
    val zcr = zeroCrossings.toDouble() / samples.toDouble()

    val hasNeuralVad = neuralVadProb >= 0f
    val vocalBandPlausible = zcr in 0.012..0.48
    val floorRef = max(120.0, noiseFloorRms)
    val snr = rms / floorRef

    val strongVoice = if (hasNeuralVad) {
      neuralVadProb >= 0.42f && rms >= 160.0
    } else {
      vocalBandPlausible && rms >= 380.0 && snr >= 2.0
    }
    val continueVoice = if (hasNeuralVad) {
      neuralVadProb >= 0.25f && rms >= 120.0
    } else {
      vocalBandPlausible && rms >= 260.0 && snr >= 1.45
    }
    val hangoverMax = if (hasNeuralVad) neuralHangoverMaxFrames else fallbackHangoverMaxFrames

    var instantSnapGain = false
    if (!guardSpeakerEcho) {
      bargeOnsetFrames = 0
      if (!speechActive) {
        if (strongVoice) {
          onsetFrames++
          // Instant 1-frame onset on neural VAD or clear voice so first syllable is never clipped
          val instantOnset = if (hasNeuralVad) neuralVadProb >= 0.50f else snr >= 2.6
          if (instantOnset || onsetFrames >= 2) {
            speechActive = true
            hangoverFrames = hangoverMax
            onsetFrames = 0
            instantSnapGain = true
          }
        } else {
          onsetFrames = 0
          val alpha = if (rms < noiseFloorRms) 0.16 else 0.03
          noiseFloorRms = (noiseFloorRms * (1.0 - alpha) + rms * alpha).coerceIn(90.0, 2000.0)
        }
      } else {
        if (continueVoice || strongVoice) {
          hangoverFrames = hangoverMax
        } else if (hangoverFrames > 0) {
          hangoverFrames--
        } else {
          speechActive = false
        }
      }
    }

    // Speech-gated digital AGC (adapts ONLY during verified speech -> zero noise pumping in silence)
    if (speechActive && !guardSpeakerEcho && rms >= 240.0) {
      val targetRms = 3400.0 // ~ -19.5 dBFS clear conversational loudness
      val desiredGain = (targetRms / rms).coerceIn(0.60, 2.4)
      val agcAlpha = if (desiredGain < digitalGain) 0.20 else 0.07
      digitalGain += (desiredGain - digitalGain) * agcAlpha
    }

    val targetGain: Double
    val reportLevel: Double
    if (guardSpeakerEcho) {
      // Multi-frame hysteresis (4 consecutive frames = 80ms) prevents single-frame speaker echo
      // spikes from falsely tripping barge-in and chopping AI playback.
      val echoThreshold = max(1500.0, max(noiseFloorRms * 3.0, playbackRms * 0.45))
      val frameBargeCandidate = if (hasNeuralVad) {
        neuralVadProb >= 0.84f && rms >= echoThreshold
      } else {
        rms >= max(1900.0, echoThreshold) && vocalBandPlausible
      }

      if (bargeHangoverFrames > 0) {
        if (frameBargeCandidate || (hasNeuralVad && neuralVadProb >= 0.55f && rms >= 900.0)) {
          bargeHangoverFrames = bargeHangoverMaxFrames
        } else {
          bargeHangoverFrames--
        }
      } else if (frameBargeCandidate) {
        bargeOnsetFrames++
        if (bargeOnsetFrames >= 4) {
          bargeOnsetFrames = 0
          bargeHangoverFrames = bargeHangoverMaxFrames
          justTriggeredBargeIn = true
          instantSnapGain = true
        }
      } else {
        bargeOnsetFrames = 0
      }

      if (bargeHangoverFrames > 0) {
        targetGain = digitalGain.coerceAtMost(1.8)
        reportLevel = min(1.0, (rms * targetGain) / 6500.0)
      } else {
        // Smooth -15 dB speakerphone echo attenuation during AI playback
        targetGain = 0.18
        reportLevel = 0.0
      }
    } else if (speechActive) {
      bargeOnsetFrames = 0
      bargeHangoverFrames = 0
      targetGain = digitalGain
      reportLevel = min(1.0, (rms * targetGain) / 6500.0)
    } else {
      bargeOnsetFrames = 0
      bargeHangoverFrames = 0
      // When RNNoise is active, stationary noise is ALREADY stripped: keep a transparent 0.72x floor
      // so soft leading consonants are never swallowed before VAD locks on.
      targetGain = when {
        !enableNoiseGate -> 1.0
        hasNeuralVad -> 0.72
        else -> 0.32
      }
      reportLevel = min(1.0, (rms * targetGain) / 6500.0)
    }

    // Apply gain (instant snap on speech onset for 0ms attack; smooth linear ramp on decay)
    val startGain = if (instantSnapGain && targetGain > appliedGain) targetGain else appliedGain
    val gainDelta = targetGain - startGain
    val invSamples = 1.0 / samples.toDouble()
    var sumSqOut = 0.0
    i = 0
    sIdx = 0
    while (sIdx < samples) {
      val g = startGain + gainDelta * (sIdx * invSamples)
      val limited = softLimitPcm16(floatBuf[sIdx] * g)
      sumSqOut += limited * limited
      val sampleInt = limited.toInt().coerceIn(-32768, 32767)
      dst[i] = (sampleInt and 0xFF).toByte()
      dst[i + 1] = ((sampleInt shr 8) and 0xFF).toByte()
      i += 2
      sIdx++
    }
    appliedGain = targetGain

    lastLevel = reportLevel
    lastOutRms = sqrt(sumSqOut / samples.toDouble())
    lastSpeechActive = speechActive || (guardSpeakerEcho && bargeHangoverFrames > 0)
    lastNoiseFloorRms = noiseFloorRms
    lastDigitalGain = digitalGain
  }

  /**
   * Combined single-call helper (HPF -> postProcess) for callers/tests running without RNNoise.
   */
  fun processFrame(
    src: ByteArray,
    dst: ByteArray,
    length: Int,
    guardSpeakerEcho: Boolean,
    enableNoiseGate: Boolean = true,
    neuralVadProb: Float = -1f
  ) {
    prepareForDenoiser(src, dst, length, preGain = 1.0)
    postProcess(
      src = dst,
      dst = dst,
      length = length,
      guardSpeakerEcho = guardSpeakerEcho,
      playbackRms = 0.0,
      enableNoiseGate = enableNoiseGate,
      neuralVadProb = neuralVadProb
    )
  }

  private fun softLimitPcm16(value: Double): Double {
    val threshold = 26000.0
    val absVal = abs(value)
    if (absVal <= threshold) return value
    val excess = absVal - threshold
    val headroom = 6767.0
    val compressed = threshold + (headroom * excess) / (headroom + excess)
    return if (value >= 0.0) compressed else -compressed
  }
}

package com.kallie.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin
import kotlin.math.sqrt

class KallieAudioPreprocessorTest {

  private fun generateSinePcm16(
    sampleRate: Int,
    samples: Int,
    freqHz: Double,
    amplitude: Double,
    phaseOffset: Double = 0.0
  ): ByteArray {
    val out = ByteArray(samples * 2)
    for (i in 0 until samples) {
      val v = (sin(2.0 * PI * freqHz * i / sampleRate.toDouble() + phaseOffset) * amplitude)
        .toInt()
        .coerceIn(-32768, 32767)
      out[i * 2] = (v and 0xFF).toByte()
      out[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
    }
    return out
  }

  private fun computeRms(pcm: ByteArray): Double {
    val samples = pcm.size / 2
    var sumSq = 0.0
    for (i in 0 until samples) {
      val s = ((pcm[i * 2 + 1].toInt() shl 8) or (pcm[i * 2].toInt() and 0xFF)).toShort().toDouble()
      sumSq += s * s
    }
    return sqrt(sumSq / samples.toDouble())
  }

  @Test
  fun preDenoiserHpfAttenuates50HzHumAndAppliesCalibratedPreGainToQuietVoice() {
    val sampleRate = 16000
    val frameSamples = 320 // 20ms
    val dsp = KallieAudioPreprocessor(sampleRate, frameSamples)
    val hpfOut = ByteArray(frameSamples * 2)

    val hum = generateSinePcm16(sampleRate, frameSamples, 50.0, 2000.0)
    repeat(10) {
      dsp.prepareForDenoiser(hum, hpfOut, hum.size, preGain = 1.0)
    }
    val humOutRms = computeRms(hpfOut)
    val humInRms = computeRms(hum)
    assertTrue("Expected 50Hz hum to be strongly attenuated: in=$humInRms out=$humOutRms", humOutRms < humInRms * 0.45)

    // Quiet arm's-length BACK_MIC voice (~220 RMS) boosted cleanly with 2.0x pre-gain
    dsp.reset()
    val quietVoice = generateSinePcm16(sampleRate, frameSamples, 1000.0, 320.0)
    repeat(4) {
      dsp.prepareForDenoiser(quietVoice, hpfOut, quietVoice.size, preGain = 2.0)
    }
    val boostedRms = computeRms(hpfOut)
    assertTrue("Expected quiet 1kHz voice to be boosted ~2x for RNNoise: out=$boostedRms", boostedRms > 400.0)
  }

  @Test
  fun speechGatedAgcDoesNotPumpStationaryNoiseDuringSilence() {
    val sampleRate = 16000
    val frameSamples = 320
    val dsp = KallieAudioPreprocessor(sampleRate, frameSamples)
    val out = ByteArray(frameSamples * 2)
    val initialGain = dsp.lastDigitalGain

    val steadyNoise = generateSinePcm16(sampleRate, frameSamples, 300.0, 320.0)
    repeat(30) {
      dsp.processFrame(steadyNoise, out, steadyNoise.size, guardSpeakerEcho = false, enableNoiseGate = true)
    }

    assertFalse("Stationary low-level noise should not trigger speech", dsp.lastSpeechActive)
    assertTrue("Digital AGC gain must not pump during silence", dsp.lastDigitalGain <= initialGain + 0.01)
  }

  @Test
  fun instantSpeechOnsetWithoutSwallowingFirstSyllableAndMultiFrameBargeHysteresis() {
    val sampleRate = 16000
    val frameSamples = 320 // 20ms
    val dsp = KallieAudioPreprocessor(sampleRate, frameSamples)
    val out = ByteArray(frameSamples * 2)

    val softSpeech = generateSinePcm16(sampleRate, frameSamples, 600.0, 400.0)
    // Even before speech triggers, RNNoise-active floor does NOT crush by -16dB (stays transparent ~0.72x)
    dsp.postProcess(softSpeech, out, softSpeech.size, guardSpeakerEcho = false, neuralVadProb = 0.10f)
    assertFalse(dsp.lastSpeechActive)
    assertTrue("RNNoise mode must not crush onset by -16dB", computeRms(out) > computeRms(softSpeech) * 0.60)

    // Frame 1 with neuralVadProb >= 0.50 snaps immediately to speechActive (0ms attack)
    dsp.postProcess(softSpeech, out, softSpeech.size, guardSpeakerEcho = false, neuralVadProb = 0.55f)
    assertTrue("Neural VAD >= 0.50 should activate on frame 1", dsp.lastSpeechActive)

    // Single-frame speaker echo spike during AI playback MUST NOT trigger barge-in
    val echoSpike = generateSinePcm16(sampleRate, frameSamples, 600.0, 3200.0)
    dsp.postProcess(echoSpike, out, echoSpike.size, guardSpeakerEcho = true, playbackRms = 2000.0, neuralVadProb = 0.90f)
    assertFalse("1-frame echo spike must NOT trigger false barge-in", dsp.justTriggeredBargeIn)

    // Sustained 4 consecutive frames (80ms) of strong user speech triggers clean barge-in
    dsp.postProcess(echoSpike, out, echoSpike.size, guardSpeakerEcho = true, playbackRms = 2000.0, neuralVadProb = 0.90f)
    dsp.postProcess(echoSpike, out, echoSpike.size, guardSpeakerEcho = true, playbackRms = 2000.0, neuralVadProb = 0.90f)
    dsp.postProcess(echoSpike, out, echoSpike.size, guardSpeakerEcho = true, playbackRms = 2000.0, neuralVadProb = 0.90f)
    assertTrue("4 consecutive strong speech frames (80ms) should trigger barge-in", dsp.justTriggeredBargeIn)
  }

  @Test
  fun softLimiterPreventsHardClippingOnLoudShouts() {
    val sampleRate = 16000
    val frameSamples = 320
    val dsp = KallieAudioPreprocessor(sampleRate, frameSamples)
    val out = ByteArray(frameSamples * 2)

    val shout = generateSinePcm16(sampleRate, frameSamples, 600.0, 31000.0)
    dsp.prepareForDenoiser(shout, out, shout.size, preGain = 2.0)
    var maxAbs = 0
    for (i in 0 until frameSamples) {
      val s = ((out[i * 2 + 1].toInt() shl 8) or (out[i * 2].toInt() and 0xFF)).toShort().toInt()
      val a = if (s < 0) -s else s
      if (a > maxAbs) maxAbs = a
    }
    assertTrue("Soft limiter should keep pre-gained shouts below clipping", maxAbs < 32767)
  }
}

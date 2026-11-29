package com.kallie.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

/**
 * Offline on-device neural wake-word engine powered by Sherpa-ONNX Zipformer KWS.
 *
 * Optimizations for continuous background & screen-off listening:
 * - 16 kHz mono PCM16 capture using VOICE_RECOGNITION audio source (fallback: MIC)
 * - Lightweight RMS energy gate with 300ms pre-roll ring buffer & 1.4s hangover
 *   so dead silence skips neural inference while never clipping initial "He-" syllables
 * - Android 10+ AudioRecordingCallback awareness: yields gracefully when a phone call,
 *   camera video, or another mic app becomes active
 * - Keeps KeywordSpotter model warm in memory across call pauses for instant <20ms resume
 */
class KallieWakeWordEngine(
  private val context: Context,
  private val onWakeDetected: (phrase: String) -> Unit,
  private val onCaptureError: (reason: String) -> Unit
) {
  companion object {
    private const val TAG = "KallieWakeWord"
    private const val SAMPLE_RATE = 16_000
    private const val CHUNK_SAMPLES = 1_600 // 100ms chunks
    private const val PRE_ROLL_CHUNKS = 3 // 300ms pre-roll before speech onset
    private const val HANGOVER_CHUNKS = 14 // 1.4s trailing context after speech drops
    private const val SPEECH_RMS_THRESHOLD = 95.0 // PCM16 RMS (~ -50 dBFS)
    private const val DETECTION_COOLDOWN_MS = 3_000L

    private const val ASSET_ENCODER = "kws/encoder.int8.onnx"
    private const val ASSET_DECODER = "kws/decoder.onnx"
    private const val ASSET_JOINER = "kws/joiner.int8.onnx"
    private const val ASSET_TOKENS = "kws/tokens.txt"
    private const val ASSET_KEYWORDS = "kws/keywords.txt"

    fun areModelAssetsBundled(context: Context): Boolean {
      return try {
        val list = context.assets.list("kws")?.toSet() ?: emptySet()
        list.contains("encoder.int8.onnx") &&
          list.contains("decoder.onnx") &&
          list.contains("joiner.int8.onnx") &&
          list.contains("tokens.txt") &&
          list.contains("keywords.txt")
      } catch (_: Throwable) {
        false
      }
    }
  }

  private val lifecycleLock = Any()
  private val capturing = AtomicBoolean(false)
  private val micSilenced = AtomicBoolean(false)
  private val mainHandler = Handler(Looper.getMainLooper())

  @Volatile private var spotter: KeywordSpotter? = null
  @Volatile private var audioRecord: AudioRecord? = null
  @Volatile private var captureThread: Thread? = null
  @Volatile private var recordingCallback: Any? = null
  @Volatile private var lastTriggerElapsedMs: Long = 0L

  val isCapturing: Boolean
    get() = capturing.get()

  private fun ensureSpotterLocked(): KeywordSpotter? {
    spotter?.let { return it }
    if (!areModelAssetsBundled(context)) {
      Log.e(TAG, "KWS model assets missing from APK assets/kws/")
      return null
    }
    return try {
      val transducer = OnlineTransducerModelConfig(
        encoder = ASSET_ENCODER,
        decoder = ASSET_DECODER,
        joiner = ASSET_JOINER
      )
      val modelConfig = OnlineModelConfig(
        transducer = transducer,
        tokens = ASSET_TOKENS,
        numThreads = 2,
        debug = false,
        provider = "cpu"
      )
      val featConfig = FeatureConfig(
        sampleRate = SAMPLE_RATE,
        featureDim = 80
      )
      val kwsConfig = KeywordSpotterConfig(
        featConfig = featConfig,
        modelConfig = modelConfig,
        maxActivePaths = 4,
        keywordsFile = ASSET_KEYWORDS,
        keywordsScore = 1.5f,
        keywordsThreshold = 0.25f,
        numTrailingBlanks = 2
      )
      val created = KeywordSpotter(assetManager = context.assets, config = kwsConfig)
      spotter = created
      Log.i(TAG, "Sherpa-ONNX KeywordSpotter initialized")
      created
    } catch (t: Throwable) {
      Log.e(TAG, "Failed to initialize Sherpa-ONNX KeywordSpotter: ${t.message}", t)
      null
    }
  }

  private fun createAudioRecord(): AudioRecord? {
    val minBuf = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(CHUNK_SAMPLES * 2 * 4)

    val sources = intArrayOf(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      MediaRecorder.AudioSource.MIC
    )
    for (src in sources) {
      val rec = try {
        AudioRecord(
          src,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          minBuf
        )
      } catch (_: Throwable) {
        null
      }
      if (rec != null && rec.state == AudioRecord.STATE_INITIALIZED) {
        return rec
      }
      try { rec?.release() } catch (_: Throwable) {}
    }
    return null
  }

  private fun registerRecordingCallback(sessionId: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    unregisterRecordingCallback()
    val cb = object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>?) {
        if (!capturing.get() || configs == null) return
        val mine = configs.firstOrNull { it.clientAudioSessionId == sessionId } ?: return
        micSilenced.set(mine.isClientSilenced)
      }
    }
    try {
      am.registerAudioRecordingCallback(cb, mainHandler)
      recordingCallback = cb
    } catch (_: Throwable) {
      recordingCallback = null
    }
  }

  private fun unregisterRecordingCallback() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val cb = recordingCallback as? AudioManager.AudioRecordingCallback ?: return
    recordingCallback = null
    try {
      val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      am.unregisterAudioRecordingCallback(cb)
    } catch (_: Throwable) {}
  }

  fun startCapture(): Boolean {
    synchronized(lifecycleLock) {
      if (capturing.get()) return true
      val hasMic = ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.RECORD_AUDIO
      ) == PackageManager.PERMISSION_GRANTED
      if (!hasMic) {
        onCaptureError("microphone_denied")
        return false
      }

      val kws = ensureSpotterLocked()
      if (kws == null) {
        onCaptureError("model_unavailable")
        return false
      }

      val rec = createAudioRecord()
      if (rec == null) {
        onCaptureError("audio_record_init_failed")
        return false
      }

      try {
        rec.startRecording()
      } catch (t: Throwable) {
        try { rec.release() } catch (_: Throwable) {}
        onCaptureError("audio_record_start_failed")
        return false
      }

      audioRecord = rec
      micSilenced.set(false)
      registerRecordingCallback(rec.audioSessionId)
      capturing.set(true)

      val thread = Thread({
        runCaptureLoop(kws, rec)
      }, "kallie-wake-word").apply {
        isDaemon = true
        start()
      }
      captureThread = thread
      Log.i(TAG, "Wake-word microphone capture started")
      return true
    }
  }

  /**
   * Synchronously stops AudioRecord and joins the capture thread so another audio consumer
   * (such as KallieDirectAudioModule) can open the microphone immediately without contention.
   */
  fun stopCapture() {
    val threadToJoin: Thread?
    synchronized(lifecycleLock) {
      if (!capturing.getAndSet(false)) {
        releaseAudioRecordLocked()
        return
      }
      unregisterRecordingCallback()
      try {
        audioRecord?.stop()
      } catch (_: Throwable) {}
      threadToJoin = captureThread
      captureThread = null
    }

    if (threadToJoin != null && threadToJoin !== Thread.currentThread()) {
      try {
        threadToJoin.interrupt()
        threadToJoin.join(600L)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
      }
    }

    synchronized(lifecycleLock) {
      releaseAudioRecordLocked()
    }
    Log.i(TAG, "Wake-word microphone capture stopped")
  }

  fun release() {
    stopCapture()
    synchronized(lifecycleLock) {
      try {
        spotter?.release()
      } catch (_: Throwable) {}
      spotter = null
    }
  }

  private fun releaseAudioRecordLocked() {
    unregisterRecordingCallback()
    val rec = audioRecord
    audioRecord = null
    if (rec != null) {
      try {
        if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
          rec.stop()
        }
      } catch (_: Throwable) {}
      try {
        rec.release()
      } catch (_: Throwable) {}
    }
  }

  private fun formatDisplayPhrase(raw: String): String {
    val cleaned = raw.trim().replace('_', ' ').replace(Regex("\\s+"), " ")
    return when {
      cleaned.equals("hey kallie", ignoreCase = true) -> "Hey Kallie"
      cleaned.equals("hello kallie", ignoreCase = true) -> "Hello Kallie"
      cleaned.isNotEmpty() -> cleaned
      else -> "Hello Kallie"
    }
  }

  private fun computeRms(samples: ShortArray, count: Int): Double {
    if (count <= 0) return 0.0
    var sumSq = 0.0
    for (i in 0 until count) {
      val v = samples[i].toDouble()
      sumSq += v * v
    }
    return sqrt(sumSq / count.toDouble())
  }

  private fun runCaptureLoop(kws: KeywordSpotter, rec: AudioRecord) {
    Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
    val shortBuf = ShortArray(CHUNK_SAMPLES)
    val floatBuf = FloatArray(CHUNK_SAMPLES)
    val preRoll = Array(PRE_ROLL_CHUNKS) { FloatArray(CHUNK_SAMPLES) }
    val preRollLens = IntArray(PRE_ROLL_CHUNKS)
    var preRollWrite = 0
    var preRollCount = 0
    var activeHangover = 0
    var streamNeedsReset = false
    var consecutiveReadErrors = 0

    var stream: OnlineStream? = null
    try {
      stream = kws.createStream()
      while (capturing.get()) {
        val read = try {
          rec.read(shortBuf, 0, shortBuf.size)
        } catch (_: Throwable) {
          -1
        }
        if (!capturing.get()) break

        if (read == 0) {
          try { Thread.sleep(20L) } catch (_: InterruptedException) { break }
          continue
        }
        if (read < 0) {
          consecutiveReadErrors++
          if (consecutiveReadErrors >= 5) {
            Log.w(TAG, "AudioRecord read failed repeatedly ($read); notifying service")
            if (capturing.get()) {
              onCaptureError("mic_read_error")
            }
            break
          }
          try { Thread.sleep(40L) } catch (_: InterruptedException) { break }
          continue
        }
        consecutiveReadErrors = 0

        if (micSilenced.get()) {
          // Another app or telecom call owns the mic: keep stream clean and skip CPU work
          if (activeHangover > 0) {
            kws.reset(stream)
            activeHangover = 0
            preRollCount = 0
          }
          continue
        }

        val rms = computeRms(shortBuf, read)
        val hasAudioEnergy = rms >= SPEECH_RMS_THRESHOLD

        if (!hasAudioEnergy && activeHangover <= 0) {
          // Idle silence: keep 300ms pre-roll ring buffer without running ONNX neural inference
          val slot = preRoll[preRollWrite]
          for (i in 0 until read) {
            slot[i] = shortBuf[i] / 32768.0f
          }
          preRollLens[preRollWrite] = read
          preRollWrite = (preRollWrite + 1) % PRE_ROLL_CHUNKS
          if (preRollCount < PRE_ROLL_CHUNKS) preRollCount++
          if (streamNeedsReset) {
            kws.reset(stream)
            streamNeedsReset = false
          }
          continue
        }

        if (hasAudioEnergy) {
          if (activeHangover <= 0 && preRollCount > 0) {
            // Flush pre-roll so initial soft consonants ("He-") are fed seamlessly
            val startIdx = (preRollWrite - preRollCount + PRE_ROLL_CHUNKS) % PRE_ROLL_CHUNKS
            for (p in 0 until preRollCount) {
              val idx = (startIdx + p) % PRE_ROLL_CHUNKS
              val len = preRollLens[idx]
              if (len == CHUNK_SAMPLES) {
                stream.acceptWaveform(preRoll[idx], SAMPLE_RATE)
              } else if (len > 0) {
                stream.acceptWaveform(preRoll[idx].copyOf(len), SAMPLE_RATE)
              }
            }
            preRollCount = 0
          }
          activeHangover = HANGOVER_CHUNKS
          streamNeedsReset = true
        } else {
          activeHangover--
        }

        val chunk = if (read == CHUNK_SAMPLES) {
          for (i in 0 until read) floatBuf[i] = shortBuf[i] / 32768.0f
          floatBuf
        } else {
          FloatArray(read) { i -> shortBuf[i] / 32768.0f }
        }

        stream.acceptWaveform(chunk, SAMPLE_RATE)
        while (capturing.get() && kws.isReady(stream)) {
          kws.decode(stream)
          val result = kws.getResult(stream)
          val keyword = result.keyword
          if (keyword.isNotBlank()) {
            kws.reset(stream)
            activeHangover = 0
            preRollCount = 0
            streamNeedsReset = false

            val now = SystemClock.elapsedRealtime()
            if (now - lastTriggerElapsedMs >= DETECTION_COOLDOWN_MS) {
              lastTriggerElapsedMs = now
              val display = formatDisplayPhrase(keyword)
              Log.i(TAG, "Wake word spotted: $display (raw='$keyword')")
              // Stop capturing immediately before notifying so mic is freed fast
              capturing.set(false)
              onWakeDetected(display)
              return
            }
          }
        }
      }
    } catch (t: Throwable) {
      if (capturing.get()) {
        Log.e(TAG, "Wake-word decode loop error: ${t.message}", t)
        onCaptureError("decode_error")
      }
    } finally {
      try { stream?.release() } catch (_: Throwable) {}
    }
  }
}

package com.kallie.app

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.os.HandlerCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Resilient, low-latency native Android bidirectional PCM16 audio engine for
 * direct device-to-AI voice sessions (Gemini Live 16kHz/24kHz & OpenAI Realtime 24kHz/24kHz)
 * plus Android SpeechRecognizer/TTS for Universal Voice fallback.
 *
 * Round-2 reliability & performance highlights:
 * - Session-token & HandlerCompat token cancellation prevents stale recovery/focus callbacks
 * - Bounded AudioFocus / mic-silenced retry (4s cooldown, max 2 retries, telecom call guard)
 * - 40ms PCM frames + 2-frame (80ms) pre-roll ring buffer (zero clipped initial consonants)
 * - Silence keepalive throttling (~80% less bridge/WS churn during silence & AI speaking)
 * - Headset-aware barge-in guard, dynamic AGC sync, monotonic SystemClock timing
 * - Dedicated prepareVoiceAudioRoute/releaseVoiceAudioRoute for Universal Voice speakerphone TTS
 */
class KallieDirectAudioModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

  private val sessionLock = Any()
  private val trackLock = Any()
  private val running = AtomicBoolean(false)
  private val voiceRouteActive = AtomicBoolean(false)
  private val muted = AtomicBoolean(false)
  private val uplinkStreaming = AtomicBoolean(true)
  private val capturePausedForStt = AtomicBoolean(false)
  private val micSilenced = AtomicBoolean(false)
  private val playbackGen = AtomicInteger(0)
  private val sessionToken = AtomicInteger(0)
  private val handlerToken = Any()
  private val playbackQueue = LinkedBlockingQueue<Pair<Int, ByteArray>>(400)

  @Volatile private var audioRecord: AudioRecord? = null
  @Volatile private var audioTrack: AudioTrack? = null
  @Volatile private var aec: AcousticEchoCanceler? = null
  @Volatile private var ns: NoiseSuppressor? = null
  @Volatile private var agc: AutomaticGainControl? = null
  @Volatile private var rnnoiseEngine: KallieRnnoiseEngine? = null
  @Volatile private var audioFocusRequest: AudioFocusRequest? = null
  @Volatile private var recordingCallback: Any? = null
  @Volatile private var deviceCallback: AudioDeviceCallback? = null
  @Volatile private var manualRouteOverride: Boolean = false
  @Volatile private var captureThread: Thread? = null
  @Volatile private var playbackThread: Thread? = null

  @Volatile private var activeInRate: Int = 16000
  @Volatile private var activeOutRate: Int = 24000
  @Volatile private var trackSampleRate: Int = 48000
  @Volatile private var speakerphoneEnabled: Boolean = true
  @Volatile private var usingExternalHeadset: Boolean = false
  @Volatile private var captureRecoveryAttempts: Int = 0
  @Volatile private var focusRetryCount: Int = 0
  @Volatile private var lastFocusRetryMs: Long = 0L

  @Volatile private var playbackActive: Boolean = false
  @Volatile private var trackPlaying: Boolean = false
  @Volatile private var lastPlaybackWriteMs: Long = 0L
  @Volatile private var lastPlaybackRms: Double = 0.0
  @Volatile private var lastPlaybackEmitMs: Long = 0L
  @Volatile private var lastMicLevelEmitMs: Long = 0L
  @Volatile private var lastRmsEmitMs: Long = 0L
  @Volatile private var lastSpeechEndMs: Long = 0L
  @Volatile private var lastMetricsLogMs: Long = 0L
  @Volatile private var totalPlaybackFramesWritten: Long = 0L
  @Volatile private var onDeviceSttBlocked: Boolean = false
  private var onDeviceConsecutiveNoMatch: Int = 0

  private val realtimeTransport = KallieRealtimeTransport(
    onDownlinkPcm = { pcm -> enqueuePlaybackBytes(pcm) },
    onNativeBargeIn = { clearPlayback() },
    onOpen = { sid ->
      val map = Arguments.createMap().apply { putString("sessionId", sid) }
      emitEvent("KallieRealtimeOpen", map)
    },
    onControlMessage = { sid, text ->
      val map = Arguments.createMap().apply {
        putString("sessionId", sid)
        putString("data", text)
      }
      emitEvent("KallieRealtimeMessage", map)
    },
    onError = { sid, msg ->
      val map = Arguments.createMap().apply {
        putString("sessionId", sid)
        putString("message", msg)
      }
      emitEvent("KallieRealtimeError", map)
    },
    onClosed = { sid, code, reason ->
      val map = Arguments.createMap().apply {
        putString("sessionId", sid)
        putInt("code", code)
        putString("reason", reason)
      }
      emitEvent("KallieRealtimeClose", map)
    },
    getSpeechEndMs = { lastSpeechEndMs }
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val audioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "kallie-audio-lifecycle").apply { isDaemon = true }
  }
  private var speechRecognizer: SpeechRecognizer? = null
  private var speechRecognizerIsOnDevice: Boolean = false
  private var ttsEngine: TextToSpeech? = null
  private val ttsReady = AtomicBoolean(false)
  private val pendingTts = LinkedBlockingQueue<Triple<String, String, Boolean>>()

  private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    if (!running.get() && !voiceRouteActive.get()) return@OnAudioFocusChangeListener
    val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@OnAudioFocusChangeListener
    when (focusChange) {
      AudioManager.AUDIOFOCUS_GAIN -> {
        focusRetryCount = 0
        audioExecutor.execute {
          try {
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            applyOutputRoute(am, speakerphoneEnabled, preferExternal = !manualRouteOverride)
          } catch (_: Throwable) {}
        }
        emitAudioState("focus_gained")
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        emitAudioState("focus_transient_loss")
      }
      AudioManager.AUDIOFOCUS_LOSS -> {
        emitAudioState("focus_lost")
        scheduleBoundedFocusReassert(am, 450L)
      }
    }
  }

  private fun scheduleBoundedFocusReassert(am: AudioManager, delayMs: Long) {
    // Never fight an active cellular/VoIP telecom call or ringtone
    if (am.mode == AudioManager.MODE_IN_CALL || am.mode == AudioManager.MODE_RINGTONE) return
    val now = SystemClock.elapsedRealtime()
    if (now - lastFocusRetryMs < 4000L || focusRetryCount >= 2) return
    lastFocusRetryMs = now
    focusRetryCount++
    val expectedToken = sessionToken.get()
    HandlerCompat.postDelayed(
      mainHandler,
      {
        audioExecutor.execute {
          synchronized(sessionLock) {
            if ((running.get() || voiceRouteActive.get()) && sessionToken.get() == expectedToken) {
              val curAm = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
              if (curAm != null && curAm.mode != AudioManager.MODE_IN_CALL && curAm.mode != AudioManager.MODE_RINGTONE) {
                configureCommunicationAudio(speakerphoneEnabled, preferExternal = true)
              }
            }
          }
        }
      },
      handlerToken,
      delayMs
    )
  }

  override fun getName(): String = "KallieDirectAudio"

  @ReactMethod
  fun addListener(eventName: String) {
    // Required by React Native NativeEventEmitter
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Required by React Native NativeEventEmitter
  }

  private fun emitEvent(eventName: String, params: com.facebook.react.bridge.WritableMap) {
    try {
      if (reactContext.hasActiveReactInstance()) {
        reactContext
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(eventName, params)
      }
    } catch (_: Throwable) {
      // Ignore bridge teardown races
    }
  }

  private fun emitAudioState(state: String) {
    val map = Arguments.createMap().apply { putString("state", state) }
    emitEvent("KallieAudioState", map)
  }

  private fun computePcm16Rms(bytes: ByteArray, length: Int): Double {
    val samples = length / 2
    if (samples <= 0) return 0.0
    var sumSq = 0L
    var i = 0
    while (i + 1 < length) {
      val sample = ((bytes[i + 1].toInt() shl 8) or (bytes[i].toInt() and 0xFF)).toShort().toLong()
      sumSq += sample * sample
      i += 2
    }
    return sqrt(sumSq.toDouble() / samples.toDouble())
  }

  private fun computePcm16Level(bytes: ByteArray, length: Int): Double {
    return min(1.0, computePcm16Rms(bytes, length) / 6500.0)
  }

  private fun configureCommunicationAudio(speakerphone: Boolean, preferExternal: Boolean = true) {
    speakerphoneEnabled = speakerphone
    val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    try {
      am.mode = AudioManager.MODE_IN_COMMUNICATION
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        // Abandon any previous request before creating a fresh one to avoid AudioService leaks
        audioFocusRequest?.let { prev ->
          try { am.abandonAudioFocusRequest(prev) } catch (_: Throwable) {}
        }
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
          .setAudioAttributes(attrs)
          .setWillPauseWhenDucked(false)
          .setAcceptsDelayedFocusGain(true)
          .setOnAudioFocusChangeListener(focusChangeListener, mainHandler)
          .build()
        audioFocusRequest = req
        am.requestAudioFocus(req)
      } else {
        @Suppress("DEPRECATION")
        am.requestAudioFocus(
          focusChangeListener,
          AudioManager.STREAM_VOICE_CALL,
          AudioManager.AUDIOFOCUS_GAIN
        )
      }
      applyOutputRoute(am, speakerphone, preferExternal)
      registerAudioDeviceCallbackIfSupported(am)
    } catch (_: Throwable) {
      // Ignore OEM audio routing quirks
    }
  }

  private fun isExternalVoiceDevice(type: Int): Boolean {
    return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
      type == AudioDeviceInfo.TYPE_USB_HEADSET ||
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && type == AudioDeviceInfo.TYPE_BLE_HEADSET)
  }

  private fun registerAudioDeviceCallbackIfSupported(am: AudioManager) {
    if (deviceCallback != null) return
    val cb = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
        if (!running.get() && !voiceRouteActive.get()) return
        val hasNewExternal = addedDevices?.any { isExternalVoiceDevice(it.type) } == true
        if (hasNewExternal) {
          manualRouteOverride = false
          audioExecutor.execute {
            val curAm = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@execute
            applyOutputRoute(curAm, speakerphoneEnabled, preferExternal = true)
            audioRecord?.let { applyPreferredInputDevice(it) }
            emitAudioState("audio_route_external")
          }
        }
      }

      override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
        if (!running.get() && !voiceRouteActive.get()) return
        val removedExternal = removedDevices?.any { isExternalVoiceDevice(it.type) } == true
        if (removedExternal) {
          audioExecutor.execute {
            val curAm = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@execute
            applyOutputRoute(curAm, speakerphoneEnabled, preferExternal = true)
            audioRecord?.let { applyPreferredInputDevice(it) }
            emitAudioState("audio_route_internal")
          }
        }
      }
    }
    try {
      am.registerAudioDeviceCallback(cb, mainHandler)
      deviceCallback = cb
    } catch (_: Throwable) {
      deviceCallback = null
    }
  }

  private fun unregisterAudioDeviceCallbackIfSupported(am: AudioManager) {
    val cb = deviceCallback ?: return
    deviceCallback = null
    try {
      am.unregisterAudioDeviceCallback(cb)
    } catch (_: Throwable) {}
  }

  private fun applyOutputRoute(am: AudioManager, speakerphone: Boolean, preferExternal: Boolean = true) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val devices = am.availableCommunicationDevices
        val external = if (preferExternal) {
          devices.firstOrNull { isExternalVoiceDevice(it.type) }
        } else {
          null
        }
        usingExternalHeadset = external != null
        val target = external ?: devices.firstOrNull {
          it.type == if (speakerphone) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        }
        if (target != null) {
          am.setCommunicationDevice(target)
          return
        }
      }
      val hasBtSco = preferExternal && am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any {
        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
      }
      @Suppress("DEPRECATION")
      val hasWired = preferExternal && am.isWiredHeadsetOn
      if (hasBtSco) {
        @Suppress("DEPRECATION")
        am.isSpeakerphoneOn = false
        @Suppress("DEPRECATION")
        am.startBluetoothSco()
        @Suppress("DEPRECATION")
        am.isBluetoothScoOn = true
        usingExternalHeadset = true
      } else {
        @Suppress("DEPRECATION")
        if (am.isBluetoothScoOn) {
          am.isBluetoothScoOn = false
          am.stopBluetoothSco()
        }
        usingExternalHeadset = hasWired
        @Suppress("DEPRECATION")
        am.isSpeakerphoneOn = if (usingExternalHeadset) false else speakerphone
      }
    } catch (_: Throwable) {
      // Ignore routing fallback failure
    }
  }

  private fun registerRecordingCallbackIfSupported(sessionId: Int, expectedToken: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    unregisterRecordingCallbackIfSupported()
    val cb = object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>?) {
        if (!running.get() || sessionToken.get() != expectedToken || configs == null) return
        val mine = configs.firstOrNull { it.clientAudioSessionId == sessionId } ?: return
        val otherRecordersActive = configs.any { it.clientAudioSessionId != sessionId }
        if (!otherRecordersActive) {
          // Competing app stopped recording: reset retry cap so future focus losses can recover cleanly
          focusRetryCount = 0
        }
        if (mine.isClientSilenced) {
          micSilenced.set(true)
          emitAudioState("mic_silenced")
          if (!otherRecordersActive) {
            scheduleBoundedFocusReassert(am, 350L)
          }
        } else {
          micSilenced.set(false)
          focusRetryCount = 0
          emitAudioState("mic_active")
        }
      }
    }
    try {
      am.registerAudioRecordingCallback(cb, mainHandler)
      recordingCallback = cb
    } catch (_: Throwable) {
      recordingCallback = null
    }
  }

  private fun unregisterRecordingCallbackIfSupported() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val cb = recordingCallback as? AudioManager.AudioRecordingCallback ?: return
    recordingCallback = null
    try {
      val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      am.unregisterAudioRecordingCallback(cb)
    } catch (_: Throwable) {
      // Ignore
    }
  }

  private fun releaseAudioFocusAndRoute() {
    unregisterRecordingCallbackIfSupported()
    usingExternalHeadset = false
    manualRouteOverride = false
    val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    unregisterAudioDeviceCallbackIfSupported(am)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        am.clearCommunicationDevice()
      } else {
        @Suppress("DEPRECATION")
        if (am.isBluetoothScoOn) {
          am.isBluetoothScoOn = false
          am.stopBluetoothSco()
        }
        @Suppress("DEPRECATION")
        am.isSpeakerphoneOn = false
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
        audioFocusRequest = null
      } else {
        @Suppress("DEPRECATION")
        am.abandonAudioFocus(focusChangeListener)
      }
      am.mode = AudioManager.MODE_NORMAL
    } catch (_: Throwable) {
      // Ignore teardown errors
    }
  }

  private fun applyPreferredInputDevice(record: AudioRecord) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    try {
      if (usingExternalHeadset) {
        val inputs = am.getDevices(AudioManager.GET_DEVICES_INPUTS)
        val extInput = inputs.firstOrNull { isExternalVoiceDevice(it.type) }
        record.preferredDevice = extInput
      } else {
        record.preferredDevice = null
      }
    } catch (_: Throwable) {
      // Safe fallback to default communication mic
    }
  }

  private fun createAudioRecordAndFx(inRate: Int, frameBytes: Int, expectedToken: Int): AudioRecord? {
    val minRecBuf = AudioRecord.getMinBufferSize(
      inRate,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(frameBytes * 3)

    val record = AudioRecord(
      MediaRecorder.AudioSource.VOICE_COMMUNICATION,
      inRate,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      minRecBuf
    )

    if (record.state != AudioRecord.STATE_INITIALIZED) {
      try { record.release() } catch (_: Throwable) {}
      return null
    }

    applyPreferredInputDevice(record)

    val sessionId = record.audioSessionId
    if (AcousticEchoCanceler.isAvailable()) {
      aec = AcousticEchoCanceler.create(sessionId)?.apply { enabled = true }
    }
    if (NoiseSuppressor.isAvailable()) {
      ns = NoiseSuppressor.create(sessionId)?.apply { enabled = true }
    }
    // Intentionally leave OEM hardware AGC OFF: hardware AGC pumps stationary fan/AC/keyboard
    // noise by +20..30 dB during pauses. KallieAudioPreprocessor runs speech-gated digital AGC instead.
    if (AutomaticGainControl.isAvailable()) {
      agc = AutomaticGainControl.create(sessionId)?.apply {
        enabled = false
      }
    }
    registerRecordingCallbackIfSupported(sessionId, expectedToken)
    return record
  }

  private fun emitAudioChunk(b64: String, level: Double) {
    val map = Arguments.createMap().apply {
      putString("pcmBase64", b64)
      putDouble("level", level)
    }
    emitEvent("KallieAudioChunk", map)
  }

  private fun startCaptureLoop(record: AudioRecord, frameBytes: Int, expectedToken: Int) {
    val frameSamples = frameBytes / 2
    val preprocessor = KallieAudioPreprocessor(activeInRate, frameSamples)

    captureThread = Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
      val buffer = ByteArray(frameBytes)
      val preBuf = ByteArray(frameBytes)
      val denoisedBuf = ByteArray(frameBytes)
      val processedBuf = ByteArray(frameBytes)
      val silenceBytes = ByteArray(frameBytes)
      val silenceBase64 = Base64.encodeToString(silenceBytes, 0, frameBytes, Base64.NO_WRAP)

      var wasSpeechActive = false
      // 4-frame (80ms) pre-roll ring buffer used when Gemini silence stream is paused
      val preRollCount = 4
      val preRollFrames = Array(preRollCount) { ByteArray(frameBytes) }
      var preRollWriteIdx = 0
      var preRollFilled = 0
      var geminiStreamPaused = true
      var hadSpeechInTurn = false
      var trailingSilenceFrames = 0

      var consecutiveReadErrors = 0
      var needsRecovery = false
      var wasMuted = muted.get()

      while (running.get() && sessionToken.get() == expectedToken) {
        if (capturePausedForStt.get()) {
          try { Thread.sleep(25) } catch (_: InterruptedException) { break }
          continue
        }
        val read = try {
          record.read(buffer, 0, buffer.size)
        } catch (_: Throwable) {
          -1
        }
        if (!running.get() || sessionToken.get() != expectedToken) break
        if (capturePausedForStt.get()) continue

        if (read == 0) {
          try { Thread.sleep(10) } catch (_: InterruptedException) { break }
          continue
        }
        if (read < 0) {
          consecutiveReadErrors++
          if (consecutiveReadErrors >= 3) {
            needsRecovery = true
            break
          }
          try { Thread.sleep(25) } catch (_: InterruptedException) { break }
          continue
        }
        consecutiveReadErrors = 0

        if (!uplinkStreaming.get() || micSilenced.get()) {
          continue
        }

        val isMutedNow = muted.get()
        if (isMutedNow) {
          if (!wasMuted) {
            // Transitioned to muted mid-utterance: flush cleanly so server VAD closes immediately
            wasMuted = true
            wasSpeechActive = false
            preRollFilled = 0
            preprocessor.reset()
            if (realtimeTransport.isGemini) {
              if (!geminiStreamPaused) {
                for (k in 0 until 4) {
                  if (!running.get() || sessionToken.get() != expectedToken) break
                  realtimeTransport.enqueueUplinkPcm(silenceBytes, frameBytes, activeInRate)
                }
                realtimeTransport.sendGeminiAudioStreamEnd()
                geminiStreamPaused = true
                hadSpeechInTurn = false
                trailingSilenceFrames = 0
              }
            } else {
              for (k in 0 until 20) {
                if (!running.get() || sessionToken.get() != expectedToken) break
                if (realtimeTransport.isConnected) {
                  realtimeTransport.enqueueUplinkPcm(silenceBytes, frameBytes, activeInRate)
                } else {
                  emitAudioChunk(silenceBase64, 0.0)
                }
              }
            }
          }
          continue
        }
        wasMuted = false

        val nowMs = SystemClock.elapsedRealtime()
        // Tightened 110ms post-playback overhang (paired with pause-on-idle FastMixer AudioTrack)
        val speakerPlaying = playbackActive || (lastPlaybackWriteMs > 0L && nowMs - lastPlaybackWriteMs < 110L)
        val guardSpeakerEcho = speakerPlaying && speakerphoneEnabled && !usingExternalHeadset

        // 1. Stage A (Pre-RNNoise): 85Hz Butterworth HPF + calibrated pre-gain (+6 dB on internal BACK_MIC)
        val preGain = if (usingExternalHeadset) 1.15 else 2.0
        preprocessor.prepareForDenoiser(buffer, preBuf, read, preGain = preGain)

        // 2. On-device RNNoise neural noise suppression + neural VAD
        val neuralVadProb = rnnoiseEngine?.processPcm16(preBuf, denoisedBuf, read) ?: -1f
        val postInput = if (neuralVadProb >= 0f) denoisedBuf else preBuf

        // 3. Stage B (Post-RNNoise): instant-onset neural VAD + speech-gated AGC + 4-frame echo guard
        // Note: playback clearPlayback() is owned by server interrupted/speech_started + AEC (eliminates
        // single-frame echo self-barge-in flush storms while keeping smooth voice ducking/un-ducking).
        preprocessor.postProcess(
          src = postInput,
          dst = processedBuf,
          length = read,
          guardSpeakerEcho = guardSpeakerEcho,
          playbackRms = lastPlaybackRms,
          enableNoiseGate = true,
          neuralVadProb = neuralVadProb
        )

        val speechNow = preprocessor.lastSpeechActive
        if (wasSpeechActive && !speechNow && !guardSpeakerEcho) {
          lastSpeechEndMs = nowMs
        }
        wasSpeechActive = speechNow

        if (nowMs - lastMetricsLogMs >= 2500L) {
          lastMetricsLogMs = nowMs
          val underruns = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try { audioTrack?.underrunCount ?: -1 } catch (_: Throwable) { -1 }
          } else {
            -1
          }
          Log.i(
            "KallieVoiceMetrics",
            "rnnoiseActive=${rnnoiseEngine?.isActive == true} " +
              "rnnoiseUs=${String.format(Locale.US, "%.0f", rnnoiseEngine?.averageProcessUs ?: 0.0)} " +
              "rawRms=${preprocessor.lastRawRms.toInt()} outRms=${preprocessor.lastOutRms.toInt()} " +
              "vad=${String.format(Locale.US, "%.2f", neuralVadProb)} " +
              "gain=${String.format(Locale.US, "%.2f", preprocessor.lastDigitalGain)} " +
              "speech=$speechNow paused=$geminiStreamPaused playback=$playbackActive trackPlaying=$trackPlaying underruns=$underruns"
          )
        }

        if (realtimeTransport.isConnected) {
          if (realtimeTransport.isGemini) {
            // Smart Gemini uplink: stream at 50 Hz during speech + 180ms trailing tail (+80ms hangover = 260ms),
            // then flush with audioStreamEnd=true and pause zero-frame streaming (eliminates silence token bloat
            // and forces immediate server turn commit without waiting on cloud silence jitter).
            val shouldStreamNow = if (guardSpeakerEcho) {
              // During AI speakerphone playback, only open uplink on confirmed 4-frame barge-in speech
              speechNow
            } else {
              speechNow || (neuralVadProb >= 0.28f)
            }

            if (shouldStreamNow) {
              if (geminiStreamPaused) {
                // Flush 80ms pre-roll FIFO so leading soft consonants are never clipped
                val startIdx = (preRollWriteIdx - preRollFilled + preRollCount) % preRollCount
                for (p in 0 until preRollFilled) {
                  val idx = (startIdx + p) % preRollCount
                  realtimeTransport.enqueueUplinkPcm(preRollFrames[idx], frameBytes, activeInRate)
                }
                preRollFilled = 0
                geminiStreamPaused = false
              }
              hadSpeechInTurn = true
              trailingSilenceFrames = 0
              realtimeTransport.enqueueUplinkPcm(processedBuf, read, activeInRate)
            } else if (!geminiStreamPaused) {
              if (guardSpeakerEcho) {
                if (hadSpeechInTurn) {
                  realtimeTransport.sendGeminiAudioStreamEnd()
                  hadSpeechInTurn = false
                }
                geminiStreamPaused = true
                trailingSilenceFrames = 0
                preRollFilled = 0
              } else {
                realtimeTransport.enqueueUplinkPcm(processedBuf, read, activeInRate)
                trailingSilenceFrames++
                if (trailingSilenceFrames >= 9) {
                  if (hadSpeechInTurn) {
                    realtimeTransport.sendGeminiAudioStreamEnd()
                    hadSpeechInTurn = false
                  }
                  geminiStreamPaused = true
                  trailingSilenceFrames = 0
                  preRollFilled = 0
                }
              }
            } else if (!guardSpeakerEcho && read == frameBytes) {
              // Store latest quiet frames in 80ms pre-roll ring buffer while paused (0 bytes sent on wire)
              System.arraycopy(processedBuf, 0, preRollFrames[preRollWriteIdx], 0, frameBytes)
              preRollWriteIdx = (preRollWriteIdx + 1) % preRollCount
              if (preRollFilled < preRollCount) preRollFilled++
            }
          } else {
            // OpenAI Realtime: continuous 50 Hz non-blocking handoff to kallie-ws-uplink
            realtimeTransport.enqueueUplinkPcm(processedBuf, read, activeInRate)
          }

          if (!playbackActive && preprocessor.lastLevel > 0.01 && nowMs - lastMicLevelEmitMs >= 85L) {
            lastMicLevelEmitMs = nowMs
            val map = Arguments.createMap().apply { putDouble("level", preprocessor.lastLevel) }
            emitEvent("KallieMicLevel", map)
          }
        } else {
          val b64 = Base64.encodeToString(processedBuf, 0, read, Base64.NO_WRAP)
          emitAudioChunk(b64, preprocessor.lastLevel)
        }
      }

      if (needsRecovery && running.get() && sessionToken.get() == expectedToken) {
        scheduleCaptureRecovery(frameBytes, expectedToken)
      }
    }, "kallie-pcm-capture").apply {
      isDaemon = true
      start()
    }
  }

  private fun scheduleCaptureRecovery(frameBytes: Int, expectedToken: Int) {
    if (!running.get() || sessionToken.get() != expectedToken || captureRecoveryAttempts >= 3) {
      emitAudioState("mic_error")
      return
    }
    captureRecoveryAttempts++
    emitAudioState("mic_recovering")
    HandlerCompat.postDelayed(
      mainHandler,
      {
        audioExecutor.execute {
          synchronized(sessionLock) {
            if (!running.get() || sessionToken.get() != expectedToken) return@synchronized
            try { aec?.release() } catch (_: Throwable) {}
            try { ns?.release() } catch (_: Throwable) {}
            try { agc?.release() } catch (_: Throwable) {}
            aec = null; ns = null; agc = null
            try {
              audioRecord?.let { r ->
                if (r.recordingState == AudioRecord.RECORDSTATE_RECORDING) r.stop()
                r.release()
              }
            } catch (_: Throwable) {}
            audioRecord = null

            configureCommunicationAudio(speakerphoneEnabled, preferExternal = true)
            val fresh = createAudioRecordAndFx(activeInRate, frameBytes, expectedToken)
            if (fresh != null) {
              audioRecord = fresh
              try {
                fresh.startRecording()
                captureRecoveryAttempts = 0
                startCaptureLoop(fresh, frameBytes, expectedToken)
                emitAudioState("mic_recovered")
              } catch (_: Throwable) {
                try { fresh.release() } catch (_: Throwable) {}
                audioRecord = null
                scheduleCaptureRecovery(frameBytes, expectedToken)
              }
            } else {
              scheduleCaptureRecovery(frameBytes, expectedToken)
            }
          }
        }
      },
      handlerToken,
      350L * captureRecoveryAttempts
    )
  }

  @ReactMethod
  fun prepareVoiceAudioRoute(speakerphone: Boolean) {
    audioExecutor.execute {
      synchronized(sessionLock) {
        sessionToken.incrementAndGet()
        mainHandler.removeCallbacksAndMessages(handlerToken)
        focusRetryCount = 0
        lastFocusRetryMs = 0L
        voiceRouteActive.set(true)
        configureCommunicationAudio(speakerphone, preferExternal = true)
      }
    }
  }

  @ReactMethod
  fun releaseVoiceAudioRoute() {
    audioExecutor.execute {
      synchronized(sessionLock) {
        voiceRouteActive.set(false)
        if (!running.get()) {
          sessionToken.incrementAndGet()
          mainHandler.removeCallbacksAndMessages(handlerToken)
          releaseAudioFocusAndRoute()
        }
      }
    }
  }

  @ReactMethod
  fun startSession(
    inputSampleRate: Int,
    outputSampleRate: Int,
    speakerphone: Boolean,
    promise: Promise
  ) {
    if (ContextCompat.checkSelfPermission(reactContext, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      promise.reject("E_MIC_PERMISSION", "Microphone permission is required.")
      return
    }

    audioExecutor.execute {
      synchronized(sessionLock) {
        // Skip full teardown + MODE_NORMAL thrash when already cleanly idle
        if (running.get() || audioRecord != null || audioTrack != null) {
          stopInternalLocked()
        }
        val currentToken = sessionToken.incrementAndGet()

        try {
          focusRetryCount = 0
          lastFocusRetryMs = 0L
          configureCommunicationAudio(speakerphone, preferExternal = true)

          val inRate = if (inputSampleRate == 24000) 24000 else 16000
          val outRate = if (outputSampleRate == 16000) 16000 else 24000
          activeInRate = inRate
          activeOutRate = outRate
          captureRecoveryAttempts = 0

          // 20ms uplink frames (320 samples @ 16kHz / 480 samples @ 24kHz) align to exact 2x 10ms RNNoise frames
          val frameBytes = (inRate / 50) * 2
          val record = createAudioRecordAndFx(inRate, frameBytes, currentToken)
          if (record == null) {
            releaseAudioFocusAndRoute()
            promise.reject("E_AUDIO_RECORD", "Failed to initialize Android microphone capture.")
            return@synchronized
          }

          // Initialize lightweight on-device RNNoise (int8) while keeping OEM hardware AEC + NS
          // (e.g. Qualcomm Fluence dual-mic spatial beamforming) enabled for clean speakerphone capture.
          rnnoiseEngine?.close()
          val neuralNs = KallieRnnoiseEngine.create(reactContext, inRate, frameDurationMs = 20)
          rnnoiseEngine = neuralNs

          // Always open AudioTrack at native 48 kHz + LOW_LATENCY so Android routes onto FastMixer
          // (~21-35 ms latency instead of 148 ms resampled slow path). Pause-on-idle eliminates underruns.
          val trackRate = 48000
          trackSampleRate = trackRate
          val minTrackBuf = AudioTrack.getMinBufferSize(
            trackRate,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT
          ).coerceAtLeast(3840)

          val trackAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

          val trackFormat = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(trackRate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()

          val trackBuilder = AudioTrack.Builder()
            .setAudioAttributes(trackAttrs)
            .setAudioFormat(trackFormat)
            .setBufferSizeInBytes(minTrackBuf)
            .setTransferMode(AudioTrack.MODE_STREAM)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            trackBuilder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
          }
          val track = trackBuilder.build()

          audioRecord = record
          audioTrack = track
          // Preserve pre-connect mute state set before startSession() completed (stopInternalLocked resets on teardown)
          capturePausedForStt.set(false)
          micSilenced.set(false)
          playbackGen.incrementAndGet()
          playbackQueue.clear()
          playbackActive = false
          trackPlaying = false
          lastPlaybackWriteMs = 0L
          lastPlaybackRms = 0.0
          lastSpeechEndMs = 0L
          lastMetricsLogMs = 0L
          totalPlaybackFramesWritten = 0L
          running.set(true)

          record.startRecording()
          // Pause-on-idle: AudioTrack stays stopped/paused until the first AI audio chunk arrives!

          startCaptureLoop(record, frameBytes, currentToken)

          playbackThread = Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val upRatio = if (outRate == 16000) 3 else 2
            var upsampleBuf = ByteArray(4800 * upRatio * 2)
            var prevOutSample = 0
            var lastPlayedGen = -1
            var idlePolls = 0

            while (running.get() && sessionToken.get() == currentToken) {
              val item = try {
                playbackQueue.poll(18, TimeUnit.MILLISECONDS)
              } catch (_: InterruptedException) {
                break
              }
              if (item == null) {
                if (playbackActive) {
                  idlePolls++
                  // Prefer exact AudioTrack playbackHeadPosition drain so idle fires ~35ms after last audible sample
                  val headDrained = try {
                    val head = audioTrack?.playbackHeadPosition?.toLong()?.and(0xFFFFFFFFL) ?: 0L
                    totalPlaybackFramesWritten > 0L && head >= (totalPlaybackFramesWritten - (trackRate / 30))
                  } catch (_: Throwable) {
                    false
                  }
                  if ((headDrained && idlePolls >= 2) || idlePolls >= 6) {
                    var transitionedToIdle = false
                    synchronized(trackLock) {
                      if (playbackActive && playbackQueue.isEmpty()) {
                        playbackActive = false
                        lastPlaybackRms = 0.0
                        prevOutSample = 0
                        if (trackPlaying) {
                          try {
                            audioTrack?.let { t ->
                              if (t.state == AudioTrack.STATE_INITIALIZED) {
                                t.pause()
                                t.flush()
                              }
                            }
                          } catch (_: Throwable) {}
                          trackPlaying = false
                          totalPlaybackFramesWritten = 0L
                        }
                        transitionedToIdle = true
                      }
                    }
                    if (transitionedToIdle) {
                      idlePolls = 0
                      emitEvent("KalliePlaybackIdle", Arguments.createMap())
                    }
                  }
                }
                continue
              }
              idlePolls = 0
              val (gen, chunk) = item
              if (gen != playbackGen.get()) continue
              val inSamples = chunk.size / 2
              if (inSamples <= 0) continue

              if (gen != lastPlayedGen || !trackPlaying) {
                prevOutSample = 0
                lastPlayedGen = gen
              }

              // Zero-allocation linear upsampling (24kHz -> 48kHz 2x, or 16kHz -> 48kHz 3x) with chunk continuity
              val outBytes = inSamples * upRatio * 2
              if (upsampleBuf.size < outBytes) {
                upsampleBuf = ByteArray(outBytes)
              }
              var inIdx = 0
              var outIdx = 0
              if (upRatio == 2) {
                var k = 0
                while (k < inSamples) {
                  val s = ((chunk[inIdx + 1].toInt() shl 8) or (chunk[inIdx].toInt() and 0xFF)).toShort().toInt()
                  val mid = (prevOutSample + s) shr 1
                  upsampleBuf[outIdx] = (mid and 0xFF).toByte()
                  upsampleBuf[outIdx + 1] = ((mid shr 8) and 0xFF).toByte()
                  upsampleBuf[outIdx + 2] = (s and 0xFF).toByte()
                  upsampleBuf[outIdx + 3] = ((s shr 8) and 0xFF).toByte()
                  prevOutSample = s
                  inIdx += 2
                  outIdx += 4
                  k++
                }
              } else {
                var k = 0
                while (k < inSamples) {
                  val s = ((chunk[inIdx + 1].toInt() shl 8) or (chunk[inIdx].toInt() and 0xFF)).toShort().toInt()
                  val s1 = (prevOutSample * 2 + s) / 3
                  val s2 = (prevOutSample + s * 2) / 3
                  upsampleBuf[outIdx] = (s1 and 0xFF).toByte()
                  upsampleBuf[outIdx + 1] = ((s1 shr 8) and 0xFF).toByte()
                  upsampleBuf[outIdx + 2] = (s2 and 0xFF).toByte()
                  upsampleBuf[outIdx + 3] = ((s2 shr 8) and 0xFF).toByte()
                  upsampleBuf[outIdx + 4] = (s and 0xFF).toByte()
                  upsampleBuf[outIdx + 5] = ((s shr 8) and 0xFF).toByte()
                  prevOutSample = s
                  inIdx += 2
                  outIdx += 6
                  k++
                }
              }

              val chunkRms = computePcm16Rms(chunk, inSamples * 2)
              lastPlaybackRms = chunkRms

              try {
                // Use non-blocking writes so clearPlayback() on barge-in never stalls waiting for trackLock
                var offset = 0
                while (offset < outBytes && running.get() && gen == playbackGen.get()) {
                  val written = synchronized(trackLock) {
                    if (!running.get() || gen != playbackGen.get()) return@synchronized -1
                    val activeTrack = audioTrack ?: return@synchronized -1
                    playbackActive = true
                    lastPlaybackWriteMs = SystemClock.elapsedRealtime()
                    val n = activeTrack.write(upsampleBuf, offset, outBytes - offset, AudioTrack.WRITE_NON_BLOCKING)
                    if (!trackPlaying) {
                      activeTrack.play()
                      trackPlaying = true
                      val speechEnd = lastSpeechEndMs
                      if (speechEnd > 0L) {
                        lastSpeechEndMs = 0L
                        val turnMs = SystemClock.elapsedRealtime() - speechEnd
                        val underruns = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                          try { activeTrack.underrunCount } catch (_: Throwable) { -1 }
                        } else {
                          -1
                        }
                        Log.i(
                          "KallieVoiceMetrics",
                          "turnEndToFirstAudioMs=$turnMs trackRate=$trackRate underruns=$underruns"
                        )
                      }
                    }
                    if (n > 0 && running.get() && gen == playbackGen.get()) {
                      lastPlaybackWriteMs = SystemClock.elapsedRealtime()
                      totalPlaybackFramesWritten += (n / 2).toLong()
                    }
                    n
                  }
                  if (written < 0) break
                  if (written == 0) {
                    try { Thread.sleep(4) } catch (_: InterruptedException) { break }
                  } else {
                    offset += written
                  }
                }
                val now = SystemClock.elapsedRealtime()
                if (now - lastPlaybackEmitMs >= 100L && gen == playbackGen.get()) {
                  lastPlaybackEmitMs = now
                  val level = min(1.0, chunkRms / 6500.0)
                  val map = Arguments.createMap().apply { putDouble("level", level) }
                  emitEvent("KalliePlaybackLevel", map)
                }
              } catch (_: Throwable) {
                // Ignore write errors on stop/flush
              }
            }
          }, "kallie-pcm-playback").apply {
            isDaemon = true
            start()
          }

          val info = Arguments.createMap().apply {
            putBoolean("aecEnabled", aec?.enabled == true)
            putBoolean("nsEnabled", ns?.enabled == true)
            putBoolean("dspEnabled", true)
            putBoolean("rnnoiseEnabled", rnnoiseEngine?.isActive == true)
            putBoolean("usingExternalHeadset", usingExternalHeadset)
            putInt("inputSampleRate", inRate)
            putInt("outputSampleRate", outRate)
            putInt("trackSampleRate", trackRate)
          }
          promise.resolve(info)
        } catch (t: Throwable) {
          stopInternalLocked()
          promise.reject("E_AUDIO_START", t.message ?: "Failed to start direct audio session", t)
        }
      }
    }
  }

  private fun enqueuePlaybackBytes(bytes: ByteArray) {
    if (!running.get() || bytes.isEmpty()) return
    val entry = Pair(playbackGen.get(), bytes)
    if (!playbackQueue.offer(entry)) {
      playbackQueue.poll()
      playbackQueue.offer(entry)
    }
  }

  @ReactMethod
  fun playPcmChunk(base64Pcm: String) {
    if (!running.get() || base64Pcm.isEmpty()) return
    try {
      val bytes = Base64.decode(base64Pcm, Base64.DEFAULT)
      if (bytes.isNotEmpty()) {
        enqueuePlaybackBytes(bytes)
      }
    } catch (_: Throwable) {
      // Ignore malformed chunks
    }
  }

  @ReactMethod
  fun connectRealtimeSocket(
    sessionId: String,
    protocol: String,
    url: String,
    headers: ReadableMap?
  ) {
    val headerMap = LinkedHashMap<String, String>()
    if (headers != null) {
      val it = headers.keySetIterator()
      while (it.hasNextKey()) {
        val k = it.nextKey()
        val v = headers.getString(k)
        if (v != null) headerMap[k] = v
      }
    }
    realtimeTransport.connect(sessionId, protocol, url, headerMap)
  }

  @ReactMethod
  fun sendRealtimeJson(sessionId: String, json: String) {
    realtimeTransport.sendControlJson(sessionId, json)
  }

  @ReactMethod
  fun closeRealtimeSocket(sessionId: String?) {
    realtimeTransport.close(sessionId)
  }

  @ReactMethod
  fun clearPlayback() {
    playbackGen.incrementAndGet()
    playbackQueue.clear()
    audioExecutor.execute {
      synchronized(trackLock) {
        playbackActive = false
        trackPlaying = false
        lastPlaybackWriteMs = 0L
        lastPlaybackRms = 0.0
        totalPlaybackFramesWritten = 0L
        try {
          audioTrack?.let { track ->
            if (track.state == AudioTrack.STATE_INITIALIZED) {
              track.pause()
              track.flush()
            }
          }
        } catch (_: Throwable) {
          // Ignore flush race
        }
      }
    }
  }

  @ReactMethod
  fun setMuted(isMuted: Boolean) {
    muted.set(isMuted)
  }

  @ReactMethod
  fun setUplinkStreaming(enabled: Boolean) {
    uplinkStreaming.set(enabled)
  }

  /**
   * Temporarily pauses/resumes hardware AudioRecord while local Android SpeechRecognizer
   * listens for confirmation ("Yes"/"Cancel"), eliminating mic contention without tearing
   * down AudioTrack or AudioFocus.
   */
  @ReactMethod
  fun setCapturePausedForStt(paused: Boolean) {
    capturePausedForStt.set(paused)
    audioExecutor.execute {
      synchronized(sessionLock) {
        if (!running.get()) return@synchronized
        val rec = audioRecord ?: return@synchronized
        try {
          if (paused) {
            if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
              rec.stop()
            }
          } else {
            if (rec.state == AudioRecord.STATE_INITIALIZED &&
              rec.recordingState != AudioRecord.RECORDSTATE_RECORDING
            ) {
              rec.startRecording()
            }
          }
        } catch (_: Throwable) {
          // Safe no-op on rapid teardown race
        }
      }
    }
  }

  @ReactMethod
  fun prewarmTts() {
    mainHandler.post {
      ensureTtsOnMain()
    }
  }

  @ReactMethod
  fun setSpeakerphone(enabled: Boolean) {
    speakerphoneEnabled = enabled
    manualRouteOverride = true
    audioExecutor.execute {
      val am = reactContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@execute
      // Manual toggle explicitly honors speaker vs earpiece on API 31+
      applyOutputRoute(am, enabled, preferExternal = false)
      audioRecord?.let { applyPreferredInputDevice(it) }
      emitAudioState(if (enabled) "audio_route_speaker" else "audio_route_earpiece")
    }
  }

  @ReactMethod
  fun stopSession(promise: Promise?) {
    audioExecutor.execute {
      synchronized(sessionLock) {
        stopInternalLocked()
      }
      promise?.resolve(true)
    }
  }

  @ReactMethod
  fun getClipboardText(promise: Promise) {
    mainHandler.post {
      try {
        val cm = reactContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = cm?.primaryClip
        val text = if (clip != null && clip.itemCount > 0) {
          clip.getItemAt(0).coerceToText(reactContext)?.toString() ?: ""
        } else {
          ""
        }
        promise.resolve(text)
      } catch (_: Throwable) {
        promise.resolve("")
      }
    }
  }

  @ReactMethod
  fun startSpeechListening(localeTag: String?, promise: Promise) {
    startSpeechListeningInternal(
      localeTag = localeTag,
      languageMode = "auto",
      silenceMs = 550,
      preferOnDevice = true,
      biasingStrings = null,
      promise = promise
    )
  }

  @ReactMethod
  fun startSpeechListeningWithOptions(
    localeTag: String?,
    languageMode: String?,
    silenceMs: Int,
    preferOnDevice: Boolean,
    biasingStrings: ReadableArray?,
    promise: Promise
  ) {
    val biases = if (biasingStrings != null && biasingStrings.size() > 0) {
      ArrayList<String>(biasingStrings.size()).apply {
        for (i in 0 until biasingStrings.size()) {
          val v = biasingStrings.getString(i)?.trim()
          if (!v.isNullOrEmpty()) add(v)
        }
      }
    } else {
      null
    }
    startSpeechListeningInternal(
      localeTag = localeTag,
      languageMode = languageMode ?: "auto",
      silenceMs = silenceMs.coerceIn(300, 1500),
      preferOnDevice = preferOnDevice,
      biasingStrings = biases,
      promise = promise
    )
  }

  private fun createWarmSpeechRecognizerOnMain(useOnDevice: Boolean): SpeechRecognizer {
    val existing = speechRecognizer
    if (existing != null && speechRecognizerIsOnDevice == useOnDevice) {
      try { existing.cancel() } catch (_: Throwable) {}
      return existing
    }
    destroySpeechRecognizerOnMain()

    val recognizer = if (
      useOnDevice &&
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      SpeechRecognizer.isOnDeviceRecognitionAvailable(reactContext)
    ) {
      speechRecognizerIsOnDevice = true
      SpeechRecognizer.createOnDeviceSpeechRecognizer(reactContext)
    } else {
      speechRecognizerIsOnDevice = false
      SpeechRecognizer.createSpeechRecognizer(reactContext)
    }

    recognizer.setRecognitionListener(object : RecognitionListener {
      override fun onReadyForSpeech(params: Bundle?) {}
      override fun onBeginningOfSpeech() {}

      override fun onRmsChanged(rmsdB: Float) {
        if (speechRecognizer !== recognizer) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastRmsEmitMs < 85L) return
        lastRmsEmitMs = now
        val normalized = ((rmsdB + 2f) / 12f).coerceIn(0.05f, 1f).toDouble()
        val map = Arguments.createMap().apply { putDouble("level", normalized) }
        emitEvent("KallieSpeechRms", map)
      }

      override fun onBufferReceived(buffer: ByteArray?) {}
      override fun onEndOfSpeech() {}

      override fun onError(error: Int) {
        if (speechRecognizer !== recognizer) return
        // Sticky fallback to cloud SpeechRecognizer if on-device recognizer fails fatally
        // or hits 2 consecutive NO_MATCH/SPEECH_TIMEOUT errors (stops 3s infinite retry loop on OEMs).
        if (speechRecognizerIsOnDevice) {
          val fatalOnDevice =
            error == SpeechRecognizer.ERROR_CLIENT ||
              error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED ||
              error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ||
              error == SpeechRecognizer.ERROR_SERVER ||
              error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS
          val emptyResult =
            error == SpeechRecognizer.ERROR_NO_MATCH ||
              error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
          if (fatalOnDevice) {
            onDeviceSttBlocked = true
            onDeviceConsecutiveNoMatch = 0
            Log.i("KallieVoiceMetrics", "onDeviceSttBlocked=true fatalError=$error")
            destroySpeechRecognizerOnMain()
          } else if (emptyResult) {
            onDeviceConsecutiveNoMatch++
            if (onDeviceConsecutiveNoMatch >= 2) {
              onDeviceSttBlocked = true
              onDeviceConsecutiveNoMatch = 0
              Log.i("KallieVoiceMetrics", "onDeviceSttBlocked=true consecutiveEmptyErrors=2")
              destroySpeechRecognizerOnMain()
            }
          }
        }
        val map = Arguments.createMap().apply {
          putInt("code", error)
          putString("message", speechErrorMessage(error))
        }
        emitEvent("KallieSpeechError", map)
      }

      override fun onResults(results: Bundle?) {
        if (speechRecognizer !== recognizer) return
        onDeviceConsecutiveNoMatch = 0
        val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        val text = matches?.firstOrNull()?.trim() ?: ""
        val alts = Arguments.createArray()
        matches?.forEach { m ->
          val clean = m.trim()
          if (clean.isNotEmpty()) alts.pushString(clean)
        }
        val map = Arguments.createMap().apply {
          putString("text", text)
          putArray("alternatives", alts)
        }
        emitEvent("KallieSpeechResult", map)
      }

      override fun onPartialResults(partialResults: Bundle?) {
        if (speechRecognizer !== recognizer) return
        val matches = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        val text = matches?.firstOrNull()?.trim() ?: ""
        if (text.isNotEmpty()) {
          onDeviceConsecutiveNoMatch = 0
          val map = Arguments.createMap().apply { putString("text", text) }
          emitEvent("KallieSpeechPartial", map)
        }
      }

      override fun onEvent(eventType: Int, params: Bundle?) {}
    })

    speechRecognizer = recognizer
    return recognizer
  }

  private fun startSpeechListeningInternal(
    localeTag: String?,
    languageMode: String,
    silenceMs: Int,
    preferOnDevice: Boolean,
    biasingStrings: ArrayList<String>?,
    promise: Promise
  ) {
    if (ContextCompat.checkSelfPermission(reactContext, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      promise.reject("E_MIC_PERMISSION", "Microphone permission is required.")
      return
    }

    mainHandler.post {
      try {
        val hasOnDevice = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          SpeechRecognizer.isOnDeviceRecognitionAvailable(reactContext)
        if (!hasOnDevice && !SpeechRecognizer.isRecognitionAvailable(reactContext)) {
          promise.reject("E_STT_UNAVAILABLE", "Android SpeechRecognizer is unavailable on this device.")
          return@post
        }

        // Pre-warm TTS while listening so first spoken sentence starts with zero init delay
        ensureTtsOnMain()

        val useOnDevice = preferOnDevice && hasOnDevice && !onDeviceSttBlocked
        val recognizer = createWarmSpeechRecognizerOnMain(useOnDevice)

        val defaultLocale = when (languageMode.lowercase()) {
          "fil", "fil-ph", "taglish" -> "fil-PH"
          "en-us" -> "en-US"
          else -> "en-PH"
        }
        val tag = if (localeTag.isNullOrBlank()) defaultLocale else localeTag
        val completeSilence = silenceMs.toLong()
        val possiblyCompleteSilence = (silenceMs * 78L) / 100L

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag)
          putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
          putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
          putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, completeSilence)
          putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, possiblyCompleteSilence)

          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_LATENCY)
            if (!biasingStrings.isNullOrEmpty()) {
              putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, biasingStrings)
            }
          }
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            if (languageMode.equals("auto", ignoreCase = true) || languageMode.equals("taglish", ignoreCase = true)) {
              putExtra(RecognizerIntent.EXTRA_ENABLE_LANGUAGE_DETECTION, true)
              putStringArrayListExtra(
                RecognizerIntent.EXTRA_LANGUAGE_DETECTION_ALLOWED_LANGUAGES,
                arrayListOf("en-PH", "en-US", "fil-PH")
              )
            }
          }
        }

        recognizer.startListening(intent)
        promise.resolve(true)
      } catch (t: Throwable) {
        destroySpeechRecognizerOnMain()
        promise.reject("E_STT_START", t.message ?: "Failed to start speech recognition", t)
      }
    }
  }

  @ReactMethod
  fun stopSpeechListening() {
    mainHandler.post {
      try {
        speechRecognizer?.stopListening()
        speechRecognizer?.cancel()
      } catch (_: Throwable) {
        destroySpeechRecognizerOnMain()
      }
    }
  }

  private fun destroySpeechRecognizerOnMain() {
    val old = speechRecognizer
    speechRecognizer = null
    speechRecognizerIsOnDevice = false
    try {
      old?.stopListening()
      old?.cancel()
      old?.destroy()
    } catch (_: Throwable) {
      // Ignore teardown race
    }
  }

  private fun speechErrorMessage(code: Int): String = when (code) {
    SpeechRecognizer.ERROR_AUDIO -> "Audio recording error"
    SpeechRecognizer.ERROR_CLIENT -> "Speech client error"
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission required"
    SpeechRecognizer.ERROR_NETWORK -> "Network error during speech recognition"
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech recognition network timeout"
    SpeechRecognizer.ERROR_NO_MATCH -> "No speech recognized"
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Speech recognizer busy"
    SpeechRecognizer.ERROR_SERVER -> "Speech recognition server error"
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech detected"
    else -> "Speech recognition error ($code)"
  }

  private fun drainPendingTtsAsDoneOnMain() {
    while (true) {
      val item = pendingTts.poll() ?: break
      val map = Arguments.createMap().apply { putString("utteranceId", item.second) }
      emitEvent("KallieTtsDone", map)
    }
  }

  private fun ensureTtsOnMain() {
    if (ttsEngine != null) return
    ttsReady.set(false)
    val engine = TextToSpeech(reactContext) { status ->
      if (status == TextToSpeech.SUCCESS) {
        // Scan installed TTS voices off the Main UI Thread so UI never drops frames
        audioExecutor.execute {
          val active = ttsEngine
          val bestVoice = if (active != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            try {
              active.voices
                ?.filter {
                  it.locale.language == "en" &&
                    !it.isNetworkConnectionRequired &&
                    it.quality >= android.speech.tts.Voice.QUALITY_NORMAL
                }
                ?.sortedByDescending { it.quality }
                ?.firstOrNull()
            } catch (_: Throwable) {
              null
            }
          } else {
            null
          }
          mainHandler.post {
            try {
              val current = ttsEngine ?: return@post
              current.language = Locale.US
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                current.setAudioAttributes(
                  AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
                )
                if (bestVoice != null) {
                  current.voice = bestVoice
                }
              }
              current.setSpeechRate(1.04f)
              current.setPitch(1.02f)
              current.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                  val map = Arguments.createMap().apply { putString("utteranceId", utteranceId ?: "") }
                  emitEvent("KallieTtsStart", map)
                }

                override fun onDone(utteranceId: String?) {
                  val map = Arguments.createMap().apply { putString("utteranceId", utteranceId ?: "") }
                  emitEvent("KallieTtsDone", map)
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                  val map = Arguments.createMap().apply { putString("utteranceId", utteranceId ?: "") }
                  emitEvent("KallieTtsDone", map)
                }

                override fun onError(utteranceId: String?, errorCode: Int) {
                  val map = Arguments.createMap().apply { putString("utteranceId", utteranceId ?: "") }
                  emitEvent("KallieTtsDone", map)
                }

                override fun onStop(utteranceId: String?, interrupted: Boolean) {
                  val map = Arguments.createMap().apply { putString("utteranceId", utteranceId ?: "") }
                  emitEvent("KallieTtsDone", map)
                }
              })
              ttsReady.set(true)
              flushPendingTtsOnMain()
            } catch (_: Throwable) {
              failPendingTtsOnMain()
            }
          }
        }
      } else {
        mainHandler.post {
          failPendingTtsOnMain()
        }
      }
    }
    ttsEngine = engine
  }

  private fun failPendingTtsOnMain() {
    ttsReady.set(false)
    try { ttsEngine?.shutdown() } catch (_: Throwable) {}
    ttsEngine = null
    drainPendingTtsAsDoneOnMain()
  }

  private fun flushPendingTtsOnMain() {
    val engine = ttsEngine ?: return
    if (!ttsReady.get()) return
    while (true) {
      val item = pendingTts.poll() ?: break
      val mode = if (item.third) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
      engine.speak(item.first, mode, null, item.second)
    }
  }

  @ReactMethod
  fun speakText(text: String, utteranceId: String, flush: Boolean, promise: Promise) {
    val cleaned = text.trim()
    if (cleaned.isEmpty()) {
      promise.resolve(false)
      return
    }
    mainHandler.post {
      try {
        ensureTtsOnMain()
        if (flush) {
          drainPendingTtsAsDoneOnMain()
        }
        if (ttsReady.get() && ttsEngine != null) {
          val mode = if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
          ttsEngine?.speak(cleaned, mode, null, utteranceId)
        } else {
          pendingTts.offer(Triple(cleaned, utteranceId, flush))
        }
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("E_TTS_SPEAK", t.message ?: "Failed to speak text", t)
      }
    }
  }

  @ReactMethod
  fun stopSpeaking() {
    mainHandler.post {
      drainPendingTtsAsDoneOnMain()
      try {
        ttsEngine?.stop()
      } catch (_: Throwable) {
        // Ignore stop race
      }
    }
  }

  private fun stopInternalLocked() {
    running.set(false)
    muted.set(false)
    uplinkStreaming.set(true)
    capturePausedForStt.set(false)
    micSilenced.set(false)
    sessionToken.incrementAndGet()
    mainHandler.removeCallbacksAndMessages(handlerToken)
    playbackGen.incrementAndGet()
    playbackQueue.clear()
    playbackActive = false
    trackPlaying = false
    lastPlaybackWriteMs = 0L
    lastPlaybackRms = 0.0
    lastSpeechEndMs = 0L
    lastMetricsLogMs = 0L
    totalPlaybackFramesWritten = 0L
    focusRetryCount = 0

    // 1. Stop recording first so blocking record.read() unblocks cleanly
    try {
      audioRecord?.let { rec ->
        if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
          rec.stop()
        }
      }
    } catch (_: Throwable) {}

    val cap = captureThread
    val play = playbackThread
    captureThread = null
    playbackThread = null

    try { cap?.interrupt() } catch (_: Throwable) {}
    try { play?.interrupt() } catch (_: Throwable) {}

    // 2. Join threads before releasing native AudioRecord/AudioTrack/RNNoise handles
    try { cap?.join(350) } catch (_: Throwable) {}
    try { play?.join(350) } catch (_: Throwable) {}

    try { rnnoiseEngine?.close() } catch (_: Throwable) {}
    rnnoiseEngine = null
    try { aec?.release() } catch (_: Throwable) {}
    try { ns?.release() } catch (_: Throwable) {}
    try { agc?.release() } catch (_: Throwable) {}
    aec = null
    ns = null
    agc = null

    try { audioRecord?.release() } catch (_: Throwable) {}
    audioRecord = null

    synchronized(trackLock) {
      try {
        audioTrack?.let { track ->
          if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
            track.pause()
            track.flush()
          }
          track.release()
        }
      } catch (_: Throwable) {}
      audioTrack = null
    }

    if (!voiceRouteActive.get()) {
      releaseAudioFocusAndRoute()
    }
  }

  override fun invalidate() {
    realtimeTransport.shutdown()
    synchronized(sessionLock) {
      voiceRouteActive.set(false)
      stopInternalLocked()
    }
    mainHandler.post {
      destroySpeechRecognizerOnMain()
      drainPendingTtsAsDoneOnMain()
      try {
        ttsEngine?.stop()
        ttsEngine?.shutdown()
      } catch (_: Throwable) {}
      ttsEngine = null
      ttsReady.set(false)
    }
    super.invalidate()
  }
}

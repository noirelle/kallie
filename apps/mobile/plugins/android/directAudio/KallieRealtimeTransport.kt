package com.kallie.app

import android.os.SystemClock
import android.util.Base64
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native Kotlin OkHttp WebSocket data-plane transport for Gemini Live and OpenAI Realtime.
 *
 * Latency & smoothness highlights:
 * - Dedicated non-blocking `kallie-ws-uplink` thread decouples `AudioRecord` capture from
 *   Base64 encoding, JSON framing, and OkHttp write locks (drops oldest if queue backs up).
 * - Downlink audio is decoded straight into `AudioTrack` in Kotlin; BOTH Gemini and OpenAI
 *   notify JS at most ONCE per AI response turn (eliminating 30 Hz JS bridge wakeups).
 * - Built-in 20-second OkHttp ping keepalive survives carrier & OEM NAT timeouts.
 */
class KallieRealtimeTransport(
  private val onDownlinkPcm: (ByteArray) -> Unit,
  private val onNativeBargeIn: () -> Unit,
  private val onOpen: (sessionId: String) -> Unit,
  private val onControlMessage: (sessionId: String, jsonText: String) -> Unit,
  private val onError: (sessionId: String, message: String) -> Unit,
  private val onClosed: (sessionId: String, code: Int, reason: String) -> Unit,
  private val getSpeechEndMs: () -> Long = { 0L }
) {
  private data class UplinkFrame(
    val pcm: ByteArray,
    val length: Int,
    val sampleRate: Int,
    val isAudioStreamEnd: Boolean = false
  )

  private val client: OkHttpClient = OkHttpClient.Builder()
    .pingInterval(20, TimeUnit.SECONDS)
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .writeTimeout(10, TimeUnit.SECONDS)
    .build()

  private val lock = Any()
  @Volatile private var activeSocket: WebSocket? = null
  @Volatile private var activeSessionId: String? = null
  @Volatile private var activeProtocol: String = ""
  @Volatile private var socketReady: Boolean = false
  @Volatile private var transportRunning: Boolean = true
  private val openAiAudioNotified = AtomicBoolean(false)
  private val geminiAudioNotified = AtomicBoolean(false)
  private val turnTranscriptLogged = AtomicBoolean(false)
  private val turnThoughtLogged = AtomicBoolean(false)
  private val turnFirstAudioLogged = AtomicBoolean(false)

  // Bounded 10-frame (~200ms) uplink queue so AudioRecord captureThread never stalls on network I/O
  private val uplinkQueue = ArrayBlockingQueue<UplinkFrame>(10)
  private val uplinkThread: Thread = Thread({
    while (transportRunning) {
      val frame = try {
        uplinkQueue.poll(100, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        break
      } ?: continue
      if (frame.isAudioStreamEnd) {
        sendGeminiAudioStreamEndNow()
      } else {
        val b64 = Base64.encodeToString(frame.pcm, 0, frame.length, Base64.NO_WRAP)
        sendUplinkPcmBase64(b64, frame.sampleRate)
      }
    }
  }, "kallie-ws-uplink").apply {
    isDaemon = true
    start()
  }

  val isConnected: Boolean
    get() = socketReady && activeSocket != null

  val isGemini: Boolean
    get() = isConnected && activeProtocol == "gemini"

  private fun deltaFromSpeechEnd(): Long {
    val end = getSpeechEndMs()
    return if (end > 0L) SystemClock.elapsedRealtime() - end else -1L
  }

  private fun resetTurnTelemetry() {
    turnTranscriptLogged.set(false)
    turnThoughtLogged.set(false)
    turnFirstAudioLogged.set(false)
  }

  fun connect(
    sessionId: String,
    protocol: String,
    url: String,
    headers: Map<String, String>
  ) {
    close(null)
    val reqBuilder = Request.Builder().url(url)
    for ((k, v) in headers) {
      reqBuilder.addHeader(k, v)
    }

    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        synchronized(lock) {
          if (activeSocket !== webSocket || activeSessionId != sessionId) {
            try { webSocket.close(1000, "stale") } catch (_: Throwable) {}
            return
          }
          socketReady = true
          openAiAudioNotified.set(false)
          geminiAudioNotified.set(false)
          resetTurnTelemetry()
        }
        Log.i("KallieVoiceMetrics", "wsOpen protocol=$protocol")
        onOpen(sessionId)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (activeSocket !== webSocket || activeSessionId != sessionId) return
        handleIncomingMessage(sessionId, protocol, text)
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (activeSocket !== webSocket || activeSessionId != sessionId) return
        handleIncomingMessage(sessionId, protocol, bytes.utf8())
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        val isCurrent = synchronized(lock) {
          if (activeSocket !== webSocket || activeSessionId != sessionId) {
            false
          } else {
            activeSocket = null
            activeSessionId = null
            socketReady = false
            true
          }
        }
        if (isCurrent) {
          uplinkQueue.clear()
          val msg = response?.message?.takeIf { it.isNotBlank() } ?: t.message ?: "WebSocket connection failed"
          Log.i("KallieVoiceMetrics", "wsFailure protocol=$protocol msg=$msg")
          onError(sessionId, msg)
          onClosed(sessionId, 1006, msg)
        }
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        try { webSocket.close(code, reason) } catch (_: Throwable) {}
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        val isCurrent = synchronized(lock) {
          if (activeSocket !== webSocket || activeSessionId != sessionId) {
            false
          } else {
            activeSocket = null
            activeSessionId = null
            socketReady = false
            true
          }
        }
        if (isCurrent) {
          uplinkQueue.clear()
          Log.i("KallieVoiceMetrics", "wsClosed protocol=$protocol code=$code reason=$reason")
          onClosed(sessionId, code, reason)
        }
      }
    }

    synchronized(lock) {
      activeSessionId = sessionId
      activeProtocol = protocol.lowercase()
      socketReady = false
      openAiAudioNotified.set(false)
      geminiAudioNotified.set(false)
      uplinkQueue.clear()
      activeSocket = client.newWebSocket(reqBuilder.build(), listener)
    }
  }

  fun sendControlJson(sessionId: String, json: String): Boolean {
    val ws = synchronized(lock) {
      if (activeSessionId == sessionId) activeSocket else null
    } ?: return false
    return try {
      ws.send(json)
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Non-blocking handoff from `captureThread` to `kallie-ws-uplink`.
   * Never blocks `AudioRecord.read()` on Base64 or OkHttp write locks.
   */
  fun enqueueUplinkPcm(pcm: ByteArray, length: Int, sampleRate: Int) {
    if (!socketReady || activeSocket == null || length <= 0) return
    val copy = ByteArray(length)
    System.arraycopy(pcm, 0, copy, 0, length)
    val frame = UplinkFrame(copy, length, sampleRate)
    if (!uplinkQueue.offer(frame)) {
      uplinkQueue.poll()
      uplinkQueue.offer(frame)
    }
  }

  /**
   * Enqueues Gemini Live `audioStreamEnd: true` strictly AFTER preceding trailing PCM frames
   * so server VAD flushes immediately and stops consuming idle silence tokens.
   */
  fun sendGeminiAudioStreamEnd() {
    if (!socketReady || activeSocket == null || activeProtocol != "gemini") return
    val marker = UplinkFrame(ByteArray(0), 0, 0, isAudioStreamEnd = true)
    if (!uplinkQueue.offer(marker)) {
      uplinkQueue.poll()
      uplinkQueue.offer(marker)
    }
  }

  private fun sendGeminiAudioStreamEndNow(): Boolean {
    val ws = activeSocket ?: return false
    if (!socketReady || activeProtocol != "gemini") return false
    resetTurnTelemetry()
    Log.i("KallieVoiceMetrics", "wsAudioStreamEnd deltaMs=${deltaFromSpeechEnd()} wsQueueBytes=${ws.queueSize()}")
    return try {
      ws.send("""{"realtimeInput":{"audioStreamEnd":true}}""")
    } catch (_: Throwable) {
      false
    }
  }

  fun sendUplinkPcmBase64(base64Pcm: String, sampleRate: Int): Boolean {
    val ws = activeSocket ?: return false
    if (!socketReady) return false
    // Drop audio frame safely if OkHttp write queue backs up (> 256 KB) to prevent latency snowball
    if (ws.queueSize() > 262_144L) return false

    val payload = when (activeProtocol) {
      "gemini" ->
        """{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=$sampleRate","data":"$base64Pcm"}}}"""
      "openai" ->
        """{"type":"input_audio_buffer.append","audio":"$base64Pcm"}"""
      else -> return false
    }
    return try {
      ws.send(payload)
    } catch (_: Throwable) {
      false
    }
  }

  fun close(sessionId: String?) {
    val toClose = synchronized(lock) {
      if (sessionId != null && activeSessionId != sessionId) {
        null
      } else {
        val ws = activeSocket
        activeSocket = null
        activeSessionId = null
        activeProtocol = ""
        socketReady = false
        openAiAudioNotified.set(false)
        geminiAudioNotified.set(false)
        resetTurnTelemetry()
        ws
      }
    }
    uplinkQueue.clear()
    try {
      toClose?.close(1000, "closed")
    } catch (_: Throwable) {
      // Ignore close race
    }
  }

  fun shutdown() {
    transportRunning = false
    close(null)
    try { uplinkThread.interrupt() } catch (_: Throwable) {}
    try {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    } catch (_: Throwable) {
      // Ignore teardown error
    }
  }

  private fun handleIncomingMessage(sessionId: String, protocol: String, rawJson: String) {
    try {
      if (protocol.equals("openai", ignoreCase = true)) {
        handleOpenAiIncoming(sessionId, rawJson)
      } else {
        handleGeminiIncoming(sessionId, rawJson)
      }
    } catch (_: Throwable) {
      onControlMessage(sessionId, rawJson)
    }
  }

  private fun handleOpenAiIncoming(sessionId: String, rawJson: String) {
    if (rawJson.contains("\"response.audio.delta\"") || rawJson.contains("\"response.output_audio.delta\"")) {
      val obj = JSONObject(rawJson)
      val type = obj.optString("type")
      if (type == "response.audio.delta" || type == "response.output_audio.delta") {
        val delta = obj.optString("delta")
        if (delta.isNotEmpty()) {
          val pcm = Base64.decode(delta, Base64.DEFAULT)
          if (pcm.isNotEmpty()) {
            if (turnFirstAudioLogged.compareAndSet(false, true)) {
              Log.i("KallieVoiceMetrics", "wsEvent=firstAudio protocol=openai deltaMs=${deltaFromSpeechEnd()}")
            }
            onDownlinkPcm(pcm)
            if (openAiAudioNotified.compareAndSet(false, true)) {
              onControlMessage(sessionId, """{"type":"kallie.native_audio_started"}""")
            }
          }
        }
        return
      }
    }

    if (rawJson.contains("\"input_audio_buffer.speech_started\"")) {
      openAiAudioNotified.set(false)
      resetTurnTelemetry()
      onNativeBargeIn()
    } else if (rawJson.contains("\"response.done\"") || rawJson.contains("\"response.cancelled\"")) {
      openAiAudioNotified.set(false)
      resetTurnTelemetry()
    }

    onControlMessage(sessionId, rawJson)
  }

  private fun handleGeminiIncoming(sessionId: String, rawJson: String) {
    if (rawJson.contains("\"setupComplete\"")) {
      Log.i("KallieVoiceMetrics", "wsEvent=setupComplete protocol=gemini")
    }
    if (rawJson.contains("\"toolCall\"")) {
      Log.i("KallieVoiceMetrics", "wsEvent=toolCall protocol=gemini deltaMs=${deltaFromSpeechEnd()}")
    }
    if (rawJson.contains("\"inputTranscription\"") && turnTranscriptLogged.compareAndSet(false, true)) {
      Log.i("KallieVoiceMetrics", "wsEvent=inputTranscript protocol=gemini deltaMs=${deltaFromSpeechEnd()}")
    }
    if (rawJson.contains("\"thought\":true") && turnThoughtLogged.compareAndSet(false, true)) {
      Log.i("KallieVoiceMetrics", "wsEvent=thought protocol=gemini deltaMs=${deltaFromSpeechEnd()}")
    }

    if (!rawJson.contains("\"inlineData\"") && !rawJson.contains("\"interrupted\"") && !rawJson.contains("\"turnComplete\"")) {
      onControlMessage(sessionId, rawJson)
      return
    }

    val obj = JSONObject(rawJson)
    val sc = obj.optJSONObject("serverContent")
    if (sc == null) {
      onControlMessage(sessionId, rawJson)
      return
    }

    if (sc.optBoolean("interrupted", false)) {
      geminiAudioNotified.set(false)
      resetTurnTelemetry()
      Log.i("KallieVoiceMetrics", "wsEvent=interrupted protocol=gemini")
      onNativeBargeIn()
    }
    if (sc.optBoolean("turnComplete", false)) {
      geminiAudioNotified.set(false)
      resetTurnTelemetry()
      Log.i("KallieVoiceMetrics", "wsEvent=turnComplete protocol=gemini")
    }

    var playedAudio = false
    val modelTurn = sc.optJSONObject("modelTurn")
    val parts = modelTurn?.optJSONArray("parts")
    if (parts != null) {
      for (i in 0 until parts.length()) {
        val part = parts.optJSONObject(i) ?: continue
        val inline = part.optJSONObject("inlineData") ?: continue
        val data = inline.optString("data")
        if (data.isNotEmpty()) {
          val pcm = Base64.decode(data, Base64.DEFAULT)
          if (pcm.isNotEmpty()) {
            if (turnFirstAudioLogged.compareAndSet(false, true)) {
              Log.i("KallieVoiceMetrics", "wsEvent=firstAudio protocol=gemini deltaMs=${deltaFromSpeechEnd()} bytes=${pcm.size}")
            }
            onDownlinkPcm(pcm)
            playedAudio = true
          }
          inline.put("data", "")
        }
      }
    }

    if (playedAudio) {
      sc.put("_nativeAudioPlayed", true)
    }

    val hasControlFields =
      sc.has("interrupted") ||
      sc.has("turnComplete") ||
      sc.has("inputTranscription") ||
      sc.has("outputTranscription") ||
      obj.has("toolCall") ||
      obj.has("toolCallCancellation") ||
      obj.has("setupComplete")

    if (hasControlFields) {
      if (playedAudio) {
        geminiAudioNotified.set(true)
      }
      onControlMessage(sessionId, obj.toString())
    } else if (playedAudio && geminiAudioNotified.compareAndSet(false, true)) {
      // Notify JS at most ONCE per Gemini audio turn (eliminates 30 Hz bridge wakeups)
      onControlMessage(sessionId, """{"serverContent":{"_nativeAudioPlayed":true}}""")
    }
  }
}

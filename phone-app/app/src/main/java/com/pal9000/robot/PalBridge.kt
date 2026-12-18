package com.pal9000.robot

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.PixelFormat
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * Native bridge for the Loona WebView.
 *
 * JS contract:
 *   PalBridge.call(requestId, method, payloadJson)
 *     → window.__palResult(requestId, ok, resultJson)
 *   push events:
 *     → window.__palEvent(name, eventJson)
 *
 * Methods: http, listen, stopListen, speak, stopSpeak, reminder, alarm,
 * timer, cancel, torch, brightness, volume, apps, openApp, settings,
 * status, battery, vibrate.
 */
internal val seq = AtomicInteger(0)

class PalBridge(private val ctx: Context, private val emit: (String) -> Unit) : BridgeHost {
    override val hostCtx: Context get() = ctx
    private val haBridge = HaBridge(this)
    override val scheduleBridge: ScheduleBridge = ScheduleBridge(this)
    private val bargeInListener = BargeInListener(this)

    private fun bargein(requestId: String, p: JSONObject) {
        val threshold = p.optInt("threshold", BargeInListener.DEFAULT_THRESHOLD).coerceAtLeast(1)
        if (p.optBoolean("on", true)) bargeInListener.start(threshold) else bargeInListener.stop()
        resolve(requestId, true, JSONObject().put("active", bargeInListener.active).toString())
    }

    companion object {
        private const val TAG = "PAL9000"

        /** The frozen set of method names that reach the JS bridge via `call`.
         *  Asserted by DispatchRoutesTest; routes below must cover exactly this set. */
        internal val ROUTED_METHODS: Set<String> = setOf(
            "apps", "appsWithAccess", "automation", "battery", "brightness", "callLog",
            "cancel", "clearDiag", "clipboard", "command", "diag", "dial", "display", "eval",
            "foreground", "ha", "http", "listen", "media", "navigate", "notify", "openApp",
            "openSetup", "panel", "reminder", "alarm", "timer", "search", "setAppAccess",
            "settings", "setup", "speak", "status", "sttState", "stopListen", "stopSpeak",
            "stream", "torch", "transcribe", "url", "vibrate", "volume", "voice", "voices",
            "youtube", "spotify", "timerList", "timerCancel", "bargein", "snooze", "stopAlert"
        )

        /** Home Assistant domains voice/panel commands may call. Deliberately
         *  excludes homeassistant (restart), shell_command, python_script,
         *  hassio, recorder and the other admin surfaces. */
        const val EXTRA_ID = "id"
        const val EXTRA_KIND = "kind"       // reminder | alarm | timer
        const val EXTRA_TITLE = "title"
        const val ITEM_PREFIX = "pal."
    }

    override val mainHandler = Handler(Looper.getMainLooper())
    override val io = Executors.newCachedThreadPool()

    private var speech: SpeechRecognizer? = null
    private var listenMode = "off"           // off | once | loop | conversation | whisper
    @Volatile private var lang = "en-US"     // BCP-47 tag for STT + TTS
    private var onDeviceOnly = true          // keep audio on the phone
    private var recognizerOnDevice = false

    // Whisper on the LAN (Wyoming protocol — the TrueNAS/Home-Assistant
    // whisper add-on). Audio goes nowhere else; empty url disables it.
    @Volatile private var whisperUrl = ""
    private var whisperOn = true
    // Configurable Whisper endpointing (ms), set via the `voice` bridge method.
    private var whisperNoSpeechMs = 2000L
    private var whisperEndMs = 450L
    private var capturing = false
    @Volatile private var recordRef: AudioRecord? = null
    private var captureThread: Thread? = null
    // Bumped on every listen/stop so a queued auto-restart can't resurrect a
    // session that was already replaced (that race killed the wake loop).
    @Volatile private var listenToken = 0L

    private var tts: TextToSpeech? = null
    private var ttsReady = false
    @Volatile private var ttsLocaleOk = false
    private var ttsInitAttempts = 0
    private var ttsQueue: MutableList<Pair<String, String>> = mutableListOf()

    /** Media session bridge — Spotify, YouTube Music, or any active session;
     * falls back to media key events when no session is available. */
    override val mediaSessionBridge: MediaSessionBridge = MediaSessionBridge(ctx)

    /** App-control automation layer: launch, tap, type, scroll, multi-step tasks. */
    private val mediaBridge = MediaBridge(this)
    private val notifyBridge = NotifyBridge(this)
    private val deviceBridge = DeviceBridge(this)
    override val autoBridge: AutoBridge = AutoBridge(this)

    // ── app access control (user-picked allow list for app control) ──
    fun setAppAccessEnabled(pkg: String, enabled: Boolean) {
        deviceBridge.setAppAccessEnabled(pkg, enabled)
    }

    /** All launcher apps with their access status (delegates to DeviceBridge). */
    fun appsWithAccessJson(): String = deviceBridge.appsWithAccessJson()

    /* ═══════════ entry point from JS ═══════════ */

 private val routes: Map<String, (String, JSONObject) -> Unit> = mapOf(
        "http" to { id, p -> http(id, p) },
        "stream" to { id, p -> stream(id, p) },
        "listen" to { id, p -> listen(id, p) },
        "stopListen" to { id, p -> stopListen(); resolve(id, true, "{}") },
        "speak" to { id, p -> speak(id, p) },
        "voice" to { id, p -> voice(id, p) },
        "voices" to { id, p -> voices(id, p) },
        "transcribe" to { id, p -> transcribe(id, p) },
        "display" to { id, p -> display(id, p) },
        "panel" to { id, p -> resolve(id, true, JSONObject().put("url", panelUrl).put("running", panelUrl.isNotBlank()).put("token", panelToken).toString()) },
        "eval" to { id, p -> val r = evalInPage(p.optString("js", "")); resolve(id, r != null, JSONObject().put("result", r ?: "").toString()) },
        "stopSpeak" to { id, p -> stopSpeak(); resolve(id, true, "{}") },
        "sttState" to { id, p -> resolve(id, true, JSONObject().put("mode", listenMode).put("recognizer", speech != null).put("callbacksAgo", System.currentTimeMillis() - lastCallbackAt).put("media", externalMediaPlaying()).put("micBusy", looksMicStarved()).put("turn", capturing).toString()) },
        "reminder" to { id, p -> scheduleBridge.schedule(id, "reminder", p) },
        "alarm" to { id, p -> scheduleBridge.schedule(id, "alarm", p) },
        "timer" to { id, p -> scheduleBridge.schedule(id, "timer", p) },
        "timerList" to { id, p -> scheduleBridge.timerList(id) },
        "timerCancel" to { id, p -> scheduleBridge.timerCancel(id, p) },
        "snooze" to { id, p -> scheduleBridge.snooze(id, p) },
        "stopAlert" to { id, _ -> scheduleBridge.stopAlert(id) },
        "bargein" to { id, p -> bargein(id, p) },
        "cancel" to { id, p -> scheduleBridge.cancel(id, p) },
        "torch" to { id, p -> deviceBridge.torch(id, p) },
        "brightness" to { id, p -> deviceBridge.brightness(id, p) },
        "volume" to { id, p -> deviceBridge.volume(id, p) },
        "apps" to { id, p -> resolve(id, true, deviceBridge.appsWithAccessJson()) },
        "appsWithAccess" to { id, p -> resolve(id, true, deviceBridge.appsWithAccessJson()) },
        "setAppAccess" to { id, p -> val pkg = p.optString("pkg", ""); val enabled = p.optBoolean("enabled", true); deviceBridge.setAppAccessEnabled(pkg, enabled); resolve(id, true, JSONObject().put("ok", true).put("pkg", pkg).put("enabled", enabled).toString()) },
        "openApp" to { id, p -> deviceBridge.openApp(id, p) },
        "settings" to { id, p -> deviceBridge.openSettings(id, p) },
        "dial" to { id, p -> deviceBridge.dial(id, p) },
        "url" to { id, p -> deviceBridge.openUrl(id, p) },
        "search" to { id, p -> deviceBridge.search(id, p) },
        "youtube" to { id, p -> mediaBridge.youtube(id, p) },
        "spotify" to { id, p -> mediaBridge.spotify(id, p) },
        "navigate" to { id, p -> deviceBridge.navigate(id, p) },
        "media" to { id, p -> mediaBridge.media(id, p) },
        "ha" to { id, p -> haBridge.ha(id, p) },
        "automation" to { id, p -> autoBridge.automation(id, p) },
        "notify" to { id, p -> notifyBridge.notify(id, p) },
        "callLog" to { id, p -> deviceBridge.callLogJson() },
        "status" to { id, p -> deviceBridge.statusJson() },
        "setup" to { id, p -> deviceBridge.setupJson() },
        "diag" to { id, p -> resolve(id, true, JSONObject().put("lines", JSONArray(Diag.dump())).toString()) },
        "clearDiag" to { id, p -> Diag.clear(); resolve(id, true, "{}") },
        "clipboard" to { id, p -> try { val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager; cm.setPrimaryClip(android.content.ClipData.newPlainText("Loona diagnostics", p.optString("text", ""))); resolve(id, true, "{}") } catch (e: Exception) { resolve(id, false, err(e.message ?: "clipboard failed")) } },
        "openSetup" to { id, p -> deviceBridge.openSetupSettings(id) },
        "foreground" to { id, p -> try { val i = Intent(ctx, com.pal9000.robot.MainActivity::class.java).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP) }; ctx.startActivity(i); resolve(id, true, "{}") } catch (e: Exception) { resolve(id, false, err(e.message ?: "foreground failed")) } },
        "command" to { id, p -> val text = p.optString("text", "").trim(); if (text.isBlank()) resolve(id, false, err("empty command")) else { evalInPage("(function(){try{handleUtterance(${JSONObject.quote(text)});return 'ok';}catch(e){return 'err: '+e}})()"); resolve(id, true, JSONObject().put("dispatched", text).toString()) } },
        "battery" to { id, p -> resolve(id, true, batteryJson()) },
        "vibrate" to { id, p -> deviceBridge.vibrate(p.optLong("ms", 60)); resolve(id, true, "{}") },
    )

    @JavascriptInterface
    fun call(requestId: String, method: String, payloadJson: String) {
        try {
            val payload = if (payloadJson.isBlank()) JSONObject() else JSONObject(payloadJson)
            routes[method]?.invoke(requestId, payload)
                ?: resolve(requestId, false, err("unknown method $method"))
        } catch (e: Exception) {
            Log.e(TAG, "[Bridge] $method failed: $e")
            resolve(requestId, false, err(e.message ?: "exception"))
        }
    }

    override fun resolve(requestId: String, ok: Boolean, json: String) {
        syncWaiters.remove(requestId)?.let { latch ->
            syncResults[requestId] = ok to json
            latch.countDown()
        }
        // Only page-originated calls have a numeric id (Bridge.call uses seq++),
        // so only they have a pending JS promise to settle. Server-side blocking
        // calls (invokeBlocking → "srvN") are answered through the latch above;
        // emitting them to the page would evaluate `window.__palResult(srvN, …)`
        // and throw "ReferenceError: srvN is not defined" on every panel tool tap.
        if (requestId.isNotEmpty() && requestId.all { it.isDigit() }) {
            emit("window.__palResult && window.__palResult($requestId, ${if (ok) "true" else "false"}, ${jsonForJs(json)});")
        }
    }

    /* ═══════════ synchronous access for the on-phone web panel ═══════════ */

    private val syncWaiters = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.CountDownLatch>()
    private val syncResults = java.util.concurrent.ConcurrentHashMap<String, Pair<Boolean, String>>()

    /** Run a bridge method from a server thread and wait for its answer. */
    fun invokeBlocking(method: String, payloadJson: String, timeoutMs: Long): Pair<Boolean, String> {
        val id = "srv" + seq.incrementAndGet()
        val latch = java.util.concurrent.CountDownLatch(1)
        syncWaiters[id] = latch
        call(id, method, payloadJson)
        val answered = latch.await(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
        syncWaiters.remove(id)
        return syncResults.remove(id)
            ?: (false to JSONObject().put("error", if (answered) "no result" else "timeout").toString())
    }

    /** Set by MainActivity: evaluate JS in the page and return its result. */
    @Volatile var jsEval: ((String, (String?) -> Unit) -> Unit)? = null
    @Volatile var panelUrl: String = ""
    @Volatile var panelToken: String = ""

    fun evalInPage(js: String, timeoutMs: Long = 4000): String? {
        val runner = jsEval ?: return null
        val latch = java.util.concurrent.CountDownLatch(1)
        var result: String? = null
        runner(js) { r -> result = r; latch.countDown() }
        latch.await(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
        return result
    }

    fun statusSnapshot(): String = deviceBridge.statusJson()
    fun batterySnapshot(): String = batteryJson()

    /** Start the TTS engine early so the first spoken answer isn't late. */
    fun warmUp() {
        mainHandler.post { if (tts == null) createTts(null) }
    }

    fun voicesSnapshot(): String = try {
        if (tts == null) {
            mainHandler.post { if (tts == null) createTts(null) }
            JSONObject().put("engine", "starting").put("el", -2).toString()
        } else voicesJson()
    } catch (e: Exception) { "{}" }

    private fun event(name: String, json: JSONObject) {
        // The page parses this as a JSON *string* — passing a bare object
        // literal made every event arrive empty (no STT text, no wake word).
        emit("window.__palEvent && window.__palEvent('$name', ${jsonForJs(json.toString())});")
    }

    override fun emitEvent(name: String, json: JSONObject) {
        event(name, json)
    }

    private fun jsonForJs(json: String): String = JSONObject.quote(json)
    override fun err(msg: String): String = JSONObject().put("error", msg).toString()

    /** Build a JSONObject from a Map. JSONObject(map) is NOT a constructor — calling
     *  JSONObject(it.toString()) parsed Kotlin's Map.toString() and threw
     *  "Expected literal value" on every snapshot/runTask result. */
    private fun mapToJsonObject(m: Map<String, Any?>): JSONObject {
        val o = JSONObject()
        for ((k, v) in m) {
            when (v) {
                is JSONObject -> o.put(k, v)
                is JSONArray -> o.put(k, v)
                is Map<*, *> -> o.put(k, mapToJsonObject(v as Map<String, Any?>))
                is List<*> -> {
                    val arr = JSONArray()
                    v.forEach { arr.put(it?.toString() ?: "") }
                    o.put(k, arr)
                }
                is Number, is Boolean, is String -> o.put(k, v)
                else -> o.put(k, v?.toString() ?: "")
            }
        }
        return o
    }

    /* ═══════════ HTTP (CORS-free Hermes proxy) ═══════════ */

    private fun http(requestId: String, p: JSONObject) {
        io.execute {
            val url = p.optString("url").trim()
            if (url.isBlank()) { resolve(requestId, false, err("no server URL")); return@execute }
            val method = (p.optString("method", "POST")).uppercase(Locale.US)
            var conn: HttpURLConnection? = null
            try {
                conn = URL(url).openConnection() as HttpURLConnection
                conn.requestMethod = method
                conn.connectTimeout = 10_000
                conn.readTimeout = 90_000
                conn.instanceFollowRedirects = false
                val headers = p.optJSONObject("headers")
                if (headers != null) {
                    val it = headers.keys()
                    while (it.hasNext()) {
                        val k = it.next()
                        conn.setRequestProperty(k, headers.optString(k))
                    }
                }
                if (method == "POST" || method == "PUT" || method == "PATCH") {
                    conn.doOutput = true
                    val body = p.optString("body", "")
                    OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { w -> w.write(body) }
                }
                val status = conn.responseCode
                val stream = if (status in 200..399) conn.inputStream else conn.errorStream
                val text = stream?.let { s ->
                    BufferedReader(InputStreamReader(s, Charsets.UTF_8)).readText()
                } ?: ""
                val out = JSONObject().put("status", status).put("body", text)
                resolve(requestId, true, out.toString())
            } catch (e: Exception) {
                Log.e(TAG, "[Bridge] http $url failed: $e")
                resolve(requestId, false, err(e.message ?: "network error"))
            } finally {
                conn?.disconnect()
            }
        }
    }

    /* ═══════════ streaming chat completions (SSE) ═══════════ */

    /**
     * POSTs to an OpenAI-compatible endpoint with "stream": true and pushes
     * each delta to the page as a `hermes` event, so the face can show the
     * agent thinking in real time instead of freezing for 20 seconds.
     */
    private fun stream(requestId: String, p: JSONObject) {
        io.execute {
            val url = p.optString("url")
            val body = p.optString("body", "")
            var conn: HttpURLConnection? = null
            val answer = StringBuilder()
            val reasoning = StringBuilder()
            try {
                conn = URL(url).openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 10_000
                conn.readTimeout = 120_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("Accept", "text/event-stream")
                val headers = p.optJSONObject("headers")
                if (headers != null) {
                    val it = headers.keys()
                    while (it.hasNext()) {
                        val k = it.next()
                        conn.setRequestProperty(k, headers.optString(k))
                    }
                }
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { w -> w.write(body) }

                val status = conn.responseCode
                if (status !in 200..299) {
                    val text = conn.errorStream?.let { s ->
                        BufferedReader(InputStreamReader(s, Charsets.UTF_8)).readText()
                    } ?: ""
                    resolve(requestId, true, JSONObject()
                        .put("status", status).put("body", text).put("text", "").put("reasoning", "").toString())
                    return@execute
                }

                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { r ->
                    val ctype = conn.contentType ?: ""
                    var line = r.readLine()
                    // A server that ignores "stream": true answers with one
                    // JSON body — parsing it line-by-line as SSE yielded an
                    // empty answer with status 200 ("I couldn't reach my brain"
                    // though the connection was fine).
                    if (line != null && !line.trim().startsWith("data:") &&
                        ctype.contains("json", ignoreCase = true)) {
                        val rest = StringBuilder(line)
                        while (r.readLine().also { rest.append('\n').append(it) } != null) { /* keep reading */ }
                        try {
                            val o = JSONObject(rest.toString())
                            val ch = o.optJSONArray("choices")?.optJSONObject(0)
                            val msg = ch?.optJSONObject("message") ?: ch?.optJSONObject("delta")
                            val words = msg?.optString("content", "") ?: ""
                            val think = msg?.optString("reasoning_content", "") ?: ""
                            if (think.isNotEmpty()) { reasoning.append(think); pushChunk(requestId, "reasoning", think) }
                            if (words.isNotEmpty()) { answer.append(words); pushChunk(requestId, "content", words) }
                        } catch (e: Exception) {
                            Log.w(TAG, "[Stream] non-SSE body not JSON: ${e.message}")
                        }
                        line = null
                    }
                    while (line != null) {
                        val l = line.trim()
                        if (l.startsWith("data:")) {
                            val payload = l.substring(5).trim()
                            if (payload.isEmpty() || payload == "[DONE]") {
                                if (payload == "[DONE]") break
                            } else {
                                try {
                                    val o = JSONObject(payload)
                                    val delta = o.optJSONArray("choices")
                                        ?.optJSONObject(0)?.optJSONObject("delta")
                                    val think = delta?.optString("reasoning_content", "") ?: ""
                                    val words = delta?.optString("content", "") ?: ""
                                    if (think.isNotEmpty()) {
                                        reasoning.append(think)
                                        pushChunk(requestId, "reasoning", think)
                                    }
                                    if (words.isNotEmpty()) {
                                        answer.append(words)
                                        pushChunk(requestId, "content", words)
                                    }
                                } catch (e: Exception) { /* keep-alive or junk */ }
                            }
                        }
                        line = r.readLine()
                    }
                }
                Log.d(TAG, "[Stream] done: ${answer.length} chars (thinking ${reasoning.length})")
                resolve(requestId, true, JSONObject()
                    .put("status", status)
                    .put("text", answer.toString())
                    .put("reasoning", reasoning.toString())
                    .toString())
            } catch (e: Exception) {
                Log.e(TAG, "[Stream] $url failed: $e")
                // A partial answer is still worth keeping
                resolve(requestId, true, JSONObject()
                    .put("status", 0)
                    .put("error", e.message ?: "stream error")
                    .put("text", answer.toString())
                    .put("reasoning", reasoning.toString())
                    .toString())
            } finally {
                conn?.disconnect()
            }
        }
    }

    private fun pushChunk(requestId: String, kind: String, delta: String) {
        event("hermes", JSONObject().put("id", requestId).put("kind", kind).put("delta", delta))
    }

    /* ═══════════ speech recognition (STT + wake loop) ═══════════ */

    private fun listen(requestId: String, p: JSONObject) {
        mainHandler.post {
            try {
                val mode = p.optString("mode", "once")
                if (mode == "off") {
                    teardownSpeech()
                    resolve(requestId, true, "{}")
                    return@post
                }
                listenMode = mode
                listenToken++
                // Whisper is an optional LAN add-on. Verify it actually speaks
                // Wyoming before using it: an unresponsive server made every
                // command sound like the phone didn't hear anything (recorded,
                // streamed, then "Read timed out" → no transcript). Fall back to
                // the phone's built-in recognizer when it's down.
                if (mode == "whisper" && whisperOn && whisperReachable()) {
                    // Stop the recognizer without destroying it: it keeps the
                    // microphone input open while it listens, and a second
                    // AudioRecord started on top of it reads near-silence —
                    // which is what produced the old "no speech within 9 s"
                    // and lost the whole sentence. cancel() releases the input
                    // and its ERROR_CLIENT callback is ignored in whisper mode.
                    try { speech?.stopListening() } catch (e: Exception) { /* ignore */ }
                    try { speech?.cancel() } catch (e: Exception) { /* ignore */ }
                    startWhisperCapture(
                        { text: String? ->
                            if (text.isNullOrBlank()) {
                                speechEvent("empty", null, "whisper heard nothing", 0)
                            } else {
                                Log.d(TAG, "[Whisper] final: $text")
                                speechEvent("final", text, null, 0)
                            }
                        },
                        p.optLong("noSpeechMs", whisperNoSpeechMs),
                        p.optLong("endMs", whisperEndMs)
                    )
                    resolve(requestId, true, "{}")
                    return@post
                }
                if (mode == "whisper") listenMode = "conversation"   // whisper disabled
                stopCapture()
                ensureRecognizer()
                // cancel()/destroy() take effect asynchronously: starting again
                // in the same breath yields ERROR_RECOGNIZER_BUSY and silence.
                try { speech?.cancel() } catch (e: Exception) { /* ignore */ }
                startListening(120)
                resolve(requestId, true, "{}")
            } catch (e: Exception) {
                resolve(requestId, false, err(e.message ?: "listen failed"))
            }
        }
    }

    private fun sttOnDeviceAvailable(): Boolean =
        Build.VERSION.SDK_INT >= 33 && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)

    // Languages whose on-device model turned out to be missing (error 12/13).
    // Persisted so the next boot goes straight to the network recognizer
    // instead of paying a ~10 s dead window discovering it again.
    private fun sttPrefs() = ctx.getSharedPreferences("pal_stt", Context.MODE_PRIVATE)
    private fun onDeviceBroken(tag: String): Boolean = sttPrefs().getBoolean("broken_$tag", false)
    private fun markOnDeviceBroken(tag: String) {
        sttPrefs().edit().putBoolean("broken_$tag", true).apply()
    }

    private fun ensureRecognizer() {
        // Android 13+ can run recognition entirely on the device: audio never
        // leaves the phone. Fall back to the network recognizer when there is
        // no on-device model for the chosen language.
        val wantOnDevice = onDeviceOnly && sttOnDeviceAvailable() && !onDeviceBroken(lang)
        if (speech != null && recognizerOnDevice == wantOnDevice) return
        try {
            speech?.destroy()
        } catch (e: Exception) { /* ignore */ }
        speech = null
        speech = if (wantOnDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)
        else SpeechRecognizer.createSpeechRecognizer(ctx)
        recognizerOnDevice = wantOnDevice
        speech?.setRecognitionListener(recognitionListener)
        Log.d(TAG, "[STT] recognizer = ${if (wantOnDevice) "on-device" else "network"} ($lang)")
    }

    /* ═══════════ voice configuration (language + privacy) ═══════════ */

    private fun voice(requestId: String, p: JSONObject) {
        if (p.has("lang")) {
            val newLang = p.optString("lang", lang).ifBlank { "en-US" }
            if (newLang != lang) langBareRetry = false
            lang = newLang
        }
        if (p.has("onDevice")) onDeviceOnly = p.optBoolean("onDevice", onDeviceOnly)
        if (p.has("whisper")) whisperUrl = p.optString("whisper", whisperUrl).trim()
        if (p.has("whisperOn")) whisperOn = p.optBoolean("whisperOn", whisperOn)
        if (p.has("noSpeechMs")) whisperNoSpeechMs = p.optLong("noSpeechMs", whisperNoSpeechMs)
        if (p.has("endMs")) whisperEndMs = p.optLong("endMs", whisperEndMs)
        if (p.has("rate")) speechRate = p.optDouble("rate", speechRate.toDouble()).toFloat().coerceIn(0.5f, 2.0f)
        if (p.has("pitch")) speechPitch = p.optDouble("pitch", speechPitch.toDouble()).toFloat().coerceIn(0.5f, 2.0f)
        mainHandler.post {
            try {
                val prevMode = listenMode
                teardownSpeech()
                applyTtsLocale()
                if (prevMode != "off") {
                    // Restore the session, not just the mode string: without
                    // this, any voice-config save (settings sheet or web panel)
                    // killed the native loop while JS still believed it armed.
                    listenMode = prevMode
                    ensureRecognizer()
                    startListening(300)
                }
                val out = JSONObject()
                    .put("lang", lang)
                    .put("onDeviceOnly", onDeviceOnly)
                    .put("sttOnDevice", sttOnDeviceAvailable() && onDeviceOnly)
                    .put("ttsLang", ttsLangCode())
                    .put("whisper", whisperUrl)
                    .put("whisperOn", whisperOn)
                Log.d(TAG, "[Voice] $out")
                resolve(requestId, true, out.toString())
            } catch (e: Exception) {
                resolve(requestId, false, err(e.message ?: "voice config failed"))
            }
        }
    }

    private fun applyTtsLocale() {
        val t = tts ?: return
        val loc = Locale.forLanguageTag(lang)
        // Pick a Greek voice when the engine ships one: some engines report
        // setLanguage(el) unsupported (Google after a data update, Samsung's
        // "missing data" quirk) while still having a Greek voice installed.
        val greekVoice = try {
            (t.voices ?: emptySet()).firstOrNull {
                it.locale.toLanguageTag().lowercase().startsWith("el")
            }
        } catch (e: Exception) { null }
        var res = try { t.setLanguage(loc) } catch (e: Exception) { TextToSpeech.LANG_NOT_SUPPORTED }
        var ok = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED
        if (greekVoice != null) {
            try { t.voice = greekVoice } catch (e: Exception) { /* ignore */ }
            if (!ok) {
                res = try { t.setLanguage(greekVoice.locale) } catch (e: Exception) { res }
                ok = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED
            }
        }
        Log.d(TAG, "[TTS] engine=$ttsEngine setLanguage($lang) → $res (ok=$ok, voice=${ttsLangCode()})")
        ttsLocaleOk = ok
        if (!ok && ttsEngine != null) {
            // Google engine has no voice data for this language → try the
            // system default engine before giving up (and vice versa).
            Log.w(TAG, "[TTS] $ttsEngine cannot speak $lang — falling back to default engine")
            ttsReady = false
            tts = null
            createTts(null, true)
            return
        }
        if (!ok) {
            try { t.setLanguage(Locale.US) } catch (e: Exception) { /* ignore */ }
        }
        event("voice", JSONObject()
            .put("type", "tts-locale")
            .put("ok", ok)
            .put("lang", lang)
            .put("engine", ttsEngine ?: ""))
    }

    /** Greek → Latin transliteration for the no-Greek-voice fallback. */
    private val GREEK_TO_LATIN = mapOf(
        'α' to "a", 'ά' to "a", 'β' to "v", 'γ' to "g", 'δ' to "d", 'ε' to "e",
        'έ' to "e", 'ζ' to "z", 'η' to "i", 'ή' to "i", 'θ' to "th", 'ι' to "i",
        'ί' to "i", 'ϊ' to "i", 'ΐ' to "i", 'κ' to "k", 'λ' to "l", 'μ' to "m",
        'ν' to "n", 'ξ' to "ks", 'ο' to "o", 'ό' to "o", 'π' to "p", 'ρ' to "r",
        'σ' to "s", 'ς' to "s", 'τ' to "t", 'υ' to "y", 'ύ' to "y", 'ϋ' to "y",
        'φ' to "f", 'χ' to "h", 'ψ' to "ps", 'ω' to "o", 'ώ' to "o")

    private fun isGreekLetter(c: Char): Boolean {
        val l = c.lowercaseChar().code
        return l in 0x0370..0x03FF || l in 0x1F00..0x1FFF
    }

    private fun greekToLatin(s: String): String = buildString(s.length * 2) {
        for (ch in s) {
            val v = GREEK_TO_LATIN[ch.lowercaseChar()]
            append(when {
                v == null -> ch
                ch.isUpperCase() -> v.replaceFirstChar { it.uppercaseChar() }
                else -> v
            })
        }
    }

    /** Which TTS languages this engine can actually speak. */
    private fun voicesJson(): String {
        val t = tts ?: return JSONObject().put("error", "tts engine not started yet").toString()
        val el = Locale.forLanguageTag("el-GR")
        val list = try {
            (t.voices ?: emptySet()).map { it.locale.toLanguageTag() }.sorted()
        } catch (e: Exception) { emptyList() }
        return JSONObject()
            .put("el", t.isLanguageAvailable(el))
            .put("en", t.isLanguageAvailable(Locale.US))
            .put("current", t.voice?.locale?.toLanguageTag() ?: "")
            .put("greekVoices", JSONArray(list.filter { it.startsWith("el") }))
            .put("voiceCount", list.size)
            .put("engine", ttsEngine ?: "default")
            .toString()
    }

    private fun voices(requestId: String, p: JSONObject) {
        mainHandler.post {
            if (tts == null) {
                resolve(requestId, false, JSONObject().put("error", "tts engine not started yet").toString())
                return@post
            }
            resolve(requestId, true, voicesJson())
        }
    }

    private fun ttsLangCode(): String = try {
        tts?.voice?.locale?.toLanguageTag() ?: ""
    } catch (e: Exception) { "" }

    private fun startListening(delayMs: Long = 0) {
        if (listenMode == "off") return
        val token = listenToken
        mainHandler.postDelayed({
            if (listenMode == "off" || token != listenToken) return@postDelayed
            val bypass = gateBypass
            gateBypass = false
            if (listenMode == "loop" && !bypass) {
                if (mediaPlaying() && !externalMediaPlaying())
                    Log.d(TAG, "[STT] music stream busy with our own TTS — not parking")
                // One isMusicActive() reading is not enough: a notification, a
                // screenshot shutter or any short system sound also lights up
                // STREAM_MUSIC for a moment. Latching on that parked the loop
                // and pressed play into the last media session — playback
                // nobody asked for. Require the sound to still be there a
                // couple of seconds later before treating it as music.
                if (externalMediaPlaying() || mediaConfirmPending) {
                    if (!mediaConfirmPending) {
                        mediaConfirmPending = true
                        mainHandler.postDelayed({
                            mediaConfirmPending = false
                            startListening()
                        }, MEDIA_CONFIRM_MS)
                        return@postDelayed
                    }
                    mediaConfirmPending = false
                    musicBeforeLoop = true
                }
                if (musicBeforeLoop && !mediaPlaying()) resumeMediaOnce()
                if (musicBeforeLoop) {
                    Log.d(TAG, "[STT] music is playing — wake loop parked")
                    Diag.add("music playing → wake word via hotword only")
                    parkLoopForMedia()
                    return@postDelayed
                }
            }
            ensureRecognizer()
            val intent = buildRecognizerIntent()
            lastPartialText = null            // never leak a previous session's words
            callbacksThisSession = 0
            lastCallbackAt = System.currentTimeMillis()
            armWatchdog()
            try {
                Log.d(TAG, "[STT] start ($listenMode)")
                speech?.startListening(intent)
            } catch (e: Exception) {
                Log.e(TAG, "[STT] start failed: $e")
                speechEvent("error", null, e.message ?: "start failed", 0)
                scheduleRestart(1200)
            }
        }, delayMs)
    }

    // Set when the network recognizer also rejects the language (error 12/13):
    // we then retry with the bare subtag ("el-GR" → "el"), which is what the
    // Google network recognizer actually advertises.
    private var langBareRetry = false

    private fun sttLang(): String =
        if (langBareRetry && lang.contains('-')) lang.substringBefore('-') else lang

    private fun buildRecognizerIntent(): Intent =
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, sttLang())
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, sttLang())
            // Only ask for OFFLINE when the on-device recognizer is the one
            // running. onDeviceOnly can be true while we've fallen back to the
            // network recognizer (broken model persisted) — sending
            // EXTRA_PREFER_OFFLINE=true there made Google look for the missing
            // offline pack and loop on error 12 forever.
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, recognizerOnDevice)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.packageName)
            // Endpointing: Google's DEFAULTS are used on purpose. An earlier
            // tuning passed these extras as Long (Google reads Int → logged
            // "expected Integer", silently dropped), and once fixed to Int the
            // tightened values made quiet-room sessions die in <1 s
            // (VAD blip → 600ms silence → "no match" → restart churn + beeps).
            // Wake detection runs on partial results anyway, so a tight
            // final window buys nothing.
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5)
        }

    private var lastLevelAt = 0L

    private val recognitionListener = object : RecognitionListener {
        override fun onResults(results: Bundle?) {
            noteCallback()
            clientErrors = 0
            busyErrors = 0
            deliver(results, true)
            // The recognizer stops itself after a result — re-arm the loop or
            // the wake word works exactly once per app start.
            if (listenMode == "loop" || listenMode == "conversation") scheduleRestart(180)
        }
        override fun onPartialResults(partialResults: Bundle?) {
            noteCallback()
            deliver(partialResults, false)
        }
        override fun onError(error: Int) {
            noteCallback()
            if (listenMode == "whisper") {
                Log.d(TAG, "[STT] error $error ignored while whisper is listening")
                return
            }
            // In the wake loop, "no match" (7) and "no speech" (6) are the normal
            // outcome of every listen cycle in a quiet or noisy room. Logging and
            // emitting them as errors floods logcat and the page with noise, so
            // restart silently for those two while looping.
            val quietLoopError = listenMode == "loop" &&
                (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
            if (!quietLoopError) {
                Log.d(TAG, "[STT] error $error (mode=$listenMode, lang=$lang, onDevice=$recognizerOnDevice)")
            }
            if (error == SpeechRecognizer.ERROR_CLIENT) clientErrors++
            // 12/13 = language model not installed on-device — drop to network
            if ((error == 12 || error == 13) && recognizerOnDevice) {
                Log.w(TAG, "[STT] no on-device model for $lang — using network recognizer")
                onDeviceOnly = false
                markOnDeviceBroken(lang)          // remember across boots
                event("voice", JSONObject().put("type", "stt-fallback").put("lang", lang))
                mainHandler.post {
                    val prevMode = listenMode
                    teardownSpeech()
                    listenMode = prevMode
                    ensureRecognizer()
                    startListening(250)
                }
                return
            }
            // Network path also rejects the language: retry once with the bare
            // subtag ("el-GR" → "el"), then back off hard instead of hammering
            // a recognizer that will never accept this language.
            if ((error == 12 || error == 13) && !recognizerOnDevice) {
                if (!langBareRetry) {
                    langBareRetry = true
                    Log.w(TAG, "[STT] network rejects $lang — retrying with ${sttLang()}")
                    speechEvent("error", null, sttError(error), error)
                    scheduleRestart(400, rebuild = true)
                    return
                }
                langBareRetry = false
                Log.w(TAG, "[STT] network has no model for $lang (or bare tag) — slow retry")
                event("voice", JSONObject().put("type", "stt-fallback").put("lang", lang))
                speechEvent("error", null, sttError(error), error)
                if (listenMode == "loop" || listenMode == "conversation") scheduleRestart(15000, rebuild = true)
                return
            }
            // ERROR_RECOGNIZER_BUSY (8): hammering startListening() on a wedged
            // session makes it worse. Rebuild the recognizer once, then back off
            // exponentially. (7 = NO_MATCH / 6 = SPEECH_TIMEOUT are the normal
            // end of a listen cycle and are handled below.)
            if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY || error == 11) busyErrors++
            if (!quietLoopError) speechEvent("error", null, sttError(error), error)
            if (listenMode == "loop" || listenMode == "conversation") {
                val wait = when {
                    error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY ->
                        (500L * (1 shl busyErrors.coerceAtMost(4))).coerceAtMost(8000)
                    error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> 400
                    else -> (500 + clientErrors * 500).coerceAtMost(3000).toLong()
                }
                scheduleRestart(wait, rebuild = error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY || error == 11)
            }
        }
        override fun onReadyForSpeech(params: Bundle?) { noteCallback() }
        override fun onBeginningOfSpeech() { noteCallback() }
        override fun onRmsChanged(rmsdB: Float) {
            noteCallback()
            // Feed the phone's own face: it reacts to your voice without the
            // WebView ever opening a second microphone (that contention was
            // what silenced the recognizer).
            val t = System.currentTimeMillis()
            if (t - lastLevelAt < 70) return
            lastLevelAt = t
            val level = ((rmsdB + 50f) / 50f).coerceIn(0f, 1f)
            event("level", JSONObject().put("level", level).put("mode", listenMode))
        }
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    // Google's network recognizer on this device delivers the utterance only
    // through onPartialResults — the final bundle arrives with an EMPTY
    // RESULTS_RECOGNITION (verified via logcat: list=null, bundle[]). Without
    // this fallback every final was silently dropped and turns never started.
    private var lastPartialText: String? = null

    private fun deliver(results: Bundle?, final: Boolean) {
        if (listenMode == "whisper") return      // whisper owns this turn
        var list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        var text = list?.firstOrNull()?.trim()
        if (final && text.isNullOrEmpty()) {
            text = lastPartialText
            if (!text.isNullOrEmpty()) Log.d(TAG, "[STT] final from last partial: $text")
        }
        if (text.isNullOrEmpty()) return
        if (final) {
            lastPartialText = null
            Log.d(TAG, "[STT] final: $text")
        } else {
            lastPartialText = text
        }
        speechEvent(if (final) "final" else "partial", text, null, 0)
        if (!final && listenMode == "once") { /* keep listening */ }
    }

    private fun speechEvent(type: String, text: String?, message: String?, code: Int) {
        val o = JSONObject().put("type", type).put("mode", listenMode)
        if (text != null) o.put("text", text)
        if (message != null) o.put("message", message)
        if (code != 0) o.put("code", code)
        event("speech", o)
    }

    private fun sttError(code: Int): String = when (code) {
        SpeechRecognizer.ERROR_AUDIO -> "audio recording error"
        SpeechRecognizer.ERROR_CLIENT -> "client error"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission denied"
        SpeechRecognizer.ERROR_NETWORK -> "network error"
        SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network timeout"
        SpeechRecognizer.ERROR_NO_MATCH -> "no match"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "recognizer busy"
        SpeechRecognizer.ERROR_SERVER -> "server error"
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no speech"
        else -> "error $code"
    }

    private var clientErrors = 0
    private var busyErrors = 0

    /* ── silence watchdog ──
     * Google's recognizer sometimes just stops talking to us: the session looks
     * open (no result, no error, no partials) and nothing calls
     * scheduleRestart(), so after ~20-30 minutes of idling the wake word stops
     * working until the app is restarted — it looks like she fell asleep. A
     * live session always produces callbacks within a few seconds: rms while
     * audio flows, NO_MATCH/SPEECH_TIMEOUT when the room is quiet. So a long
     * callback drought means the session is dead, and rebuilding it is safe. */
    private var lastCallbackAt = System.currentTimeMillis()
    private var watchdogPosted = false
    private val SILENT_CALLBACK_MS = 120_000L

    /* A dead recognizer and a starved one look the same from here (silence),
     * but only one of them is ours to fix. When another app holds the mic,
     * Android hands our session pure silence: not even onReadyForSpeech
     * arrives, so restarting the recognizer just repeats the wait forever.
     * Counting a total absence of callbacks lets us say that out loud instead
     * of rotating sessions behind the user's back. */
    private var callbacksThisSession = 0
    private var micStarved = false
    private var starvedStreak = 0
    private var lastStarvedNoticeAt = 0L

    private fun noteCallback() {
        lastCallbackAt = System.currentTimeMillis()
        callbacksThisSession++
    }

    /** True when the last session(s) produced no callback at all. */
    private fun looksMicStarved(): Boolean = micStarved

    private val watchdog = object : Runnable {
        override fun run() {
            watchdogPosted = false
            if (listenMode == "off") return
            val now = System.currentTimeMillis()
            if (listenMode == "loop" && (externalMediaPlaying() || musicBeforeLoop)) {
                // Parked on purpose — the hotword engine is what listens now,
                // so the recognizer is *supposed* to be quiet.
                lastCallbackAt = now
                armWatchdog()
                return
            }
            if (capturing) {
                armWatchdog()
                return
            }
            val silentFor = now - lastCallbackAt
            if (silentFor < SILENT_CALLBACK_MS) {
                if (callbacksThisSession > 0) { starvedStreak = 0; micStarved = false }
                armWatchdog()
                return
            }
            // No callback at all — not even "ready" — means the platform gave
            // our session silence, which is what happens when another app is
            // recording. Rebuilding cannot fix that, so tell the human.
            if (callbacksThisSession == 0) {
                starvedStreak++
                if (starvedStreak >= 2) {
                    micStarved = true
                    if (now - lastStarvedNoticeAt > 300_000L) {
                        lastStarvedNoticeAt = now
                        Log.w(TAG, "[STT] mic starved: sessions produce no audio at all — another app is recording")
                        Diag.add("mic starved (another app is recording)")
                        if (!capturing) mainHandler.post {
                            try {
                                android.widget.Toast.makeText(ctx,
                                    "Microphone is busy — close the other app recording it",
                                    android.widget.Toast.LENGTH_LONG).show()
                            } catch (e: Exception) { }
                        }
                    }
                }
            } else {
                starvedStreak = 0
                micStarved = false
            }
            Log.w(TAG, "[STT] watchdog: no callbacks for ${silentFor / 1000}s — rebuilding the session")
            Diag.add("recognizer silent ${silentFor / 1000}s → watchdog restart")
            lastCallbackAt = now
            clientErrors = 0
            busyErrors = 0
            try { speech?.cancel() } catch (e: Exception) { }
            destroyRecognizer()
            ensureRecognizer()
            mainHandler.postDelayed({
                if (listenMode != "off") startListening()
            }, 300)
            armWatchdog()
        }
    }

    private fun armWatchdog() {
        if (watchdogPosted || listenMode == "off") return
        watchdogPosted = true
        mainHandler.postDelayed(watchdog, 20_000)
    }

    // Google's speech service asks for AUDIOFOCUS_GAIN on every listen, which
    // pauses whatever is playing. A continuous wake loop restarts every ~3 s,
    // so music stopped over and over — the "it plays and then randomly stops"
    // bug. While media is playing the loop is parked instead; it re-arms by
    // itself as soon as the music stops.
    override var musicBeforeLoop = false

    private fun mediaPlaying(): Boolean = try {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        am.isMusicActive
    } catch (e: Exception) { false }

    // Her own TTS output also lands on STREAM_MUSIC, so isMusicActive() is true
    // while she talks and for a moment after. The wake loop re-arms the instant
    // the reply ends, read that as "music is playing", latched musicBeforeLoop
    // and pressed Play into Spotify — playback nobody asked for after any reply,
    // failed command included. Only count audio from *other* apps.
    @Volatile override var ttsSpeaking = false
    @Volatile private var ttsEndedAt = 0L
    private val TTS_TAIL_MS = 900L

    private fun externalMediaPlaying(): Boolean =
        mediaPlaying() && !ttsSpeaking && System.currentTimeMillis() - ttsEndedAt > TTS_TAIL_MS

    // isMusicActive() goes false for a moment between tracks / while the
    // player buffers. A single reading used to re-arm the loop, which then
    // paused the song and — since a paused player looks "not playing" — could
    // never park again. Require several quiet checks in a row.
    private var quietChecks = 0

    /** Second look at a "music is playing" reading — see startListening(). */
    private var mediaConfirmPending = false
    private val MEDIA_CONFIRM_MS = 2200L

    private val mediaWatch = object : Runnable {
        override fun run() {
            if (listenMode != "loop") return
            if (externalMediaPlaying() || musicBeforeLoop) {
                quietChecks = 0
                if (!externalMediaPlaying()) {
                    // Don't hammer the player forever if it refuses to resume
                    // (closed, killed, or it wants a fresh session).
                    resumeAttempts++
                    if (resumeAttempts <= 3) resumeMediaOnce()
                    else { musicBeforeLoop = false; resumeAttempts = 0 }
                }
                mainHandler.postDelayed(this, 2000)
                return
            }
            quietChecks++
            if (quietChecks < 3) { mainHandler.postDelayed(this, 2000); return }
            quietChecks = 0
            Log.d(TAG, "[STT] media stopped — re-arming wake loop")
            Diag.add("media stopped → normal listening")
            hotword.stop()
            startListening(250)
        }
    }

    private val resumeInFlight = java.util.concurrent.atomic.AtomicBoolean(false)

    private fun resumeMediaOnce() {
        // parkLoopForMedia(), mediaWatch and startListening can all ask at
        // once; without this each spawned its own thread and pressed play
        // three times into whatever was up.
        if (!resumeInFlight.compareAndSet(false, true)) return
        io.execute {
          try {
            // Retry: a single press landed while the player was still tearing
            // down its focus and did nothing, which left the song stopped.
            for (tryNo in 1..4) {
                if (mediaPlaying()) break
                mediaSessionBridge.play()
                Thread.sleep(1200)
                if (!mediaPlaying()) {
                    // transport play ignored it — try a media key
                    try {
                        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
                        am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_MEDIA_PLAY))
                        am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_MEDIA_PLAY))
                    } catch (e: Exception) { }
                    Thread.sleep(1200)
                }
            }
            Log.d(TAG, "[STT] resumed media (playing=${mediaPlaying()})")
            Diag.add("resume music → playing=${mediaPlaying()}")
            if (mediaPlaying()) { musicBeforeLoop = false; resumeAttempts = 0 }
          } finally {
            resumeInFlight.set(false)
          }
        }
    }

    /* ── wake word while media plays ──
     * The recognizer is parked (it would pause the song). An on-device Vosk
     * hotword detector keeps listening instead: it uses no audio focus and a
     * tiny grammar, so the song and the TV are ignored and only "Λούνα" wakes
     * the recognizer for a real command. */
    private var gateBypass = false

    override val hotword: HotwordEngine by lazy {
        HotwordEngine(ctx) { onHotwordDetected() }
    }

    private fun onHotwordDetected() {
        mainHandler.post {
            if (listenMode != "loop") return@post
            hotword.stop()
            // Pause deliberately and remember it, so the command is heard
            // cleanly and the song comes back when she has answered. Doing
            // this ourselves beats letting the recognizer's focus grab pause
            // it by accident, because then we know it should resume.
            if (externalMediaPlaying()) {
                mediaWasPlaying = true
                io.execute {
                    mediaSessionBridge.pause()
                    Thread.sleep(400)
                    if (mediaPlaying()) {
                        // transport pause ignored it — toggle via media key
                        try {
                            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
                            am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_MEDIA_PAUSE))
                            am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_MEDIA_PAUSE))
                        } catch (e: Exception) { }
                        Thread.sleep(300)
                    }
                    Log.d(TAG, "[Hotword] music paused for the command (playing=${mediaPlaying()})")
                    Diag.add("music paused for the command (playing=${mediaPlaying()})")
                }
                Diag.add("wake word → listening for the command")
            }
            gateBypass = true          // one recognizer window
            startListening(420)        // let the pause land before we listen
        }
    }

    /** Stop the wake loop while music plays and put playback back if the last
     *  listen cycle paused it. */
    private fun parkLoopForMedia() {
        mainHandler.removeCallbacks(mediaWatch)
        mainHandler.postDelayed(mediaWatch, 2000)
        hotword.start()
        if (!musicBeforeLoop || externalMediaPlaying()) return
        resumeAttempts++
        if (resumeAttempts > 2) {
            // The player is gone (closed/killed) — stop trying so we don't
            // press play into some other app.
            musicBeforeLoop = false
            resumeAttempts = 0
            return
        }
        resumeMediaOnce()
    }

    private var resumeAttempts = 0

    private fun scheduleRestart(delayMs: Long, rebuild: Boolean = false) {
        val token = listenToken
        mainHandler.postDelayed({
            if (listenMode == "off" || token != listenToken) return@postDelayed
            if (listenMode == "loop" && (externalMediaPlaying() || musicBeforeLoop)) {
                parkLoopForMedia()
                return@postDelayed
            }
            // A recognizer that has been cancelled and restarted in quick
            // succession wedges itself (ERROR_CLIENT forever). Build a fresh
            // one instead of hammering startListening().
            if (rebuild || clientErrors >= 2 || busyErrors >= 2) {
                clientErrors = 0
                busyErrors = 0
                try { speech?.cancel() } catch (e: Exception) { }
                try { speech?.destroy() } catch (e: Exception) { }
                speech = null
                ensureRecognizer()
                // destroy() settles asynchronously — give it a beat before
                // startListening(), or the fresh session starts busy again.
                mainHandler.postDelayed({
                    if (listenMode != "off" && token == listenToken) startListening()
                }, 250)
                return@postDelayed
            }
            startListening()
        }, delayMs)
    }

    private fun teardownSpeech() {
        listenMode = "off"
        mainHandler.removeCallbacks(watchdog)
        watchdogPosted = false
        hotword.stop()
        listenToken++
        resumeMediaIfNeeded()
        stopCapture()
        destroyRecognizer()
    }

    private fun destroyRecognizer() {
        try {
            speech?.cancel()
            speech?.destroy()
        } catch (e: Exception) { /* ignore */ }
        speech = null
    }

    private fun stopListen() {
        mainHandler.post { teardownSpeech() }
    }

    /** JS-driven hard stop (conversation turn ended). */
    fun haltListening() = stopListen()

    /* ═══════════ whisper on the LAN (Wyoming protocol) ═══════════
       SpeechRecognizer is great for the always-on wake word but poor at
       Greek commands. Once the phone is awake we record the sentence
       ourselves and hand it to whisper on the NAS: better accuracy, no
       cloud, and it understands the same language you speak to it. */

    /** One-shot helper: record, transcribe, resolve with {text}. */
    private fun transcribe(requestId: String, p: JSONObject) {
        if (p.has("url")) whisperUrl = p.optString("url", whisperUrl).trim()
        mainHandler.post {
            if (capturing) { resolve(requestId, false, err("already recording")); return@post }
            startWhisperCapture(
                { text: String? ->
                    resolve(requestId, !text.isNullOrBlank(), JSONObject()
                        .put("text", text ?: "")
                        .put("url", whisperUrl)
                        .toString())
                },
                whisperNoSpeechMs,
                whisperEndMs
            )
        }
    }

    private fun startWhisperCapture(onText: (String?) -> Unit, noSpeechMs: Long, endMs: Long) {
        if (capturing) { onText(null); return }
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            speechEvent("error", null, "microphone permission denied", 9)
            onText(null)
            return
        }
        capturing = true
        val token = listenToken
        captureThread = thread(name = "pal-whisper", start = true) {
            val rate = 16000
            var rec: AudioRecord? = null
            var asr: WyomingAsr? = null
            val pcm = ByteArrayOutputStream(rate * 2 * 12)
            try {
                val min = AudioRecord.getMinBufferSize(
                    rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
                // Factory so a dead stream (HAL still held by the cancelled
                // recognizer) can be reopened without aborting the whole turn.
                fun openRec(): AudioRecord? {
                    val r = AudioRecord(
                        MediaRecorder.AudioSource.VOICE_RECOGNITION, rate,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                        maxOf(min * 2, 8192))
                    if (r.state != AudioRecord.STATE_INITIALIZED) {
                        try { r.release() } catch (e: Exception) { /* ignore */ }
                        return null
                    }
                    recordRef = r
                    r.startRecording()
                    return r
                }
                rec = openRec()
                if (rec == null) {
                    Log.e(TAG, "[Whisper] AudioRecord not initialised")
                    speechEvent("error", null, "microphone busy", 9)
                    onText(null)
                    return@thread
                }
                Thread.sleep(350)        // let the mic settle after the switch
                val buf = ShortArray(1024)
                val preroll = ArrayDeque<ByteArray>()
                var started = false
                var silenceMs = 0
                var spokenMs = 0
                var noise = 420.0
                val began = System.currentTimeMillis()
                var lastLevelAt = 0L
                var deadMs = 0L
                var retriedDead = false

                while (capturing && token == listenToken) {
                    val active = rec
                    if (active == null) { Thread.sleep(10); continue }
                    val n = active.read(buf, 0, buf.size)
                    if (n <= 0) { Thread.sleep(10); continue }
                    var sum = 0.0
                    var peak = 0
                    for (i in 0 until n) {
                        val v = buf[i].toInt()
                        sum += (v * v).toDouble()
                        if (Math.abs(v) > peak) peak = Math.abs(v)
                    }
                    val rms = Math.sqrt(sum / n)
                    val frameMs = n * 1000 / rate

                    val t = System.currentTimeMillis()
                    if (t - lastLevelAt > 70) {
                        lastLevelAt = t
                        event("level", JSONObject().put("level", (peak / 6000.0).coerceIn(0.0, 1.0)).put("mode", "whisper"))
                    }

                    if (!started) {
                        // Detect a genuinely dead input (HAL still holding the
                        // mic after the recognizer was cancelled) and reopen
                        // once instead of waiting the full 3 s watchdog.
                        if (peak == 0) deadMs += frameMs else deadMs = 0L
                        if (deadMs >= 600L && !retriedDead) {
                            deadMs = 0L
                            retriedDead = true
                            Log.d(TAG, "[Whisper] mic stream dead — reopening input")
                            try { rec?.stop() } catch (e: Exception) { /* ignore */ }
                            try { rec?.release() } catch (e: Exception) { /* ignore */ }
                            rec = null
                            Thread.sleep(200)
                            rec = openRec()
                            if (rec == null) {
                                Log.d(TAG, "[Whisper] reopen failed — bailing")
                                break
                            }
                            recordRef = rec
                            Thread.sleep(250)
                            preroll.clear()
                            continue
                        }
                        if (deadMs >= 600L && retriedDead) {
                            Log.d(TAG, "[Whisper] mic dead after reopen — bailing")
                            break
                        }
                        noise += (rms - noise) * 0.08
                        val bytes = ShortArray(n).let { arr ->
                            for (i in 0 until n) arr[i] = buf[i]
                            val b = ByteArray(n * 2)
                            for (i in 0 until n) {
                                val s = arr[i].toInt()
                                b[i * 2] = (s and 0xFF).toByte()
                                b[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
                            }
                            b
                        }
                        preroll.addLast(bytes)
                        while (preroll.size > 6) preroll.removeFirst()   // ~380 ms
                        if (rms > maxOf(noise * 1.9, 380.0)) {
                            started = true
                            silenceMs = 0
                            preroll.forEach { pcm.write(it) }
                            // Stream to whisper from the first syllable: it listens
                            // while we talk, so the transcript lands right after
                            // the last word instead of seconds later.
                            asr = try {
                                WyomingAsr(whisperUrl, lang).also { it.open() }
                            } catch (e: Exception) {
                                Log.w(TAG, "[Whisper] streaming unavailable (${e.message}) — batching")
                                null
                            }
                            preroll.forEach { asr?.write(it) }
                            preroll.clear()
                            Log.d(TAG, "[Whisper] speech onset (rms=${rms.toInt()}, stream=${asr != null})")
                        } else if (System.currentTimeMillis() - began > noSpeechMs) {
                            Log.d(TAG, "[Whisper] no speech within ${noSpeechMs}ms (noise=${noise.toInt()}, peak=$peak)")
                            break
                        }
                    } else {
                        val frame = toBytes(buf, n)
                        pcm.write(frame)
                        try { asr?.write(frame) } catch (e: Exception) {
                            Log.w(TAG, "[Whisper] stream broke (${e.message}) — batching the rest")
                            asr = null
                        }
                        spokenMs += frameMs
                        if (rms < maxOf(noise * 1.7, 480.0)) silenceMs += frameMs else silenceMs = 0
                        // 550 ms: long enough not to clip a pause between
                        // words, short enough that the answer starts promptly.
                        if (silenceMs > endMs) { Log.d(TAG, "[Whisper] end of speech"); break }
                        if (spokenMs > 12000) break
                    }
                    if (!capturing || token != listenToken) break
                }
            } catch (e: Exception) {
                Log.e(TAG, "[Whisper] capture failed: ${e.message}")
            } finally {
                try { rec?.stop() } catch (e: Exception) { /* ignore */ }
                try { rec?.release() } catch (e: Exception) { /* ignore */ }
                recordRef = null
                capturing = false
            }

            val audio = pcm.toByteArray()
            val endedAt = System.currentTimeMillis()
            if (audio.size < 3200) { try { asr?.close() } catch (e: Exception) { }; onText(null); return@thread }
            val text = try {
                val streaming = asr
                if (streaming != null) streaming.finish() else transcribeWyoming(audio)
            } catch (e: Exception) {
                Log.e(TAG, "[Whisper] ${e.message}")
                speechEvent("error", null, "whisper: ${e.message ?: "unreachable"}", 8)
                null
            } finally {
                try { asr?.close() } catch (e: Exception) { /* ignore */ }
            }
            Log.d(TAG, "[Whisper] transcript after ${System.currentTimeMillis() - endedAt}ms (${text ?: "none"})")
            onText(text)
        }
    }

    private fun stopCapture() {
        if (!capturing) return
        capturing = false
        try { recordRef?.stop() } catch (e: Exception) { /* ignore */ }
    }

    /** Does the whisper URL actually speak Wyoming, or is it a dead endpoint?
     *  A silent server made every command sound like the phone didn't hear
     *  anything — record, stream, then "Read timed out" → no transcript. */
    private fun whisperReachable(): Boolean {
        if (whisperUrl.isBlank()) return false
        val uri = try { URI(whisperUrl) } catch (e: Exception) { return false }
        val host = uri.host ?: return false
        val port = if (uri.port > 0) uri.port else 10300
        val language = lang.substringBefore('-').lowercase()
        val deadline = System.currentTimeMillis() + 4000
        var sock: Socket? = null
        try {
            sock = Socket()
            sock.connect(InetSocketAddress(host, port), 2500)
            sock.soTimeout = 2500
            val out = sock.getOutputStream()
            val input = BufferedInputStream(sock.getInputStream())
            fun send(json: String) { out.write((json + "\n").toByteArray(Charsets.UTF_8)); out.flush() }
            fun readLine(): String? {
                val sb = StringBuilder()
                while (System.currentTimeMillis() < deadline) {
                    val b = input.read() ?: return if (sb.isEmpty()) null else sb.toString()
                    if (b == '\n'.code) return sb.toString()
                    if (b != '\r'.code) sb.append(b.toChar())
                }
                return null
            }
            send("{\"type\":\"transcribe\",\"data\":{\"language\":\"$language\"}}")
            send("{\"type\":\"audio-start\",\"data\":{\"rate\":16000,\"width\":2,\"channels\":1}}")
            send("{\"type\":\"audio-stop\",\"data\":{}}")
            while (System.currentTimeMillis() < deadline) {
                val line = readLine() ?: break
                if (line.isBlank()) continue
                val ev = try { JSONObject(line) } catch (e: Exception) { continue }
                val dataLen = ev.optInt("data_length", 0)
                if (dataLen > 0) { val b = ByteArray(dataLen); var off = 0
                    while (off < dataLen) { val r = input.read(b, off, dataLen - off); if (r < 0) break; off += r } }
                val t = ev.getString("type")
                if (t == "transcript" || t == "error") return true
            }
            return false
        } catch (e: Exception) {
            return false
        } finally {
            try { sock?.close() } catch (e: Exception) { /* ignore */ }
        }
    }

    private fun toBytes(buf: ShortArray, n: Int): ByteArray {
        val b = ByteArray(n * 2)
        for (i in 0 until n) {
            val s = buf[i].toInt()
            b[i * 2] = (s and 0xFF).toByte()
            b[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
        }
        return b
    }

    /** Send 16 kHz mono PCM to the Wyoming ASR server, return the transcript. */
    private fun transcribeWyoming(pcm: ByteArray): String? {
        val endpoint = whisperUrl.ifBlank { return null }
        val uri = URI(endpoint)
        val host = uri.host ?: throw IllegalStateException("bad whisper url")
        val port = if (uri.port > 0) uri.port else 10300
        val language = lang.substringBefore('-').lowercase()
        Log.d(TAG, "[Whisper] → $host:$port lang=$language bytes=${pcm.size}")

        val sock = Socket()
        try {
            sock.connect(java.net.InetSocketAddress(host, port), 4000)
            sock.soTimeout = 30000
            val out = sock.getOutputStream()
            fun send(json: String) { out.write((json + "\n").toByteArray(Charsets.UTF_8)) }

            send("{\"type\":\"transcribe\",\"data\":{\"language\":\"$language\"}}")
            send("{\"type\":\"audio-start\",\"data\":{\"rate\":16000,\"width\":2,\"channels\":1}}")
            var sent = 0
            while (sent < pcm.size) {
                val n = minOf(3200, pcm.size - sent)
                send("{\"type\":\"audio-chunk\",\"data\":{\"rate\":16000,\"width\":2,\"channels\":1},\"payload_length\":$n}")
                out.write(pcm, sent, n)
                sent += n
            }
            send("{\"type\":\"audio-stop\",\"data\":{}}")
            out.flush()

            val input = BufferedInputStream(sock.getInputStream())
            val deadline = System.currentTimeMillis() + 30000
            while (System.currentTimeMillis() < deadline) {
                val line = readLine(input) ?: break
                if (line.isBlank()) continue
                val ev = try { JSONObject(line) } catch (e: Exception) { continue }
                val type = ev.optString("type")
                val dataLen = ev.optInt("data_length", 0)
                val payload = if (dataLen > 0) readN(input, dataLen) else null
                when (type) {
                    "transcript" -> {
                        val text = payload?.let { String(it, Charsets.UTF_8) }
                            ?.let { try { JSONObject(it).optString("text") } catch (e: Exception) { it } }
                        return text?.trim()
                    }
                    "error" -> {
                        val msg = payload?.let { String(it, Charsets.UTF_8) } ?: "whisper error"
                        Log.w(TAG, "[Whisper] server error: $msg")
                        return null
                    }
                    "not-implemented" -> Log.w(TAG, "[Whisper] server does not support $type")
                }
            }
            Log.w(TAG, "[Whisper] timed out waiting for transcript")
            return null
        } finally {
            try { sock.close() } catch (e: Exception) { /* ignore */ }
        }
    }

    private fun readLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b < 0) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) return sb.toString()
            if (b != '\r'.code) sb.append(b.toChar())
        }
    }

    private fun readN(input: InputStream, n: Int): ByteArray {
        val b = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(b, off, n - off)
            if (r < 0) break
            off += r
        }
        return if (off == n) b else b.copyOf(off)
    }

    /* ═══════════ text-to-speech ═══════════ */

    /* ═══════════ reply bubble over other apps ═══════════ */

    private var overlayView: TextView? = null

    private val hideOverlay = Runnable { overlayView?.visibility = View.GONE }

    /** Show the reply on top of whatever app is in front (Spotify, YouTube…).
     *  Needs the "display over other apps" permission; without it this is a
     *  silent no-op and the in-app card still shows the text. */
    private fun showOverlay(text: String) {
        if (text.isBlank()) return
        if (!Settings.canDrawOverlays(ctx)) return
        mainHandler.post {
            try {
                val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
                val tv = overlayView ?: TextView(ctx).apply {
                    setTextColor(Color.WHITE)
                    textSize = 16f
                    setBackgroundColor(Color.parseColor("#E6000000"))
                    setPadding(36, 24, 36, 24)
                    maxWidth = 900
                    val lp = WindowManager.LayoutParams(
                        WindowManager.LayoutParams.WRAP_CONTENT,
                        WindowManager.LayoutParams.WRAP_CONTENT,
                        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
                        PixelFormat.TRANSLUCENT
                    ).apply {
                        gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                        y = 180
                    }
                    wm.addView(this, lp)
                    overlayView = this
                }
                tv.text = text
                tv.visibility = View.VISIBLE
                mainHandler.removeCallbacks(hideOverlay)
                mainHandler.postDelayed(hideOverlay, 8000)
            } catch (e: Exception) {
                Log.w(TAG, "[Overlay] failed: ${e.message}")
            }
        }
    }

    private fun speak(requestId: String, p: JSONObject) {
        val text = p.optString("text", "").trim()
        if (text.isEmpty()) { resolve(requestId, true, "{}"); return }
        showOverlay(text)
        // The TTS engine takes exclusive audio focus, so every reply paused
        // whatever was playing ("playing music" went silent the moment she
        // confirmed it). Remember the state and resume when the talking ends.
        if (!mediaWasPlaying) mediaWasPlaying = mediaBridge.musicActive()
        if (p.has("rate")) speechRate = p.optDouble("rate", speechRate.toDouble()).toFloat().coerceIn(0.5f, 2.0f)
        if (p.has("pitch")) speechPitch = p.optDouble("pitch", speechPitch.toDouble()).toFloat().coerceIn(0.5f, 2.0f)
        val queue = p.optString("queue", "flush") == "add"
        mainHandler.post { ensureTts(requestId, text, queue) }
    }

    var speechRate = 1.0f
    var speechPitch = 1.0f

    /** Media was playing when speech started — resume it afterwards. */
    @Volatile override var mediaWasPlaying = false

    private fun resumeMediaIfNeeded() {
        if (!mediaWasPlaying) return
        mediaWasPlaying = false
        io.execute {
            Thread.sleep(500)
            if (mediaBridge.musicActive()) return@execute
            mediaSessionBridge.play()
            Thread.sleep(700)
            if (!mediaBridge.musicActive()) autoBridge.pressPlay()
            Log.d(TAG, "[TTS] resumed media after speech (playing=${mediaBridge.musicActive()})")
        }
    }

    private val utteranceIds = mutableMapOf<String, String>()

    private var ttsEngine: String? = null
    private var engineRetried = false

    /** Google's engine has Greek; Samsung's (the phone's default) does not. */
    private fun pickTtsEngine(): String? {
        val google = "com.google.android.tts"
        return try {
            ctx.packageManager.getPackageInfo(google, 0)
            google
        } catch (e: Exception) { null }
    }

    private fun createTts(engine: String?, attemptedDefault: Boolean = false) {
        val want = engine ?: if (!attemptedDefault) pickTtsEngine() else null
        ttsEngine = want
        // Shutdown the old engine before replacing it: swapping languages can
        // re-create TTS, and a leaked connection means two live engines (ghost
        // audio, doubled speech).
        try { tts?.shutdown() } catch (e: Exception) { /* ignore */ }
        tts = null
        ttsReady = false
        val listener = TextToSpeech.OnInitListener { status ->
            if (status == TextToSpeech.SUCCESS) {
                ttsReady = true
                ttsInitAttempts = 0
                try { tts?.setOnUtteranceProgressListener(uttListener) } catch (e: Exception) { /* ignore */ }
                Log.d(TAG, "[TTS] ready engine=${want ?: "default"}")
                applyTtsLocale()          // may swap engines if the language is missing
            } else {
                Log.e(TAG, "[TTS] init failed engine=${want ?: "default"} (status=$status)")
                ttsReady = false
                tts = null
                if (want != null && !attemptedDefault) {
                    // Fall back so speech still works now…
                    createTts(null, true)
                    // …and try the preferred engine once more shortly: the
                    // service is often not ready during app start.
                    if (!engineRetried) {
                        engineRetried = true
                        mainHandler.postDelayed({
                            if (ttsEngine != null) return@postDelayed
                            ttsReady = false
                            tts = null
                            createTts(null)
                        }, 6000)
                    }
                    return@OnInitListener
                }
            }
            flushTtsQueue()
        }
        tts = if (want != null) TextToSpeech(ctx, listener, want) else TextToSpeech(ctx, listener)
    }

    private fun flushTtsQueue() {
        val queued = ttsQueue.toList(); ttsQueue.clear()
        queued.forEach { (req, txt) ->
            if (ttsReady) doSpeak(req, txt) else resolve(req, false, err("tts unavailable"))
        }
    }

    /* ═══════════ display + screen capture (for the web panel) ═══════════ */

    @Volatile var displayHook: ((JSONObject) -> Unit)? = null
    @Volatile var screenHook: (((ByteArray?) -> Unit) -> Unit)? = null

    private fun display(requestId: String, p: JSONObject) {
        mainHandler.post {
            try {
                displayHook?.invoke(p)
                resolve(requestId, true, p.toString())
            } catch (e: Exception) {
                resolve(requestId, false, err(e.message ?: "display failed"))
            }
        }
    }

    fun captureScreen(cb: (ByteArray?) -> Unit) {
        val hook = screenHook
        if (hook == null) { cb(null); return }
        mainHandler.post { hook(cb) }
    }

    private fun ensureTts(requestId: String, text: String, queue: Boolean = false) {
        if (ttsReady) { doSpeak(requestId, text, queue); return }
        ttsQueue.add(requestId to text)
        if (tts == null) {
            createTts(null)
            // Bounded retry: if OnInit never fires (wedged engine service),
            // fail the queued utterances instead of hanging until the
            // page's 180 s timeout.
            ttsInitAttempts++
            if (ttsInitAttempts <= 5) {
                mainHandler.postDelayed({ drainTtsQueue() }, 1500)
            } else {
                Log.e(TAG, "[TTS] init never completed — failing queued speech")
                val queued = ttsQueue.toList(); ttsQueue.clear()
                queued.forEach { (req, _) -> resolve(req, false, err("tts unavailable")) }
            }
        } else {
            // still initialising: retry shortly
            mainHandler.postDelayed({ drainTtsQueue() }, 400)
        }
    }

    private fun drainTtsQueue() {
        if (ttsQueue.isEmpty()) return
        if (ttsReady) {
            val queued = ttsQueue.toList(); ttsQueue.clear()
            queued.forEach { (req, txt) -> doSpeak(req, txt) }
        } else if (tts != null) {
            mainHandler.postDelayed({ drainTtsQueue() }, 400)
        } else if (ttsInitAttempts <= 5) {
            ttsInitAttempts++
            createTts(null)
            mainHandler.postDelayed({ drainTtsQueue() }, 1500)
        } else {
            val queued = ttsQueue.toList(); ttsQueue.clear()
            queued.forEach { (req, _) -> resolve(req, false, err("tts unavailable")) }
        }
    }

    private fun doSpeak(requestId: String, text: String, queue: Boolean = false) {
        val id = "loona-" + seq.incrementAndGet()
        // Sanitize the utterance: invisible characters between letters make
        // engines read the word letter by letter. Strip them, and if the text
        // is a letter-spaced transcription artifact (A b c d) collapse it back
        // to a single word — text with real words keeps its spacing.
        val cleaned = text
            .replace(Regex("[\\u200B\\u200C\\u200D\\u2060\\uFEFF\\u00AD\\u0085\\u200E\\u200F]"), " ")
            .trim()
        val words = cleaned.split(Regex("\\s+"))
        val collapsed = if (words.size > 2 && words.all { it.length == 1 && it.first().isLetter() }) words.joinToString("") else cleaned
        // Last resort when the engine cannot speak Greek at all (and reports
        // the text as unsupported, so we fall back to a voice that reads
        // Greek letters one by one): say the words transliterated in Latin —
        // a normal, readable utterance instead of spelling the line.
        var speakText = collapsed
        if (!ttsLocaleOk && lang.lowercase().startsWith("el") && speakText.any { isGreekLetter(it) }) {
            speakText = greekToLatin(speakText)
        }
        ttsSpeaking = true
        utteranceIds[id] = requestId
        try {
            tts?.setSpeechRate(speechRate)
            tts?.setPitch(speechPitch)
        } catch (e: Exception) { /* ignore */ }
        Log.d(TAG, "[TTS] speak len=${speakText.length} rate=$speechRate pitch=$speechPitch lang=$lang voice=${ttsLangCode()} ok=$ttsLocaleOk text=" + speakText.take(160).replace("\n", " "))
        val r = tts?.speak(speakText, if (queue) TextToSpeech.QUEUE_ADD else TextToSpeech.QUEUE_FLUSH, null, id)
        if (r != TextToSpeech.SUCCESS) {
            // No onDone will follow — don't leave the media check stuck thinking
            // she is still talking.
            ttsSpeaking = false
            ttsEndedAt = System.currentTimeMillis()
            utteranceIds.remove(id)
            resolve(requestId, false, err("tts speak failed"))
        } else if (!queue) {
            // QUEUE_FLUSH cancels whatever was speaking; engines don't
            // reliably deliver onDone for the cancelled utterances, which
            // left their promises hanging until the 180 s JS timeout and
            // froze appState at 'speaking'. Resolve them ourselves and emit
            // a done so the page's turn logic can move on.
            val orphaned = utteranceIds.keys.filter { it != id }
            orphaned.forEach { oid ->
                utteranceIds.remove(oid)?.let { resolve(it, true, "{}") }
            }
            if (orphaned.isNotEmpty()) event("tts", JSONObject().put("type", "done"))
        }
    }

    private val uttListener = object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) {
            ttsSpeaking = true
            event("tts", JSONObject().put("type", "start"))
        }
        override fun onDone(utteranceId: String?) {
            ttsSpeaking = false
            ttsEndedAt = System.currentTimeMillis()
            event("tts", JSONObject().put("type", "done"))
            utteranceIds.remove(utteranceId)?.let { resolve(it, true, "{}") }
            resumeMediaIfNeeded()
        }
        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
            ttsSpeaking = false
            ttsEndedAt = System.currentTimeMillis()
            event("tts", JSONObject().put("type", "error"))
            resumeMediaIfNeeded()
            utteranceIds.remove(utteranceId)?.let { resolve(it, false, err("tts error")) }
        }
    }

    private fun stopSpeak() {
        mainHandler.post {
            tts?.stop()
            ttsSpeaking = false
            ttsEndedAt = System.currentTimeMillis()
            // A stopped engine never calls onDone for the cancelled text —
            // release the waiters and tell the page the speech is over.
            if (utteranceIds.isNotEmpty()) {
                val ids = utteranceIds.keys.toList()
                ids.forEach { id -> utteranceIds.remove(id)?.let { resolve(it, true, "{}") } }
                event("tts", JSONObject().put("type", "done"))
            }
        }
    }


    /* ═══════════ device controls ═══════════ */



    private fun batteryJson(): String {
        val intent = ctx.registerReceiver(null, android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManagerExtra_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManagerExtra_SCALE, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) level * 100 / scale else -1
        val status = intent?.getIntExtra("status", -1) ?: -1
        val charging = status == 2 || status == 5
        return JSONObject().put("percent", pct).put("charging", charging).toString()
    }

    private val BatteryManagerExtra_LEVEL = "level"
    private val BatteryManagerExtra_SCALE = "scale"

    /** What the app still needs the user to switch on, from the phone itself. */
    fun postAlert(kind: String, id: String, title: String, message: String) {
        LoonaAlerts.post(ctx, kind, id, title, message)
        event("alert", JSONObject().put("kind", kind).put("title", title).put("id", id))
    }

    /** AlertReceiver already posted the notification; only notify the page. */
    fun emitAlert(kind: String, id: String, title: String) {
        event("alert", JSONObject().put("kind", kind).put("title", title).put("id", id))
    }
}

/** Persisted list of scheduled reminders/alarms/timers. */
/**
 * Streaming client for the Wyoming ASR server (whisper on the LAN).
 * Audio is pushed while the person is still talking, so the transcript comes
 * back right after they stop instead of after uploading the whole sentence.
 */
private class WyomingAsr(private val endpoint: String, langTag: String) {
    private val sock = Socket()
    private lateinit var out: java.io.OutputStream
    private lateinit var input: BufferedInputStream
    private val language = langTag.substringBefore('-').lowercase()

    fun open() {
        val uri = URI(endpoint)
        val host = uri.host ?: throw IllegalStateException("bad whisper url")
        val port = if (uri.port > 0) uri.port else 10300
        sock.connect(java.net.InetSocketAddress(host, port), 2500)
        sock.soTimeout = 8000      // a stuck server must not freeze the turn
        sock.tcpNoDelay = true
        out = sock.getOutputStream()
        input = BufferedInputStream(sock.getInputStream())
        send("{\"type\":\"transcribe\",\"data\":{\"language\":\"$language\"}}")
        send("{\"type\":\"audio-start\",\"data\":{\"rate\":16000,\"width\":2,\"channels\":1}}")
        Log.d("PAL9000", "[Whisper] streaming to $host:$port lang=$language")
    }

    private fun send(json: String) {
        out.write((json + "\n").toByteArray(Charsets.UTF_8))
        out.flush()
    }

    fun write(pcm: ByteArray) {
        send("{\"type\":\"audio-chunk\",\"data\":{\"rate\":16000,\"width\":2,\"channels\":1},\"payload_length\":${pcm.size}}")
        out.write(pcm)
        out.flush()
    }

    /** Close the utterance and wait for the transcript. */
    fun finish(): String? {
        send("{\"type\":\"audio-stop\",\"data\":{}}")
        // CPU whisper can take many seconds to transcribe a full sentence; an
        // 8 s read deadline cut it off mid-flight ("Read timed out" → no
        // transcript → "I didn't hear that"). Bump the socket timeout and the
        // overall deadline so a slow turn still lands.
        try { sock.soTimeout = 30000 } catch (e: Exception) { /* ignore */ }
        val deadline = System.currentTimeMillis() + 28000
        while (System.currentTimeMillis() < deadline) {
            val line = readLine() ?: break
            if (line.isBlank()) continue
            val ev = try { JSONObject(line) } catch (e: Exception) { continue }
            val dataLen = ev.optInt("data_length", 0)
            val payload = if (dataLen > 0) readN(dataLen) else null
            when (ev.optString("type")) {
                "transcript" -> {
                    val text = payload?.let { String(it, Charsets.UTF_8) }
                        ?.let { try { JSONObject(it).optString("text") } catch (e: Exception) { it } }
                    return text?.trim()
                }
                "error" -> {
                    Log.w("PAL9000", "[Whisper] server error: " + (payload?.let { String(it, Charsets.UTF_8) } ?: "?"))
                    return null
                }
            }
        }
        Log.w("PAL9000", "[Whisper] no transcript in time")
        return null
    }

    fun close() {
        try { sock.close() } catch (e: Exception) { /* ignore */ }
    }

    private fun readLine(): String? {
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b < 0) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) return sb.toString()
            if (b != '\r'.code) sb.append(b.toChar())
        }
    }

    private fun readN(n: Int): ByteArray {
        val b = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(b, off, n - off)
            if (r < 0) break
            off += r
        }
        return if (off == n) b else b.copyOf(off)
    }
}

class PalApp : android.app.Application() {
    var bridge: PalBridge? = null

    // The web panel lives with the process, not with the activity: keeping
    // the activity's onDestroy from killing it means the panel stays up while
    // Loona is in the background (it just shows cached settings).
    var server: PalServer? = null

    fun startServer(bridge: PalBridge): PalServer = synchronized(this) {
        val existing = server
        if (existing != null) {
            existing.bridge = bridge
            return existing
        }
        val srv = PalServer(this, bridge)
        srv.start()
        server = srv
        srv
    }
}

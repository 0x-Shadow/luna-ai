package com.pal9000.robot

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
import java.util.concurrent.ExecutorService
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

/**
Media domain: play/pause/next/prev, media apps (Spotify, YouTube Music), search & play inside apps.
 */
class MediaBridge(private val host: BridgeHost) {
    private val ctx: Context get() = host.hostCtx
    private fun resolve(requestId: String, ok: Boolean, json: String) = host.resolve(requestId, ok, json)
    private fun err(msg: String): String = host.err(msg)
    private fun event(name: String, json: JSONObject) = host.emitEvent(name, json)

    private val io: ExecutorService get() = host.io
    private val TAG = "PAL9000"

    private val mediaSessionBridge = MediaSessionBridge(ctx)

    fun youtube(requestId: String, p: JSONObject) {
        val q = p.optString("query", "").trim()
        // A query means "play it", not "show me a list". The old behaviour
        // opened the results page and stopped, which is why "play X" looked
        // like she had only searched. `play:false` keeps search-only.
        val play = p.optBoolean("play", q.isNotEmpty())
        // The vnd.youtube results deep link opens the real results list; the
        // https URL sometimes lands on the search suggestion overlay, which is
        // what left her "stuck on the search tab".
        val uri = if (q.isEmpty())
            Uri.parse("https://www.youtube.com")
        else
            Uri.parse("vnd.youtube://results?search_query=" + Uri.encode(q))
        val intent = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            ctx.startActivity(intent)
            Log.d(TAG, "[Intent] youtube $q")
        } catch (e: Exception) {
            resolve(requestId, false, err("nothing can open YouTube"))
            return
        }
        if (!play || q.isEmpty()) {
            resolve(requestId, true, JSONObject().put("launched", "youtube $q").toString())
            return
        }
        // Results render asynchronously: wait, then tap the first matching
        // result (scrolling if the list needs it). Resolve only once the tap
        // happened, so the reply can say honestly whether it started playing.
        io.execute {
            var r: Map<String, Any?> = emptyMap()
            for (i in 0 until 3) {
                Thread.sleep(if (i == 0) 2800L else 2000L)
                r = host.autoBridge.tapSearchResult(q)
                if (r["ok"] == true) break
            }
            var ok = r["ok"] == true
            // A tap that lands on the search box reports success but nothing
            // starts. Only claim playback when audio is really running.
            if (ok) {
                Thread.sleep(1200)
                if (!musicActive()) {
                    val retry = host.autoBridge.tapSearchResult(q)
                    if (retry["ok"] == true) Thread.sleep(1500)
                    r = retry
                }
                ok = musicActive()
            }
            if (ok) host.mediaWasPlaying = true
            Log.d(TAG, "[YouTube] autoplay '$q' → playing=$ok ${r["evidence"] ?: r["error"]}")
            Diag.add("YouTube '$q' → ${r["evidence"] ?: r["error"]}")
            resolve(requestId, true, JSONObject()
                .put("query", q)
                .put("playing", ok)
                .put("evidence", r["evidence"] ?: r["error"] ?: "")
                .toString())
        }
    }

    /**
     * "play despacito on spotify" — open Spotify's own search (deep link) and
     * tap the first matching row, which starts playback. Media keys alone
     * cannot choose a song, and sending the query to YouTube opened the wrong
     * app entirely.
     */
    fun spotify(requestId: String, p: JSONObject) {
        val q = p.optString("query", "").trim()
        val pkg = "com.spotify.music"
        val intent = if (q.isEmpty())
            ctx.packageManager.getLaunchIntentForPackage(pkg)
        else
            Intent(Intent.ACTION_VIEW, Uri.parse("spotify:search:" + Uri.encode(q))).setPackage(pkg)
        if (intent == null) {
            resolve(requestId, false, JSONObject().put("error", "spotify is not installed").toString())
            return
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            ctx.startActivity(intent)
        } catch (e: Exception) {
            resolve(requestId, false, err("spotify launch failed: ${e.message}"))
            return
        }
        if (q.isEmpty()) {
            resolve(requestId, true, JSONObject().put("launched", "Spotify").toString())
            return
        }
        Log.d(TAG, "[Spotify] search '$q'")
        io.execute {
            var r: Map<String, Any?> = emptyMap()
            for (i in 0 until 3) {
                // Spotify paints the search page before the result rows.
                Thread.sleep(if (i == 0) 5500L else 2500L)
                r = host.autoBridge.tapSearchResult(q, "spotify")
                if (r["ok"] == true) break
            }
            var ok = r["ok"] == true
            if (ok) host.mediaWasPlaying = true
            // Opening a result can load the track without starting it; make
            // sure audio is actually running before we claim it is playing.
            if (ok) {
                Thread.sleep(1500)
                if (!musicActive()) {
                    mediaSessionBridge.play()
                    Thread.sleep(600)
                }
                if (!musicActive()) {
                    host.autoBridge.pressPlay()
                    Thread.sleep(800)
                }
                ok = musicActive()
            }
            Log.d(TAG, "[Spotify] play '$q' → playing=$ok ${r["evidence"] ?: r["error"]}")
            Diag.add("Spotify '$q' → ${r["evidence"] ?: r["error"]}")
            resolve(requestId, ok, JSONObject()
                .put("query", q)
                .put("playing", ok)
                .put("evidence", r["evidence"] ?: r["error"] ?: "")
                .toString())
        }
    }
    fun musicActive(): Boolean = try {
        (ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager).isMusicActive
    } catch (e: Exception) {
        false
    }
    fun media(requestId: String, p: JSONObject) {
        val op = p.optString("op", "play")
        // Round 2: status / shuffle / repeat need the live session, no key fallback.
        if (op == "status") {
            val s = mediaSessionBridge.nowPlaying()
            resolve(requestId, true, JSONObject()
                .put("state", s["state"] ?: "unknown")
                .put("title", s["title"] ?: "")
                .put("artist", s["artist"] ?: "")
                .put("album", s["album"] ?: "")
                .put("app", s["app"] ?: "")
                .put("shuffle", s["shuffle"] ?: false)
                .put("repeat", s["repeat"] ?: false)
                .toString())
            return
        }
        if (op == "shuffle" || op == "repeat") {
            val on: Boolean? = if (p.has("on") && !p.isNull("on")) p.optBoolean("on") else null
            val resulting = if (op == "shuffle") mediaSessionBridge.setShuffle(on)
                            else mediaSessionBridge.setRepeat(on)
            if (resulting == null) {
                resolve(requestId, false, err("no media session to $op"))
            } else {
                resolve(requestId, true, JSONObject().put("op", op).put("on", resulting).toString())
            }
            return
        }
        // "Pause the music" must stay paused when she finishes the reply —
        // don't let the after-speech resume undo the user's own command. The
        // parked wake loop has to forget it too, or the next listen cycle
        // presses Play again a second later.
        if (op == "pause" || op == "stop") {
            host.mediaWasPlaying = false
            host.musicBeforeLoop = false
        }
        val result = try {
            when (op) {
                "play" -> mediaSessionBridge.play()
                "pause" -> mediaSessionBridge.pause()
                "next" -> mediaSessionBridge.nextTrack()
                "prev", "previous" -> mediaSessionBridge.previousTrack()
                "stop" -> mediaSessionBridge.stop()
                else -> mediaSessionBridge.play()
            }
        } catch (e: Exception) {
            Log.w(TAG, "[Media] session command $op failed: ${e.message}")
            false
        }
        // A cold-opened player accepts the key but stays paused. Verify and, if
        // it is still silent, press its own Play control.
        if (result && (op == "play" || op == "toggle")) {
            Thread.sleep(600)
            if (!musicActive()) {
                val tap = host.autoBridge.pressPlay()
                Log.d(TAG, "[Media] key ignored, tapped Play → $tap")
                Thread.sleep(600)
            }
        }
        if (result) {
            if (op == "play" || op == "toggle") host.mediaWasPlaying = true
            Log.d(TAG, "[Media] $op via session")
            resolve(requestId, true, JSONObject().put("op", op).put("session", true).toString())
        } else {
            // Fall back to media key events (same behaviour as before sessions existed).
            val key = when (op) {
                "pause" -> android.view.KeyEvent.KEYCODE_MEDIA_PAUSE
                "play" -> android.view.KeyEvent.KEYCODE_MEDIA_PLAY
                "toggle" -> android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                "next" -> android.view.KeyEvent.KEYCODE_MEDIA_NEXT
                "prev", "previous" -> android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS
                "stop" -> android.view.KeyEvent.KEYCODE_MEDIA_STOP
                else -> android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
            }
            try {
                val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, key))
                am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, key))
                Log.d(TAG, "[Media] $op via key-event fallback")
                resolve(requestId, true, JSONObject().put("op", op).put("session", false).toString())
            } catch (e: Exception) {
                resolve(requestId, false, err(e.message ?: "media key failed"))
            }
        }
    }


    /** App-control automation entry point: {method, payload} with methods
     * listApps, launchApp, snapshot, tapLabel, scroll, typeText, pressBack,
     * runTask, cancelTask. */

}

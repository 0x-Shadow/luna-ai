package com.pal9000.robot

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.Manifest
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

/**
Device controls: torch, brightness, volume, apps, open/search/dial/url, status/setup/battery.
 */
class DeviceBridge(private val host: BridgeHost) {
    companion object {
        private const val TAG = "PAL9000"
    }

    // ── app access control (user-picked allow list for app control) ──
    private fun appAccessPrefs() = ctx.getSharedPreferences("pal_app_access", Context.MODE_PRIVATE)
    fun appAccessEnabled(pkg: String): Boolean =
        appAccessPrefs().getBoolean(pkg, true)   // default: enabled

    /** All launcher apps with their access status. */
    fun setAppAccessEnabled(pkg: String, enabled: Boolean) {
        appAccessPrefs().edit().putBoolean(pkg, enabled).apply()
    }

    fun appsJson(): String {
        val pm = ctx.packageManager
        val arr = JSONArray()
        pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .forEach { ai -> arr.put(JSONObject().put("pkg", ai.activityInfo.packageName)) }
        return arr.toString()
    }
    fun appsWithAccessJson(): String {
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val acts = pm.queryIntentActivities(intent, 0)
        val arr = JSONArray()
        acts.sortedBy { it.loadLabel(pm).toString().lowercase() }.forEach { ai ->
            val pkg = ai.activityInfo.packageName
            arr.put(JSONObject()
                .put("label", ai.loadLabel(pm).toString())
                .put("pkg", pkg)
                .put("enabled", appAccessEnabled(pkg)))
        }
        return JSONObject().put("apps", arr).toString()
    }

    private val ctx: Context get() = host.hostCtx
    private fun resolve(requestId: String, ok: Boolean, json: String) = host.resolve(requestId, ok, json)
    private fun err(msg: String): String = host.err(msg)
    private fun event(name: String, json: JSONObject) = host.emitEvent(name, json)

    fun torch(requestId: String, p: JSONObject) {
        try {
            val on = p.optBoolean("on", true)
            val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as android.hardware.camera2.CameraManager
            val cameraId = cm.cameraIdList.firstOrNull { id ->
                cm.getCameraCharacteristics(id).get(android.hardware.camera2.CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            } ?: return resolve(requestId, false, err("no camera with flash"))
            cm.setTorchMode(cameraId, on)
            Log.d(TAG, "[Torch] $on")
            resolve(requestId, true, JSONObject().put("on", on).toString())
        } catch (e: Exception) {
            resolve(requestId, false, err(e.message ?: "torch failed"))
        }
    }
    fun brightness(requestId: String, p: JSONObject) {
        try {
            if (!Settings.System.canWrite(ctx)) {
                // Bounce straight to the permission screen instead of failing
                // with an error the person can't act on.
                try {
                    ctx.startActivity(
                        Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:" + ctx.packageName))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                } catch (e: Exception) { Log.w(TAG, "[Brightness] cannot open settings: $e") }
                return resolve(requestId, false, JSONObject()
                    .put("error", "allow 'Modify system settings' for PAL9000, then ask again").toString())
            }
            val cur = Settings.System.getInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128)
            val value = when {
                p.has("value") -> (p.optDouble("value", 0.5) * 255).toInt()
                p.optString("op") == "up" -> cur + 40
                p.optString("op") == "down" -> cur - 40
                else -> cur
            }.coerceIn(10, 255)
            Settings.System.putInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS, value)
            Log.d(TAG, "[Brightness] $value")
            resolve(requestId, true, JSONObject().put("value", value).toString())
        } catch (e: Exception) {
            resolve(requestId, false, err(e.message ?: "brightness failed"))
        }
    }
    fun volume(requestId: String, p: JSONObject) {
        try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val stream = when (p.optString("stream", "media")) {
                "alarm" -> AudioManager.STREAM_ALARM
                "ring" -> AudioManager.STREAM_RING
                else -> AudioManager.STREAM_MUSIC
            }
            val max = am.getStreamMaxVolume(stream)
            val op = p.optString("op")
            val level = when {
                p.has("value") -> (p.optDouble("value", 0.5) * max).toInt()
                op == "up" -> am.getStreamVolume(stream) + 1
                op == "down" -> am.getStreamVolume(stream) - 1
                op == "mute" -> 0
                else -> am.getStreamVolume(stream)
            }.coerceIn(0, max)
            am.setStreamVolume(stream, level, 0)
            Log.d(TAG, "[Volume] stream=$stream level=$level/$max")
            resolve(requestId, true, JSONObject().put("level", level).put("max", max).toString())
        } catch (e: Exception) {
            resolve(requestId, false, err(e.message ?: "volume failed"))
        }
    }
    fun openApp(requestId: String, p: JSONObject) {
        val q = p.optString("query", "").lowercase().trim()
        // Greek recognizers transliterate app names ("σποτιφάι", "γιουτούμπ") —
        // map the common ones back to the launcher label instead of failing.
        val raw = when {
            q.contains("σποτιφ") -> "spotify"
            q.contains("γιουτιουμπ") || q.contains("γιουτιούμπ") || q.contains("γιου τιουμπ") -> "youtube"
            q.contains("ινσταγκραμ") -> "instagram"
            else -> q
        }
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val acts = pm.queryIntentActivities(intent, 0)
        val labels = acts.map { it to it.loadLabel(pm).toString().lowercase() }
        // Spoken names are shorter than the launcher labels: "yt" means YouTube,
        // not "YT Music", and "youtube music" is that app spelled out.
        val queries = when {
            raw.isEmpty() -> listOf(raw)
            raw == "yt" || raw == "youtube" || raw == "you tube" || raw == "tube" -> listOf("youtube")
            raw.replace(" ", "") == "ytmusic" || raw == "youtube music" || raw == "yt music" ->
                listOf("yt music", "youtube music")
            raw == "insta" -> listOf("instagram")
            raw == "google" -> listOf("google")
            else -> listOf(raw)
        }
        var match: android.content.pm.ResolveInfo? = null
        for (q in queries) {
            match = labels.firstOrNull { it.second == q }?.first
                ?: labels.firstOrNull { it.second.startsWith(q) }?.first
                ?: labels.firstOrNull { it.second.contains(q) }?.first
                ?: labels.firstOrNull { it.second.split(Regex("[\\s\\-_.]+")).any { w -> w == q } }?.first
                ?: labels.firstOrNull { q.split(Regex("\\s+")).all { w -> it.second.contains(w) } }?.first
            if (match != null) break
        }
        if (match == null) {
            resolve(requestId, false, JSONObject().put("error", "no app matches '$raw'").toString())
            return
        }
        val pkg = match.activityInfo.packageName
        if (!appAccessEnabled(pkg)) {
            resolve(requestId, false, JSONObject()
                .put("error", "app access disabled: ${match.loadLabel(pm)}")
                .put("pkg", pkg).toString())
            return
        }
        val launch = pm.getLaunchIntentForPackage(pkg)
        if (launch == null) { resolve(requestId, false, err("cannot launch")); return }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        ctx.startActivity(launch)
        Log.d(TAG, "[App] opened ${match.loadLabel(pm)} ($pkg)")
        resolve(requestId, true, JSONObject().put("label", match.loadLabel(pm).toString()).put("pkg", pkg).toString())
    }

    /* ── intents: calls, links, search, navigation, media keys ── */
    fun launch(requestId: String, intent: Intent, label: String) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            ctx.startActivity(intent)
            Log.d(TAG, "[Intent] $label")
            resolve(requestId, true, JSONObject().put("launched", label).toString())
        } catch (e: Exception) {
            Log.e(TAG, "[Intent] $label failed: $e")
            resolve(requestId, false, err("nothing can open $label"))
        }
    }
    fun dial(requestId: String, p: JSONObject) {
        val number = p.optString("number", "").trim()
        val digits = number.filter { it.isDigit() || it == '+' }
        if (digits.length >= 3) {
            launch(requestId, Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(digits))), "dial $digits")
        } else {
            // "call mom" — open the dialer/contacts and let the tap finish it
            launch(requestId, Intent(Intent.ACTION_DIAL), "dialer")
        }
    }
    fun openUrl(requestId: String, p: JSONObject) {
        val url = p.optString("url", "").trim()
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            resolve(requestId, false, err("not a web url")); return
        }
        launch(requestId, Intent(Intent.ACTION_VIEW, Uri.parse(url)), url)
    }
    fun search(requestId: String, p: JSONObject) {
        val q = p.optString("query", "").trim()
        if (q.isEmpty()) { resolve(requestId, false, err("nothing to search")); return }
        launch(requestId,
            Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=" + Uri.encode(q))),
            "search $q")
    }
    fun navigate(requestId: String, p: JSONObject) {
        val to = p.optString("query", "").trim()
        if (to.isEmpty()) { resolve(requestId, false, err("nowhere to go")); return }
        // Prefer turn-by-turn Maps, fall back to a plain geo: intent
        val nav = Intent(Intent.ACTION_VIEW, Uri.parse("google.navigation:q=" + Uri.encode(to)))
            .setPackage("com.google.android.apps.maps")
        nav.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            ctx.startActivity(nav)
            resolve(requestId, true, JSONObject().put("launched", "navigate to $to").toString())
        } catch (e: Exception) {
            launch(requestId, Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(to))), "navigate $to")
        }
    }

    /** Is audio actually coming out of the music stream right now? */
    fun callLogJson(): String {
        val arr = JSONArray()
        try {
            val c = ctx.contentResolver.query(
                android.provider.CallLog.Calls.CONTENT_URI,
                arrayOf(android.provider.CallLog.Calls.NUMBER, android.provider.CallLog.Calls.CACHED_NAME,
                        android.provider.CallLog.Calls.TYPE, android.provider.CallLog.Calls.DATE),
                null, null, android.provider.CallLog.Calls.DATE + " DESC"
            )
            c?.use {
                var n = 0
                while (it.moveToNext() && n < 20) {
                    arr.put(JSONObject()
                        .put("number", it.getString(0) ?: "")
                        .put("name", it.getString(1) ?: "")
                        .put("type", it.getInt(2))
                        .put("at", it.getLong(3)))
                    n++
                }
            }
        } catch (e: SecurityException) {
            return JSONObject().put("error", "call log permission").toString()
        } catch (e: Exception) {
            return JSONObject().put("error", "call log unavailable").toString()
        }
        return JSONObject().put("calls", arr).toString()
    }
    fun openSettings(requestId: String, p: JSONObject) {
        val panel = p.optString("panel", "wifi")
        // Some panels don't exist on every OEM build — try the best target
        // first and fall back rather than failing with nothing to offer.
        val actions: List<String> = when (panel) {
            "wifi" -> listOf(Settings.ACTION_WIFI_SETTINGS)
            "bluetooth" -> listOf(Settings.ACTION_BLUETOOTH_SETTINGS, "android.settings.BLUETOOTH_SETTINGS")
            "sound" -> listOf(Settings.ACTION_SOUND_SETTINGS)
            "display" -> listOf(Settings.ACTION_DISPLAY_SETTINGS)
            "battery" -> listOf(Intent.ACTION_POWER_USAGE_SUMMARY, Settings.ACTION_SETTINGS)
            "apps" -> listOf(Settings.ACTION_APPLICATION_SETTINGS)
            "tts" -> listOf(
                "com.android.settings.TTS_SETTINGS",
                TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA,
                Settings.ACTION_SETTINGS
            )
            "voiceinput" -> listOf(Settings.ACTION_VOICE_INPUT_SETTINGS, Settings.ACTION_SETTINGS)
            "language" -> listOf(Settings.ACTION_LOCALE_SETTINGS)
            else -> listOf(Settings.ACTION_SETTINGS)
        }
        for (action in actions) {
            try {
                ctx.startActivity(Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                Log.d(TAG, "[Settings] $panel → $action")
                resolve(requestId, true, JSONObject()
                    .put("panel", panel).put("action", action).toString())
                return
            } catch (e: Exception) {
                Log.w(TAG, "[Settings] $panel: $action unavailable")
            }
        }
        resolve(requestId, false, err("no settings screen for $panel"))
    }
    fun setupJson(): String {
        val a11yOn = try {
            val am = ctx.getSystemService(Context.ACCESSIBILITY_SERVICE) as android.view.accessibility.AccessibilityManager
            (android.provider.Settings.Secure.getInt(
                ctx.contentResolver, android.provider.Settings.Secure.ACCESSIBILITY_ENABLED, 0) == 1) &&
                am.isEnabled &&
                (android.provider.Settings.Secure.getString(
                    ctx.contentResolver, android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: "")
                    .contains(ctx.packageName)
        } catch (e: Exception) { false }
        return JSONObject()
            .put("accessibility", a11yOn)
            .put("overlay", Settings.canDrawOverlays(ctx))
            .toString()
    }

    /** Open whichever phone setting is still missing (no computer needed). */
    fun openSetupSettings(requestId: String) {
        try {
            val i = if (!Settings.canDrawOverlays(ctx)) {
                Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + ctx.packageName))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            } else {
                Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            ctx.startActivity(i)
            resolve(requestId, true, "{}")
        } catch (e: Exception) {
            resolve(requestId, false, err(e.message ?: "cannot open settings"))
        }
    }
    fun statusJson(): String {
        // The page asks for status on every start: a good moment to unpack the
        // hotword model in the background instead of when music first plays.
        try { host.hotword.prepare() } catch (e: Exception) { /* engine logs it */ }
        val am = if (Build.VERSION.SDK_INT >= 31)
            (ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager).canScheduleExactAlarms() else true
        return JSONObject()
            .put("notifications", host.scheduleBridge.notificationsEnabled())
            .put("exactAlarms", am)
            .put("writeSettings", Settings.System.canWrite(ctx))
            .put("mic", ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
            .put("camera", ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            .put("overlay", Settings.canDrawOverlays(ctx))
            .put("sdk", Build.VERSION.SDK_INT)
            .toString()
    }
    fun vibrate(ms: Long) {
        val vm = ctx.getSystemService(Context.VIBRATOR_SERVICE) as android.os.Vibrator
        if (Build.VERSION.SDK_INT >= 26) {
            vm.vibrate(android.os.VibrationEffect.createOneShot(ms, android.os.VibrationEffect.DEFAULT_AMPLITUDE))
        } else {
            @Suppress("DEPRECATION")
            vm.vibrate(ms)
        }
    }

    /** Called when a scheduled item fires while the app is alive. */

}

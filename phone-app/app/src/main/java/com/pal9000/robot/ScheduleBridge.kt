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
import android.media.MediaPlayer
import android.media.AudioAttributes
import android.os.PowerManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
 * Timer/alarm/reminder scheduling, alert sound selection, LoonaAlerts,
 * AlertReceiver, BootReceiver.
 */
class ScheduleBridge(private val host: BridgeHost) {
    private val ctx: Context get() = host.hostCtx
    fun resolve(requestId: String, ok: Boolean, json: String) = host.resolve(requestId, ok, json)
    fun err(msg: String): String = host.err(msg)
    fun event(name: String, json: JSONObject) = host.emitEvent(name, json)

    companion object {
        private const val TAG = "PAL9000"
        const val ITEM_PREFIX = "pal."
        const val EXTRA_ID = "id"
        const val EXTRA_KIND = "kind"       // reminder | alarm | timer
        const val EXTRA_TITLE = "title"
    }

    fun schedule(requestId: String, kind: String, p: JSONObject) {
        val atMs = p.optLong("atMs", 0L)
        val title = p.optString("title", if (kind == "timer") "Timer" else kind.replaceFirstChar { it.uppercase() })
        val message = p.optString("message", title)
        val durationMs = p.optLong("ms", 0L)
        val whenMs = if (kind == "timer") System.currentTimeMillis() + durationMs else atMs
        if (whenMs <= 0) { resolve(requestId, false, err("no time")); return }

        try {
            LoonaAlerts.ensureChannels(ctx)
            val id = ITEM_PREFIX + kind + "-" + System.currentTimeMillis() + "-" + seq.incrementAndGet()
            val pi = alertPendingIntent(id, kind, title, message, whenMs)
            val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val exact = Build.VERSION.SDK_INT >= 31 && am.canScheduleExactAlarms()
            when {
                exact -> am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenMs, pi)
                else -> am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenMs, pi)
            }
            saveItem(id, kind, title, whenMs)
            Log.d(TAG, "[Schedule] $kind '$title' in ${whenMs - System.currentTimeMillis()}ms exact=$exact")
            val out = JSONObject()
                .put("id", id)
                .put("atMs", whenMs)
                .put("exact", exact)
                .put("notificationsEnabled", notificationsEnabled())
            resolve(requestId, true, out.toString())
        } catch (e: Exception) {
            Log.e(TAG, "[Schedule] failed: $e")
            resolve(requestId, false, err(e.message ?: "schedule failed"))
        }
    }

    fun cancel(requestId: String, p: JSONObject) {
        val kind = p.optString("kind", "reminder")
        val items = loadItems()
        var cancelled = 0
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val keep = JSONArray()
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            if (kind == "all" || item.optString("kind") == kind) {
                val pi = alertPendingIntent(
                    item.optString("id"), item.optString("kind"),
                    item.optString("title"), item.optString("title"), item.optLong("atMs")
                )
                am.cancel(pi)
                pi.cancel()
                cancelled++
            } else {
                keep.put(item)
            }
        }
        saveItems(keep)
        Log.d(TAG, "[Schedule] cancelled $cancelled ($kind)")
        resolve(requestId, true, JSONObject().put("cancelled", cancelled).toString())
    }

    fun alertPendingIntent(id: String, kind: String, title: String, message: String, atMs: Long): PendingIntent {
        val intent = Intent(ctx, AlertReceiver::class.java).apply {
            action = "com.pal9000.robot.ALERT"
            putExtra(EXTRA_ID, id)
            putExtra(EXTRA_KIND, kind)
            putExtra(EXTRA_TITLE, title)
            putExtra(EXTRA_TITLE + "_msg", message)
            putExtra("atMs", atMs)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(ctx, id.hashCode(), intent, flags)
    }

    fun notificationsEnabled(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    // ── schedule store (shared prefs) ──
    fun loadItems(): JSONArray = ScheduleStore.load(ctx)
    fun saveItems(arr: JSONArray) = ScheduleStore.save(ctx, arr)

    fun saveItem(id: String, kind: String, title: String, atMs: Long) {
        val arr = ScheduleStore.load(ctx)
        arr.put(JSONObject().put("id", id).put("kind", kind).put("title", title).put("atMs", atMs))
        ScheduleStore.save(ctx, arr)
    }

    fun removeItem(id: String) = ScheduleStore.remove(ctx, id)

    // ── T9: voice timer management ─────────────────────────────────
    fun timerList(requestId: String) {
        val now = System.currentTimeMillis()
        val arr = loadItems()
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            out.put(JSONObject()
                .put("title", o.optString("title"))
                .put("kind", o.optString("kind", "reminder"))
                .put("atMs", o.optLong("atMs", 0))
                .put("remainingMs", o.optLong("atMs", 0) - now))
        }
        resolve(requestId, true, JSONObject().put("items", out).toString())
    }

    fun timerCancel(requestId: String, p: JSONObject) {
        val items = loadItems()
        val m = matchScheduleItem(items, p.optString("name", ""))
        if (m == null) { resolve(requestId, true, JSONObject().put("cancelled", 0).toString()); return }
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val keep = JSONArray()
        for (i in 0 until items.length()) {
            val o = items.getJSONObject(i)
            if (o.optString("id") != m.optString("id")) keep.put(o)
        }
        am.cancel(alertPendingIntent(
            m.optString("id"), m.optString("kind"), m.optString("title"), m.optString("title"), m.optLong("atMs")))
        saveItems(keep)
        resolve(requestId, true, JSONObject().put("cancelled", 1).put("title", m.optString("title")).toString())
    }

    /** Round 2: "snooze" — re-arm the last fired alert a few minutes out. */
    fun snooze(requestId: String, p: JSONObject) {
        LoonaAlerts.stopRing()
        val minutes = p.optInt("minutes", 9)
        val last = ctx.getSharedPreferences(LoonaAlerts.LAST_ALERT_PREFS, Context.MODE_PRIVATE)
            .getString("title", "") ?: ""
        val title = if (last.isBlank()) "Alarm" else "Snoozed: $last"
        val at = snoozeAtMs(System.currentTimeMillis(), minutes)
        val payload = JSONObject()
            .put("title", title)
            .put("message", if (last.isBlank()) title else last)
            .put("atMs", at)
        schedule(requestId, "reminder", payload)
    }

    /** Silence a currently ringing alert beep ("stop" while it rings). */
    fun stopAlert(requestId: String) {
        LoonaAlerts.stopRing()
        resolve(requestId, true, JSONObject().put("stopped", true).toString())
    }

}

/** Snooze target time, clamped to 1–60 minutes. Pure — unit-tested. */
internal fun snoozeAtMs(nowMs: Long, minutes: Int): Long =
    nowMs + minutes.coerceIn(1, 60) * 60_000L

/** Case- and accent-insensitive substring match on item titles, preferring
 *  kind == "timer" when both a reminder and timer match. Null on no match
 *  or empty name. */
internal fun matchScheduleItem(items: JSONArray, name: String): JSONObject? {
    fun d(s: String) = java.text.Normalizer.normalize(s, java.text.Normalizer.Form.NFD)
        .replace(Regex("\\p{M}+"), "")
    val nd = d(name.trim().lowercase(Locale.US))
    if (nd.isBlank()) return null
    val found = (0 until items.length())
        .map { items.getJSONObject(it) }
        .filter { d(it.optString("title").lowercase(Locale.US)).contains(nd) }
    return found.filter { it.optString("kind") == "timer" }.firstOrNull() ?: found.firstOrNull()
}

object ScheduleStore {
    private const val STORE = "pal_schedule"

    fun load(ctx: Context): JSONArray {
        val raw = ctx.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString("items", "[]") ?: "[]"
        return try { JSONArray(raw) } catch (e: Exception) { JSONArray() }
    }

    fun save(ctx: Context, arr: JSONArray) {
        ctx.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().putString("items", arr.toString()).apply()
    }

    fun remove(ctx: Context, id: String) {
        val arr = load(ctx)
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            if (o.optString("id") != id) out.put(o)
        }
        save(ctx, out)
    }
}

/** True when a fired alert kind should play the alarm sound, not the notification sound. */
internal fun isAlarmKind(kind: String): Boolean = kind == "alarm"

object LoonaAlerts {
    private const val TAG = "PAL9000"
    private const val CHANNEL_REMINDERS = "loona_reminders"
    private const val CHANNEL_ALARMS = "loona_alarms"
    const val LAST_ALERT_PREFS = "pal_last_alert"

    // Currently ringing beep (if any) so voice "stop" can silence it.
    @Volatile private var ringPlayer: MediaPlayer? = null
    @Volatile private var ringWakeLock: PowerManager.WakeLock? = null
    @Volatile private var ringFocusAm: AudioManager? = null
    private val ringFocusListener = AudioManager.OnAudioFocusChangeListener { /* beeps are short; ignore loss */ }

    /** Release player + wake lock + audio focus exactly once. */
    @Synchronized
    private fun cleanupRing(reason: String) {
        val mp = ringPlayer; ringPlayer = null
        val wl = ringWakeLock; ringWakeLock = null
        val am = ringFocusAm; ringFocusAm = null
        if (mp == null && wl == null && am == null) return
        Log.d(TAG, "[Alert] ring cleanup ($reason)")
        try { mp?.stop() } catch (e: Exception) { /* already stopped */ }
        try { mp?.release() } catch (e: Exception) { /* ignore */ }
        try { if (wl?.isHeld == true) wl.release() } catch (e: Exception) { /* ignore */ }
        try { am?.abandonAudioFocus(ringFocusListener) } catch (e: Exception) { /* ignore */ }
    }

    fun stopRing() = cleanupRing("stopped by voice")

    fun post(ctx: Context, kind: String, id: String, title: String, message: String) {
        ensureChannels(ctx)
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = if (kind == "alarm") CHANNEL_ALARMS else CHANNEL_REMINDERS
        val sound = RingtoneManager.getDefaultUri(
            if (isAlarmKind(kind)) RingtoneManager.TYPE_ALARM else RingtoneManager.TYPE_NOTIFICATION)
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            android.app.Notification.Builder(ctx, channel)
        } else {
            @Suppress("DEPRECATION")
            android.app.Notification.Builder(ctx)
        }
        val notification = builder
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(if (title.isBlank()) "Loona" else title)
            .setContentText(message)
            .setAutoCancel(true)
            .setVibrate(longArrayOf(0, 350, 250, 350))
            .setSound(sound)
            .build()
        // Remember what fired so voice "snooze" can re-arm it.
        ctx.getSharedPreferences(LAST_ALERT_PREFS, Context.MODE_PRIVATE).edit()
            .putString("title", title).putString("kind", kind).apply()
        try {
            val enabled = Build.VERSION.SDK_INT < 33 ||
                ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (enabled) nm.notify(id.hashCode(), notification)
            else Log.w(TAG, "[Alert] notifications disabled — $title")
            // Guaranteed ring on the ALARM stream: on this device STREAM_NOTIFICATION is
            // muted and the default alarm_alert tone file is missing, so play a bundled
            // beep when an alarm/timer actually fires.
            if (kind == "alarm") ringAlarm(ctx)
        } catch (e: Exception) {
            Log.e(TAG, "[Alert] notify failed: $e")
        }
        ScheduleStore.remove(ctx, id)
        Log.d(TAG, "[Alert] posted $kind: $title")
    }

    /** Plays a bundled alarm beep on the ALARM stream so timers actually ring. */
    private fun ringAlarm(ctx: Context) {
        cleanupRing("replaced")
        try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
            ringFocusAm = am
            val focus = am.requestAudioFocus(ringFocusListener, android.media.AudioAttributes.USAGE_ALARM,
                android.media.AudioManager.AUDIOFOCUS_GAIN)
            Log.d(TAG, "[Alert] ringAlarm audioFocus=$focus")
            am.setStreamVolume(android.media.AudioManager.STREAM_ALARM, am.getStreamMaxVolume(android.media.AudioManager.STREAM_ALARM), 0)
            val mp = MediaPlayer.create(ctx, R.raw.alarm_beep)
            if (mp == null) {
                Log.e(TAG, "[Alert] ringAlarm MediaPlayer.create returned null")
                cleanupRing("create failed")
                return
            }
            ringPlayer = mp
            Log.d(TAG, "[Alert] ringAlarm playing bundled beep")
            val attr = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            mp.setAudioAttributes(attr)
            // Loop until dismissed (voice "stop", snooze, or the 60 s cap):
            // a single ~4 s beep was "setting OK, never told me it finished".
            mp.setLooping(true)
            // keep the device awake while the beep plays
            val wl = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Loona:alarm")
            ringWakeLock = wl
            wl.acquire(65_000)
            mp.setOnCompletionListener { cleanupRing("playback complete") }
            mp.setOnErrorListener { _, _, _ -> cleanupRing("playback error"); true }
            mp.start()
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                { cleanupRing("ring timeout 60s") }, 60_000)
        } catch (e: Exception) {
            Log.e(TAG, "[Alert] ring failed: $e")
            cleanupRing("exception")
        }
    }

    fun ensureChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_REMINDERS) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_REMINDERS, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Loona reminders"
                    enableVibration(true)
                })
        }
        if (nm.getNotificationChannel(CHANNEL_ALARMS) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ALARMS, "Alarms", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Loona alarms"
                    enableVibration(true)
                    setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), null)
                })
        }
    }
}

/** Fires when a reminder/alarm/timer comes due (app may be dead). */
class AlertReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(PalBridge.EXTRA_ID) ?: return
        val kind = intent.getStringExtra(PalBridge.EXTRA_KIND) ?: "reminder"
        val title = intent.getStringExtra(PalBridge.EXTRA_TITLE) ?: "Loona"
        val message = intent.getStringExtra(PalBridge.EXTRA_TITLE + "_msg") ?: title
        Log.d("PAL9000", "[Alert] fired $kind: $title")
        // Timers ring like alarms — the user asked the countdown to ring.
        val alertKind = if (kind == "timer") "alarm" else kind
        LoonaAlerts.post(context, alertKind, id, title, message)
        // If the app is alive, let the face react too.
        (context.applicationContext as? PalApp)?.bridge?.emitAlert(kind, id, title)
    }
}

/** Holds the bridge so AlertReceiver can reach a live page. */
/** Kiosk: bring Loona back up on its own after a reboot or an update. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED &&
            action != "android.intent.action.QUICKBOOT_POWERON") return
        try {
            // Start the UI.
            val i = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
            // Keep the wake-word loop and the LAN panel alive across reboots.
            com.pal9000.robot.BrainService.ensureRunning(context)
            com.pal9000.robot.PanelService.ensureRunning(context)
            Log.d("PAL9000", "[Boot] Loona started ($action)")
        } catch (e: Exception) {
            Log.w("PAL9000", "[Boot] cannot start: ${e.message}")
        }
    }
}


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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * Home Assistant domain: state queries, service calls, todos, calendar,
 * notification fan-out, discovery, login.
 */
class HaBridge(private val host: BridgeHost) {
    private val ctx: Context get() = host.hostCtx
    fun resolve(requestId: String, ok: Boolean, json: String) = host.resolve(requestId, ok, json)
    fun err(msg: String): String = host.err(msg)
    fun event(name: String, json: JSONObject) = host.emitEvent(name, json)

    companion object {
        private const val TAG = "PAL9000"

        /** Home Assistant domains voice/panel commands may call. Deliberately
         *  excludes homeassistant (restart), shell_command, python_script,
         *  hassio, recorder and the other admin surfaces. */
        val HA_ALLOWED_DOMAINS = setOf(
            "light", "switch", "climate", "cover", "fan", "media_player",
            "lock", "scene", "script", "input_boolean", "vacuum"
        )
        val HA_SERVICE_RE = Regex("^[a-z0-9_]{1,64}$")
    }

    private val io: ExecutorService get() = host.io
    private val mainHandler: android.os.Handler get() = host.mainHandler

    fun haPrefs() = ctx.getSharedPreferences("pal_ha", Context.MODE_PRIVATE)

    /** Backoff after HA bans this phone: skip network calls until this time. */
    @Volatile private var haBannedUntil = 0L

    /**
     * Home Assistant bridge. Actions:
     *   config  {url, token}          → save (empty token keeps the stored one)
     *   states  {}                    → GET /api/states (id, name, domain, state)
     *   call    {domain, service, target, value, item, message, title}
     *                                 → POST /api/services/{domain}/{service}
     *   todo    {op, target, item}    → shopping list: add / items / remove / clear
     *   notify  {service, message, title}
     *                                 → POST /api/services/notify/{service}
     *   calendar {target, startDay, days}
     *                                 → GET /api/calendars/{entity}?start&end
     * target is matched against friendly names (Greek/English, accent-insensitive);
     * null target = every entity of that domain.
     */
    fun ha(requestId: String, p: JSONObject) {
        when (p.optString("action", "call")) {
            "config" -> {
                val saveUrl = p.has("url")
                val saveToken = p.has("token") && p.optString("token").isNotBlank()
                val saveNotify = p.has("notify")
                if (p.has("resetNotify")) {
                    haPrefs().edit().remove("notify").apply()
                }
                if (saveUrl || saveToken || saveNotify) {
                    val e = haPrefs().edit()
                    if (saveUrl) e.putString("url", haNormalizeUrl(p.optString("url")))
                    // Which notify service "send me the list" uses. Blank = auto
                    // (walked in order by haNotifyCandidates so one dead
                    // registration can't sink the send, see haNotify).
                    if (saveNotify) e.putString("notify", p.optString("notify").trim().removePrefix("notify."))
                    if (saveToken) {
                        // A pasted long-lived token never expires: drop any old session.
                        e.putString("token", p.optString("token").trim())
                        e.remove("refresh")
                        e.putLong("expires", 0L)
                    }
                    e.apply()
                    haStatesCache = null   // new server/token: drop cached entities
                    haBannedUntil = 0L     // user reconfigured: allow retry
                    Diag.add("home assistant: config saved")
                }
                resolve(requestId, true, haConfigJson())
            }
            "test" -> io.execute { haTest(requestId) }
            "login" -> io.execute { haLogin(requestId, p) }
            "discover" -> haDiscover(requestId)
            "states" -> io.execute { haStates(requestId) }
            "state"  -> io.execute { haState(requestId, p) }
            "call"   -> io.execute { haCall(requestId, p) }
            "todo"   -> io.execute { haTodo(requestId, p) }
            "notify" -> io.execute { haNotify(requestId, p) }
            "notifyTargets" -> io.execute { haNotifyTargets(requestId) }
            "calendar" -> io.execute { haCalendar(requestId, p) }
            "calendar_create" -> io.execute { haCalendarCreate(requestId, p) }
            else -> resolve(requestId, false, err("unknown ha action"))
        }
    }

    fun haConfigJson(): String = JSONObject()
        .put("url", haPrefs().getString("url", "") ?: "")
        .put("hasToken", !(haPrefs().getString("token", "") ?: "").isBlank())
        .put("signedIn", !(haPrefs().getString("refresh", "") ?: "").isBlank())
        .put("notify", haPrefs().getString("notify", "") ?: "")
        .toString()

    /** Entity list kept for a minute: every command used to download all
     *  states first, which was the slow part. */
    private data class HaCache(val at: Long, val json: JSONArray)
    @Volatile private var haStatesCache: HaCache? = null

    fun haStatesRaw(base: String, force: Boolean = false): JSONArray {
        val c = haStatesCache
        if (!force && c != null && System.currentTimeMillis() - c.at < 60_000) return c.json
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) throw IllegalStateException("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min)")
        var conn: HttpURLConnection? = null
        try {
            conn = haConn("$base/api/states", "GET", null)
            val code = conn.responseCode
            if (code == 403) { haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000; throw IllegalStateException("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.") }
            if (code !in 200..299) throw IllegalStateException("home assistant answered $code")
            val arr = JSONArray(haRead(conn))
            haStatesCache = HaCache(System.currentTimeMillis(), arr)
            return arr
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    /** Find the Home Assistant server on the local network (zeroconf), so the
     *  URL never has to be typed — the companion app uses the same record. */
    fun haDiscover(requestId: String) {
        val nsd = ctx.getSystemService(Context.NSD_SERVICE) as android.net.nsd.NsdManager
        val done = java.util.concurrent.atomic.AtomicBoolean(false)
        var listener: android.net.nsd.NsdManager.DiscoveryListener? = null
        var timeout: Runnable? = null

        fun finish(ok: Boolean, payload: String?) {
            if (!done.compareAndSet(false, true)) return
            try { listener?.let { nsd.stopServiceDiscovery(it) } } catch (e: Exception) { }
            timeout?.let { mainHandler.removeCallbacks(it) }
            if (ok) resolve(requestId, true, payload ?: "{}")
            else resolve(requestId, false, err(payload ?: "home assistant not found"))
        }

        listener = object : android.net.nsd.NsdManager.DiscoveryListener {
            override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) =
                finish(false, "zeroconf blocked (error $errorCode)")
            override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) { }
            override fun onDiscoveryStarted(serviceType: String?) { }
            override fun onDiscoveryStopped(serviceType: String?) { }
            override fun onServiceLost(info: android.net.nsd.NsdServiceInfo?) { }
            override fun onServiceFound(info: android.net.nsd.NsdServiceInfo) {
                if (done.get()) return
                try {
                    nsd.resolveService(info, object : android.net.nsd.NsdManager.ResolveListener {
                        override fun onResolveFailed(i: android.net.nsd.NsdServiceInfo?, errorCode: Int) { }
                        override fun onServiceResolved(r: android.net.nsd.NsdServiceInfo) {
                            if (done.get()) return
                            val raw = r.host?.hostAddress ?: return
                            // IPv6 needs brackets inside a URL, and a %zone
                            // suffix (link-local) is not URL-legal at all —
                            // without this a v6 result saves a broken URL.
                            val host = raw.substringBefore('%')
                            val url = "http://" +
                                (if (host.contains(':')) "[$host]" else host) +
                                ":${r.port}"
                            val e = haPrefs().edit()
                            if ((haPrefs().getString("url", "") ?: "").isBlank()) e.putString("url", url)
                            e.apply()
                            haStatesCache = null
                            Diag.add("home assistant found at $url")
                            finish(true, JSONObject().put("url", url).put("name", r.serviceName).toString())
                        }
                    })
                } catch (e: Exception) { /* keep listening */ }
            }
        }

        timeout = Runnable { finish(false, "not found in 6 s — type the IP instead") }
        mainHandler.postDelayed(timeout, 6500)
        try {
            nsd.discoverServices("_home-assistant._tcp", android.net.nsd.NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            finish(false, e.message ?: "discovery failed")
        }
    }

    /** "homeassistant.local:8123" → "http://homeassistant.local:8123"; strip /api and slashes. */
    fun haNormalizeUrl(raw: String): String {
        var u = raw.trim().trimEnd('/')
        if (u.isBlank()) return ""
        if (!u.startsWith("http://") && !u.startsWith("https://")) u = "http://$u"
        if (u.endsWith("/api")) u = u.removeSuffix("/api")
        return u
    }

    /** This phone's LAN address, so an HA ban notice can name the right IP. */
    fun localIp(): String {
        return try {
            java.net.NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }
                .filterIsInstance<java.net.Inet4Address>()
                .firstOrNull { it.isSiteLocalAddress }
                ?.hostAddress ?: "this phone"
        } catch (e: Exception) { "this phone" }
    }

    /**
     * Sign in with the account that is already on the phone's Home Assistant:
     * POST /auth/login_flow → /auth/login_flow/{id} → /auth/token, then keep
     * the access token fresh with the refresh token. No token copying needed.
     */
    fun haLogin(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("find the server first")); return }
        val user = p.optString("username", "").trim()
        val pass = p.optString("password", "")
        if (user.isBlank() || pass.isBlank()) { resolve(requestId, false, err("username and password required")); return }
        val clientId = "$base/"
        try {
            val flow = haPost("$base/auth/login_flow", JSONObject()
                .put("client_id", clientId)
                // HA expects the handler as [name, extra], not a bare string.
                .put("handler", JSONArray().put("homeassistant").put(JSONObject.NULL))
                .put("redirect_uri", clientId))
            val flowId = flow.optString("flow_id")
            if (flowId.isBlank()) { resolve(requestId, false, err("login flow refused")); return }
            val step = haPost("$base/auth/login_flow/$flowId", JSONObject()
                .put("client_id", clientId).put("username", user).put("password", pass))
            val type = step.optString("type")
            if (type != "create_entry") {
                // HA answers 200 + {type:"form"} for bad credentials and for
                // extra steps (MFA). errors.base carries the real reason —
                // listing the error *keys* used to print "login rejected: base".
                val errors = step.optJSONObject("errors")
                val base = errors?.optString("base") ?: ""
                val stepId = step.optString("step_id", "")
                resolve(requestId, false, err(when {
                    base == "invalid_auth" -> "wrong username or password"
                    base.isNotBlank() -> "login failed: $base"
                    stepId.isNotBlank() && stepId != "init" && stepId != "login" ->
                        "extra step needed ($stepId) — paste a long-lived token instead"
                    else -> "login failed — check username and password"
                }))
                return
            }
            val code = step.optString("result")
            val tok = haPostForm("$base/auth/token", mapOf(
                "grant_type" to "authorization_code",
                "code" to code,
                "client_id" to clientId))
            storeHaTokens(tok)
            Diag.add("home assistant: signed in")
            resolve(requestId, true, JSONObject().put("signedIn", true).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] login failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "login failed"))
        }
    }

    fun storeHaTokens(tok: JSONObject) {
        val access = tok.optString("access_token", "")
        val e = haPrefs().edit()
        if (access.isNotBlank()) e.putString("token", access)
        val refresh = tok.optString("refresh_token", "")
        if (refresh.isNotBlank()) e.putString("refresh", refresh)
        val ttl = tok.optLong("expires_in", 0L)
        e.putLong("expires", if (ttl > 0) System.currentTimeMillis() + ttl * 1000 else 0L)
        e.apply()
    }

    /** Access token, refreshed with the stored refresh token when it is old. */
    fun haAccessToken(force: Boolean = false): String {
        val p = haPrefs()
        val tok = p.getString("token", "") ?: ""
        val exp = p.getLong("expires", 0L)
        val refresh = p.getString("refresh", "") ?: ""
        if (!force && tok.isNotBlank() && (exp == 0L || System.currentTimeMillis() < exp - 60_000)) return tok
        if (refresh.isBlank()) return tok
        synchronized(this) {
            val p2 = haPrefs()
            val tok2 = p2.getString("token", "") ?: ""
            val exp2 = p2.getLong("expires", 0L)
            if (!force && tok2.isNotBlank() && (exp2 == 0L || System.currentTimeMillis() < exp2 - 60_000)) return tok2
            val base = p2.getString("url", "") ?: ""
            if (base.isBlank()) return tok2
            return try {
                val t = haPostForm("$base/auth/token", mapOf(
                    "grant_type" to "refresh_token",
                    "refresh_token" to refresh,
                    "client_id" to "$base/"))
                storeHaTokens(t)
                t.optString("access_token", tok2)
            } catch (e: Exception) {
                Log.w(TAG, "[HA] token refresh failed: ${e.message}")
                Diag.add("home assistant: token refresh failed — ${e.message}")
                tok2
            }
        }
    }

    fun haPost(url: String, body: JSONObject): JSONObject =
        haPostRaw(url, "application/json", body.toString())

    /**
     * POST form-encoded — the only encoding /auth/token accepts. aiohttp's
     * request.post() returns an empty form for any other content type, so a
     * JSON body arrives at HA as if nothing was sent and it answers
     * 400 "Invalid client id" (login then fails after the password was right).
     */
    fun haPostForm(url: String, fields: Map<String, String>): JSONObject =
        postResponse(HaHttp.postForm(url, fields))

    fun haPostRaw(url: String, contentType: String, body: String): JSONObject =
        postResponse(HaHttp.post(url, contentType, body))

    /** Apply HA-specific error semantics to a HaHttp.Resp (ban backoff,
     *  non-2xx failure) and parse the body as JSON. */
    fun postResponse(r: HaHttp.Resp): JSONObject {
        if (r.code == 403) {
            haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
            throw IllegalStateException("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.")
        }
        if (r.code !in 200..299) throw IllegalStateException("home assistant answered ${r.code} ${r.body.take(120)}")
        return JSONObject(r.body)
    }

    /** Settings "Test": proves the URL + token work and reports what HA knows. */
    fun haTest(requestId: String) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant url not set")); return }
        if (haAccessToken().isBlank()) {
            resolve(requestId, false, err("not signed in — enter your Home Assistant account")); return
        }
        var conn: HttpURLConnection? = null
        try {
            conn = haConn("$base/api/", "GET", null)
            val code = conn.responseCode
            if (code == 401) {
                resolve(requestId, false, err("token rejected — create a new long-lived token")); return
            }
            if (code == 403) {
                haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
                // HA answers 403 to *everything* from a banned address, so this is
                // never a token problem — say what actually fixes it.
                resolve(requestId, false, err("Home Assistant has banned ${localIp()}. Fix: (1) delete that IP's entry in ip_bans.yaml and restart HA, or (2) change the phone's Wi-Fi IP, or (3) set ip_ban_enabled: false in configuration.yaml.")); return
            }
            if (code !in 200..299) {
                resolve(requestId, false, err("home assistant answered $code")); return
            }
            haRead(conn); conn.disconnect(); conn = null
            val arr = haStatesRaw(base, force = true)
            val sample = JSONArray()
            var lights = 0
            for (i in 0 until arr.length()) {
                val st = arr.getJSONObject(i)
                val id = st.optString("entity_id")
                if (id.startsWith("light.") || id.startsWith("switch.")) lights++
                if (sample.length() < 6 &&
                    (id.startsWith("light.") || id.startsWith("switch.") || id.startsWith("climate."))) {
                    val nm = (st.optJSONObject("attributes") ?: JSONObject()).optString("friendly_name", id)
                    sample.put(nm)
                }
            }
            resolve(requestId, true, JSONObject()
                .put("url", base).put("entities", arr.length()).put("controllable", lights)
                .put("sample", sample).toString())
        } catch (e: java.net.UnknownHostException) {
            resolve(requestId, false, err("cannot find ${base.removePrefix("http://").removePrefix("https://").substringBefore("/").substringBefore(":")} — use the home assistant IP, e.g. http://192.168.1.50:8123"))
        } catch (e: Exception) {
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    fun haConn(url: String, method: String, body: String?): HttpURLConnection {
        val token = haAccessToken()
        val c = URL(url).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.connectTimeout = 5000
        c.readTimeout = 10_000
        c.setRequestProperty("Authorization", "Bearer $token")
        c.setRequestProperty("Content-Type", "application/json")
        if (body != null) {
            c.doOutput = true
            OutputStreamWriter(c.outputStream, Charsets.UTF_8).use { it.write(body) }
        }
        return c
    }

    fun haRead(c: HttpURLConnection): String =
        BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { it.readText() }

    fun haStates(requestId: String) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        try {
            val arr = haStatesRaw(base)
            val out = JSONArray()
            for (i in 0 until arr.length()) {
                val st = arr.getJSONObject(i)
                val id = st.optString("entity_id")
                val attrs = st.optJSONObject("attributes") ?: JSONObject()
                val name = attrs.optString("friendly_name", id)
                out.put(JSONObject()
                    .put("id", id)
                    .put("name", name)
                    .put("domain", id.substringBefore('.', ""))
                    .put("state", st.optString("state")))
            }
            resolve(requestId, true, JSONObject().put("entities", out).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] states failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        }
    }

    /** Resolve a spoken target to entity ids within the domain(s).
     *  Shared by service calls and read-only state queries. */
    fun haResolveIds(arr: JSONArray, domain: String, target: String): JSONArray {
        val ids = JSONArray()
        val needle = haNormalize(target)
        // Most wall switches here are Sonoff *switches*, not light.* entities,
        // so a named light also searches switches. Unnamed "all lights"
        // stays inside the requested domain — otherwise it would flip
        // every plug in the house.
        val domains = if (target.isBlank()) setOf(domain) else when (domain) {
            "light" -> setOf("light", "switch", "input_boolean")
            "switch" -> setOf("switch", "light", "input_boolean")
            "cover" -> setOf("cover", "switch")
            else -> setOf(domain)
        }
        val exact = JSONArray()
        val loose = JSONArray()
        for (i in 0 until arr.length()) {
            val st = arr.getJSONObject(i)
            val id = st.optString("entity_id")
            val dom = id.substringBefore('.', "")
            if (dom !in domains) continue
            if (target.isBlank()) { ids.put(id); continue }
            val attrs = st.optJSONObject("attributes") ?: JSONObject()
            val name = haNormalize(attrs.optString("friendly_name", id))
            // "bedroom" must not also hit "parent bedroom": exact names win.
            when {
                name == needle || haNormalize(id) == needle -> exact.put(id)
                name.contains(needle) || needle.contains(name) || haNormalize(id).contains(needle) -> loose.put(id)
            }
        }
        if (exact.length() > 0) {
            for (i in 0 until exact.length()) ids.put(exact.getString(i))
        } else {
            for (i in 0 until loose.length()) ids.put(loose.getString(i))
        }
        return ids
    }

    fun haCall(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) { resolve(requestId, false, err("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min). Clear ip_bans.yaml or use a different phone IP.")); return }
        val domain = p.optString("domain", "light").trim().lowercase()
        val service = p.optString("service", "turn_on").trim().lowercase()
        val target = p.optString("target", "").trim()
        // Only the domains a person actually commands are callable. Without this
        // a stray @@ACTION from the model (or the LAN panel) could restart Home
        // Assistant or run a shell command.
        if (domain !in HA_ALLOWED_DOMAINS) {
            resolve(requestId, false, err("not allowed to call $domain services")); return
        }
        if (!HA_SERVICE_RE.matches(service)) {
            resolve(requestId, false, err("not allowed to call $domain.$service")); return
        }
        var conn: HttpURLConnection? = null
        try {
            // Resolve the spoken target ("kitchen", "κουζίνα") to entity ids.
            val ids = JSONArray()
            val single = p.optString("entity", "").trim()
            if (single.isNotBlank()) {
                // Panel toggles pass the exact entity — no name matching.
                ids.put(single)
            } else if (target.isNotBlank() || service == "set_temperature") {
                val arr = haStatesRaw(base)
                val matched = haResolveIds(arr, domain, target)
                for (i in 0 until matched.length()) ids.put(matched.getString(i))
                if (ids.length() == 0) {
                    resolve(requestId, false, err("no $domain matched \"$target\"")); return
                }
                Diag.add("home assistant: $domain.$service → ${ids.length()} entity(ies) for \"$target\"")
            }
            val body = JSONObject()
            if (ids.length() > 0) body.put("entity_id", ids)
            if (service == "set_temperature") body.put("temperature", p.optInt("value", 21))
            // Round 2: light dimming — HA takes brightness 0-255, not a raw value.
            if (domain == "light" && p.has("value")) {
                val v = p.optInt("value", -1)
                if (v in 0..100) body.put("brightness", (v * 255 + 50) / 100)
            }
            if (domain == "light") {
                p.optString("color", "").trim().takeIf { it.isNotBlank() }?.let { body.put("color_name", it) }
            }
            // Payload fields a service needs beyond the entity (todo/add_item's
            // text, notify's message, …). Without these the app could call the
            // service but had nowhere to put the words.
            p.optString("item", "").trim().takeIf { it.isNotBlank() }?.let { body.put("item", it) }
            p.optString("message", "").takeIf { it.isNotBlank() }?.let { body.put("message", it) }
            p.optString("title", "").takeIf { it.isNotBlank() }?.let { body.put("title", it) }
            p.optInt("value", Int.MIN_VALUE).takeIf { it != Int.MIN_VALUE && service != "set_temperature" && domain != "light" }?.let { body.put("value", it) }
            p.optJSONObject("data")?.let { d -> d.keys().forEach { k -> body.put(k, d.get(k)) } }
            conn = haConn("$base/api/services/$domain/$service", "POST", body.toString())
            val code = conn.responseCode
            if (code == 403) {
                haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
                resolve(requestId, false, err("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.")); return
            }
            if (code !in 200..299) {
                val msg = try { conn.errorStream?.readBytes()?.decodeToString() ?: "" } catch (e: Exception) { "" }
                resolve(requestId, false, err("home assistant answered $code ${msg.take(120)}")); return
            }
            haRead(conn)   // drain: HA answers with the updated states
            Log.d(TAG, "[HA] $domain.$service -> ${ids.length()} entity(ies)")
            resolve(requestId, true, JSONObject()
                .put("domain", domain).put("service", service)
                .put("count", ids.length()).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] call failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    /** Read-only state query: {domain, target} → matching entities with
     *  current state. Never posts a service call. */

    /** Read-only list of notify services, so the settings screen can offer a
     *  choice of "my phone" instead of silently using the first one. */
    fun haNotifyTargets(requestId: String) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        try {
            val arr = haStatesRaw(base, force = true)
            val targets = JSONArray()
            for (i in 0 until arr.length()) {
                val st = arr.getJSONObject(i)
                val id = st.optString("entity_id")
                if (!id.startsWith("notify.")) continue
                val name = (st.optJSONObject("attributes") ?: JSONObject())
                    .optString("friendly_name", id.removePrefix("notify."))
                targets.put(JSONObject().put("service", id.removePrefix("notify.")).put("name", name))
            }
            resolve(requestId, true, JSONObject()
                .put("targets", targets)
                .put("saved", haPrefs().getString("notify", "") ?: "")
                .toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] notify list failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        }
    }
    fun haState(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val domain = p.optString("domain", "light")
        val target = p.optString("target", "").trim()
        try {
            val arr = haStatesRaw(base)
            val ids = haResolveIds(arr, domain, target)
            if (ids.length() == 0) {
                resolve(requestId, false, err("no $domain matched \"$target\"")); return
            }
            val idSet = mutableSetOf<String>()
            for (i in 0 until ids.length()) idSet.add(ids.getString(i))
            val out = JSONArray()
            for (i in 0 until arr.length()) {
                val st = arr.getJSONObject(i)
                val id = st.optString("entity_id")
                if (id !in idSet) continue
                val attrs = st.optJSONObject("attributes") ?: JSONObject()
                out.put(JSONObject()
                    .put("id", id)
                    .put("name", attrs.optString("friendly_name", id))
                    .put("domain", id.substringBefore('.', ""))
                    .put("state", st.optString("state"))
                    .put("unit", attrs.optString("unit_of_measurement", "")))
            }
            Diag.add("home assistant: state.$domain → ${out.length()} entity(ies) for \"$target\"")
            resolve(requestId, true, JSONObject().put("entities", out).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] state failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        }
    }

    /** POST /api/services/{path}, sharing the ban and error handling of haCall. */
    fun haPostService(base: String, path: String, body: String): String {
        var conn: HttpURLConnection? = null
        try {
            conn = haConn("$base/api/services/$path", "POST", body)
            val code = conn.responseCode
            if (code == 403) {
                haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
                throw IllegalStateException("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.")
            }
            if (code !in 200..299) {
                val msg = try { conn.errorStream?.readBytes()?.decodeToString() ?: "" } catch (e: Exception) { "" }
                throw IllegalStateException("home assistant answered $code ${msg.take(140)}")
            }
            // Raw text on purpose: plain service calls answer with a root JSON
            // array of changed states, ?return_response calls with an object —
            // each caller parses the shape it expects.
            return haRead(conn)
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    /** Which list a spoken name means. No name → todo.shopping_list, else the
     *  first todo entity (so a bare "my list" never reads every list at once). */
    fun haTodoEntity(base: String, target: String): String {
        val t = target.trim()
        if (t.startsWith("todo.")) return t
        val arr = haStatesRaw(base)
        val ids = haResolveIds(arr, "todo", t)
        if (t.isNotBlank()) {
            if (ids.length() == 0) throw IllegalStateException("no todo matched \"$t\"")
            return ids.getString(0)
        }
        for (i in 0 until arr.length()) {
            if (arr.getJSONObject(i).optString("entity_id") == "todo.shopping_list") return "todo.shopping_list"
        }
        if (ids.length() > 0) return ids.getString(0)
        throw IllegalStateException("no shopping list in home assistant")
    }

    fun haEntityName(base: String, id: String): String = try {
        val arr = haStatesRaw(base)
        var name = id.substringAfter('.')
        for (i in 0 until arr.length()) {
            val st = arr.getJSONObject(i)
            if (st.optString("entity_id") == id) {
                name = (st.optJSONObject("attributes") ?: JSONObject()).optString("friendly_name", name)
            }
        }
        name
    } catch (e: Exception) { id.substringAfter('.') }

    /** Shopping lists. {op:"add"|"items"|"remove"|"clear", item, target} */
    fun haTodo(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) {
            resolve(requestId, false, err("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min). Clear ip_bans.yaml or use a different phone IP."))
            return
        }
        val op = p.optString("op", "items").lowercase()
        val item = p.optString("item", "").trim()
        try {
            val entity = haTodoEntity(base, p.optString("target", ""))
            val name = haEntityName(base, entity)
            when (op) {
                "add" -> {
                    if (item.isBlank()) { resolve(requestId, false, err("nothing to add")); return }
                    val res = haPostService(base, "todo/add_item",
                        JSONObject().put("entity_id", entity).put("item", item).toString())
                    Diag.add("home assistant: list add \"$item\" → $name")
                    resolve(requestId, true, JSONObject()
                        .put("op", "add").put("entity", entity).put("name", name)
                        .put("item", item).put("count", PalJson.haChangedCount(res)).toString())
                }
                "remove" -> {
                    if (item.isBlank()) { resolve(requestId, false, err("nothing to remove")); return }
                    val res = haPostService(base, "todo/remove_item",
                        JSONObject().put("entity_id", entity).put("item", item).toString())
                    Diag.add("home assistant: list remove \"$item\" → $name")
                    resolve(requestId, true, JSONObject()
                        .put("op", "remove").put("entity", entity).put("name", name)
                        .put("item", item).put("count", PalJson.haChangedCount(res)).toString())
                }
                "clear" -> {
                    val res = haPostService(base, "todo/remove_completed_items",
                        JSONObject().put("entity_id", entity).toString())
                    Diag.add("home assistant: list cleared → $name")
                    resolve(requestId, true, JSONObject()
                        .put("op", "clear").put("entity", entity).put("name", name)
                        .put("count", PalJson.haChangedCount(res)).toString())
                }
                else -> {
                    // return_response makes HA send the items back instead of states.
                    val res = try { JSONObject(haPostService(base, "todo/get_items?return_response",
                        JSONObject().put("entity_id", entity).toString())) } catch (e: Exception) { JSONObject() }
                    val items = JSONArray()
                    val sr = res.optJSONObject("service_response")?.optJSONObject(entity)
                    val arr = sr?.optJSONArray("items") ?: JSONArray()
                    for (i in 0 until arr.length()) {
                        val it = arr.getJSONObject(i)
                        val summary = it.optString("summary", "").trim()
                        if (summary.isBlank()) continue
                        if (it.optString("status", "needs_action") != "needs_action") continue
                        items.put(summary)
                    }
                    resolve(requestId, true, JSONObject()
                        .put("op", "items").put("entity", entity).put("name", name)
                        .put("items", items).put("count", items.length()).toString())
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "[HA] todo failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        }
    }

    /** Item count from a service call's response. Plain service POSTs answer
     *  with a root JSON array of changed states (todo lists report their open
     *  item count as the state); older shapes wrapped it in changed_states.
     *  Moved to PalJson (pure, unit-testable) — see PalJsonTest. */

    /** Push a notification through Home Assistant: {service, message, title}.
     *  Modern HA exposes notify targets as ENTITIES — the call is
     *  notify/send_message with an entity_id target, and notify/<name>
     *  services only exist for legacy platforms (asking for those returns
     *  400 "Bad Request"). Prefer the entity form, fall back to the service.
     *  An explicitly named target is strict; when none is named we walk the
     *  candidate list until one notifier actually accepts the message (a dead
     *  companion-app registration answers 500 and must not sink the send). */
    fun haNotify(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) {
            resolve(requestId, false, err("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min). Clear ip_bans.yaml or use a different phone IP."))
            return
        }
        val message = p.optString("message", "").trim()
        if (message.isBlank()) { resolve(requestId, false, err("nothing to send")); return }
        try {
            val requested = p.optString("service", "").trim().removePrefix("notify.")
            val candidates = if (requested.isNotBlank()) listOf(requested) else haNotifyCandidates(base)
            if (candidates.isEmpty()) { resolve(requestId, false, err("no notify service in home assistant")); return }
            val body = JSONObject().put("message", message)
            p.optString("title", "").trim().takeIf { it.isNotBlank() }?.let { body.put("title", it) }
            val arr = haStatesRaw(base)
            var lastErr: Exception? = null
            for (svc in candidates) {
                try {
                    val entity = "notify.$svc"
                    var isEntity = false
                    for (i in 0 until arr.length()) {
                        if (arr.getJSONObject(i).optString("entity_id") == entity) { isEntity = true; break }
                    }
                    if (isEntity) {
                        haPostService(base, "notify/send_message", body.put("entity_id", entity).toString())
                    } else {
                        haPostService(base, "notify/$svc", body.toString())
                    }
                    Diag.add("home assistant: notified $svc${if (isEntity) " (send_message)" else ""}")
                    resolve(requestId, true, JSONObject().put("service", svc).put("sent", true).toString())
                    return
                } catch (e: Exception) {
                    lastErr = e
                    Log.w(TAG, "[HA] notify via $svc failed: ${e.message} — trying next")
                }
            }
            throw lastErr ?: IllegalStateException("no working notify target")
        } catch (e: Exception) {
            Log.w(TAG, "[HA] notify failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        }
    }

    /** Ordered notify candidates when no target is named: the settings pick
     *  first, then companion-app phones, then the rest — the caller walks the
     *  list until one notifier accepts, so one dead registration can't sink
     *  "send me the list". */
    fun haNotifyCandidates(base: String): List<String> {
        val arr = haStatesRaw(base)
        val all = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val id = arr.getJSONObject(i).optString("entity_id")
            if (id.startsWith("notify.")) all.add(id.removePrefix("notify."))
        }
        val saved = (haPrefs().getString("notify", "") ?: "").trim()
        return PalJson.orderNotifyTargets(all, saved)
    }

    /** Calendar read: GET /api/calendars/{entity}?start&end → next events.
     *  {target, startDay (0 = today), days (default 1)} */
    fun haCalendar(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) {
            resolve(requestId, false, err("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min). Clear ip_bans.yaml or use a different phone IP."))
            return
        }
        val startDay = p.optInt("startDay", 0).coerceIn(0, 30)
        val days = p.optInt("days", 1).coerceIn(1, 14)
        var conn: HttpURLConnection? = null
        try {
            val arr = haStatesRaw(base)
            val target = p.optString("target", "").trim()
            val ids = if (target.isBlank()) {
                val all = JSONArray()
                for (i in 0 until arr.length()) {
                    val id = arr.getJSONObject(i).optString("entity_id")
                    if (id.startsWith("calendar.")) all.put(id)
                }
                all
            } else haResolveIds(arr, "calendar", target)
            if (ids.length() == 0) {
                resolve(requestId, false, err("no calendar in home assistant")); return
            }
            val dayMs = 24L * 60 * 60 * 1000
            val midnight = java.util.Calendar.getInstance().apply {
                set(java.util.Calendar.HOUR_OF_DAY, 0); set(java.util.Calendar.MINUTE, 0)
                set(java.util.Calendar.SECOND, 0); set(java.util.Calendar.MILLISECOND, 0)
            }.timeInMillis
            val start = haIsoOffset(midnight + startDay * dayMs)
            val end = haIsoOffset(midnight + (startDay + days) * dayMs)
            val events = JSONArray()
            for (i in 0 until ids.length()) {
                val id = ids.getString(i)
                conn = haConn("$base/api/calendars/$id?start=$start&end=$end", "GET", null)
                val code = conn.responseCode
                if (code == 403) {
                    haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
                    resolve(requestId, false, err("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.")); return
                }
                if (code !in 200..299) { try { conn.disconnect() } catch (e: Exception) { }; continue }
                val body = haRead(conn)
                try { conn.disconnect() } catch (e: Exception) { }
                val list = try { JSONArray(body) } catch (e: Exception) { JSONArray() }
                for (j in 0 until list.length()) {
                    val ev = list.getJSONObject(j)
                    val startObj = ev.opt("start")
                    val endObj = ev.opt("end")
                    val startAt = if (startObj is JSONObject) startObj.optString("dateTime", startObj.optString("date", "")) else ""
                    val startDate = if (startObj is JSONObject) startObj.optString("date", "") else ""
                    events.put(JSONObject()
                        .put("summary", PalJson.haStr(ev, "summary"))
                        .put("start", startAt)
                        .put("date", startDate)
                        .put("allDay", startDate.isNotBlank())
                        .put("end", if (endObj is JSONObject) endObj.optString("dateTime", endObj.optString("date", "")) else "")
                        .put("location", PalJson.haStr(ev, "location")))
                }
            }
            Diag.add("home assistant: calendar → ${events.length()} event(s)")
            resolve(requestId, true, JSONObject()
                .put("startDay", startDay).put("days", days)
                .put("events", events).put("count", events.length()).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] calendar failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    /** org.json's optString renders a JSON null as the literal "null" — HA
     *  sends location:null on events without one, so treat null as absent.
     *  Moved to PalJson — see PalJsonTest. */

    /** Calendar create: POST calendar.create_event {entity_id, summary,
     *  start_date_time, end_date_time} on the first matching calendar. */
    fun haCalendarCreate(requestId: String, p: JSONObject) {
        val base = haPrefs().getString("url", "") ?: ""
        if (base.isBlank()) { resolve(requestId, false, err("home assistant not configured")); return }
        val now = System.currentTimeMillis()
        if (now < haBannedUntil) { resolve(requestId, false, err("home assistant has banned ${localIp()} (retry in ${((haBannedUntil - now) / 60000 + 1)} min).")); return }
        val summary = p.optString("summary", "").trim()
        val startMs = p.optLong("startMs", 0L)
        val endMs = p.optLong("endMs", startMs + 3600000L)
        if (summary.isBlank() || startMs <= 0) { resolve(requestId, false, err("calendar create needs summary and start")); return }
        var conn: HttpURLConnection? = null
        try {
            val arr = haStatesRaw(base)
            val target = p.optString("target", "").trim()
            val ids = if (target.isBlank()) {
                val all = JSONArray()
                for (i in 0 until arr.length()) {
                    val id = arr.getJSONObject(i).optString("entity_id")
                    if (id.startsWith("calendar.")) { all.put(id); break }
                }
                all
            } else haResolveIds(arr, "calendar", target)
            if (ids.length() == 0) { resolve(requestId, false, err("no calendar in home assistant")); return }
            val body = JSONObject()
                .put("entity_id", JSONArray().put(ids.getString(0)))
                .put("summary", summary)
                .put("start_date_time", haIsoOffset(startMs))
                .put("end_date_time", haIsoOffset(endMs))
            conn = haConn("$base/api/services/calendar/create_event", "POST", body.toString())
            val code = conn.responseCode
            if (code == 403) {
                haBannedUntil = System.currentTimeMillis() + 30L * 60 * 1000
                resolve(requestId, false, err("Home Assistant has banned ${localIp()}. Clear ip_bans.yaml or change the phone's IP, then restart HA.")); return
            }
            if (code !in 200..299) {
                val msg = try { conn.errorStream?.readBytes()?.decodeToString() ?: "" } catch (e: Exception) { "" }
                resolve(requestId, false, err("home assistant answered $code ${msg.take(120)}")); return
            }
            haRead(conn)
            Diag.add("home assistant: calendar.create_event → ${ids.getString(0)} '$summary'")
            resolve(requestId, true, JSONObject().put("created", true)
                .put("entity", ids.getString(0)).put("summary", summary).toString())
        } catch (e: Exception) {
            Log.w(TAG, "[HA] calendar create failed: ${e.message}")
            resolve(requestId, false, err(e.message ?: "home assistant unreachable"))
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    fun haIso(ms: Long): String =
        java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }.format(java.util.Date(ms))

    /** ISO-8601 with the real local offset, for calendar.create_event
     *  start_date_time/end_date_time (HA expects local wall time + offset). */
    fun haIsoOffset(ms: Long): String =
        java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssXXX", Locale.US).format(java.util.Date(ms))

    /** Lowercase + strip accents so "κουζίνα" matches "Kouzina"/"Κουζίνα". */
    fun haNormalize(s: String): String =
        java.text.Normalizer.normalize(s.trim().lowercase(Locale.US), java.text.Normalizer.Form.NFD)
            .replace(Regex("\\p{M}+"), "")
}


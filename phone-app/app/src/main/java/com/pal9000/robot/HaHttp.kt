package com.pal9000.robot

import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets

/**
 * Bare HTTP POST helpers for Home Assistant's auth endpoints.
 *
 * Pure JVM (no Android imports) so the Content-Type contract below is
 * unit-testable — see HaHttpTest. The /auth/token bug this guards against:
 * aiohttp's request.post() returns an empty form for non-form content
 * types, so a JSON body arrived as {} → 400 "Invalid client id" (login
 * then failed after the password was right). HA sign-in requires
 * application/x-www-form-urlencoded on /auth/token.
 *
 * Error semantics (403 ban backoff, non-2xx exceptions) intentionally stay
 * in PalBridge — HaHttp only transports and reports.
 */
object HaHttp {
    data class Resp(val code: Int, val body: String)

    fun formEncode(fields: Map<String, String>): String =
        fields.entries.joinToString("&") { (k, v) ->
            java.net.URLEncoder.encode(k, "UTF-8") + "=" +
                java.net.URLEncoder.encode(v, "UTF-8")
        }

    fun post(url: String, contentType: String, body: String): Resp {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = 5000
            conn.readTimeout = 10_000
            conn.setRequestProperty("Content-Type", contentType)
            conn.doOutput = true
            OutputStreamWriter(conn.outputStream, StandardCharsets.UTF_8).use { it.write(body) }
            val code = conn.responseCode
            val txt = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).use { r -> r.readText() } } ?: ""
            Resp(code, txt)
        } finally { try { conn?.disconnect() } catch (e: Exception) { } }
    }

    fun postForm(url: String, fields: Map<String, String>): Resp =
        post(url, "application/x-www-form-urlencoded; charset=utf-8", formEncode(fields))

    fun postJson(url: String, json: String): Resp =
        post(url, "application/json", json)
}

package com.pal9000.robot

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import kotlin.concurrent.thread

/**
 * Locks the HA auth API contract: /auth/token must be form-encoded,
 * JSON endpoints must be application/json. The 2026-11 sign-in bug
 * (JSON posted to /auth/token → 400 "Invalid client id") regresses
 * if either assertion breaks.
 *
 * A raw java.net.ServerSocket on loopback stands in for HA — no
 * mock-web-server dependency, pure JVM, runs on the developer machine.
 */
class HaHttpTest {
    private var server: ServerSocket? = null
    private var port = 0
    private var seenType = ""
    private var seenBody = ""

    @Before fun start() {
        server = ServerSocket(0)
        port = server!!.localPort
        seenType = ""
        seenBody = ""
        // Accept one request, record its Content-Type + body, answer 200 JSON.
        thread {
            val sock: Socket? = server!!.accept()
            sock?.use { s ->
                val reader = BufferedReader(InputStreamReader(s.inputStream, StandardCharsets.UTF_8))
                var contentType: String? = null
                var contentLength = 0
                // Read request headers.
                var line: String?
                while (true) {
                    line = reader.readLine()
                    if (line == null || line.isBlank()) break
                    if (line.startsWith("Content-Type:", ignoreCase = true)) {
                        contentType = line.substringAfter(":").trim()
                    } else if (line.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = line.substringAfter(":").trim().toInt()
                    }
                }
                seenType = contentType ?: ""
                // Read body.
                if (contentLength > 0) {
                    val buf = CharArray(contentLength)
                    reader.read(buf, 0, contentLength)
                    seenBody = String(buf)
                }
                // Send 200 response.
                val body = """{"access_token":"tok","token_type":"Bearer"}""".toByteArray(StandardCharsets.UTF_8)
                val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray(StandardCharsets.UTF_8) + body
                s.outputStream.write(resp)
                s.outputStream.flush()
            }
        }
        // Give the acceptor thread a moment to start listening.
        Thread.sleep(100)
    }

    @After fun stop() { server?.close(); server = null }

    private fun url(path: String) = "http://127.0.0.1:$port$path"

    @Test fun tokenEndpointReceivesFormContentType() {
        val r = HaHttp.postForm(url("/auth/token"),
            mapOf("grant_type" to "refresh_token", "refresh_token" to "rt", "client_id" to "http://ha/"))
        assertEquals(200, r.code)
        assertTrue("got: $seenType", seenType.startsWith("application/x-www-form-urlencoded"))
        assertTrue("grant_type missing: $seenBody", seenBody.contains("grant_type=refresh_token"))
        assertTrue("client_id missing: $seenBody", seenBody.contains("client_id=http%3A%2F%2Fha%2F"))
    }

    @Test fun jsonEndpointReceivesJsonContentType() {
        val r = HaHttp.postJson(url("/auth/login_flow"), """{"client_id":"http://ha/"}""")
        assertEquals(200, r.code)
        assertTrue("got: $seenType", seenType.startsWith("application/json"))
    }

    @Test fun formEncodeEscapesReservedCharacters() {
        assertEquals("a=1%262+", HaHttp.formEncode(mapOf("a" to "1&2 ")))
    }
}

package com.pal9000.robot

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * Plumbing shared by the domain bridges: the page context, request-id
 * resolution, error strings, page events, and the IO + main-handler
 * executors the HA calls use. PalBridge implements it; HaBridge /
 * ScheduleBridge consume it.
 */
interface BridgeHost {
    val hostCtx: Context
    val io: ExecutorService
    val mainHandler: android.os.Handler
    fun resolve(requestId: String, ok: Boolean, json: String)
    fun err(msg: String): String
    fun emitEvent(name: String, json: JSONObject)
}

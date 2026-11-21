package com.pal9000.robot

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * Plumbing shared by the domain bridges: the page context, request-id
 * resolution, error strings, page events, IO/mainHandler executors, the
 * HA/device/schedule/media domain objects, the hotword engine, and the
 * media-control/loop bookkeeping. PalBridge implements it; HaBridge /
 * ScheduleBridge / DeviceBridge / MediaBridge / AutoBridge consume it.
 */
interface BridgeHost {
    val hostCtx: Context
    val io: ExecutorService
    val mainHandler: android.os.Handler
    val autoBridge: AutoBridge
    val scheduleBridge: ScheduleBridge
    val hotword: HotwordEngine
    val mediaSessionBridge: MediaSessionBridge
    var musicBeforeLoop: Boolean
    var mediaWasPlaying: Boolean
    fun resolve(requestId: String, ok: Boolean, json: String)
    fun err(msg: String): String
    fun emitEvent(name: String, json: JSONObject)
}

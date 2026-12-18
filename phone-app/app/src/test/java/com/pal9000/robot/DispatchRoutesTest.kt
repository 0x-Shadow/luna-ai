package com.pal9000.robot

import org.junit.Assert.assertEquals
import org.junit.Test

class DispatchRoutesTest {
    /**
     * Frozen route set — every method name that reaches the JS bridge
     * (and nothing else). New commands are additive; removals are plan-mandated.
     * "reminder"/"alarm"/"timer" share one route target, but the route NAMES
     * must all be present — AlertReceiver/panel/Legacy paths depend on them.
     */
    @Test
    fun routesMatchFrozenContract() {
        val expected = setOf(
            "apps", "appsWithAccess", "automation", "battery", "brightness", "callLog",
            "cancel", "clearDiag", "clipboard", "command", "diag", "dial", "display", "eval",
            "foreground", "ha", "http", "listen", "media", "navigate", "notify", "openApp",
            "openSetup", "panel", "reminder", "alarm", "timer", "search", "setAppAccess",
            "settings", "setup", "speak", "status", "sttState", "stopListen", "stopSpeak",
            "stream", "torch", "transcribe", "url", "vibrate", "volume", "voice", "voices",
            "youtube", "spotify", "timerList", "timerCancel", "bargein", "snooze", "stopAlert"
        )
        assertEquals(expected, PalBridge.ROUTED_METHODS)
    }
}

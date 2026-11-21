package com.pal9000.robot

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * T15: BargeInListener.shouldTrigger — the gate between the RMS poller and
 * any trigger. Pure logic; the device plays the audio part in the device
 * checklist.
 */
class BargeInGateTest {
    private fun g(rms: Int, sus: Int, thr: Int, spk: Boolean, el: Long, now: Long, last: Long) =
        BargeInListener.shouldTrigger(rms, sus, thr, spk, el, now, last)

    @Test fun gateNeedsSpeaking() = assertFalse(g(600, 200, 500, false, 400, 1000, 0))
    @Test fun gateNeedsMinTts() = assertFalse(g(600, 200, 500, true, 100, 1000, 0))
    @Test fun gateNeedsSustainedSpeech() = assertFalse(g(600, 100, 500, true, 400, 1000, 0))
    @Test fun gateOkWhenSpeaking() = assertTrue(g(600, 200, 500, true, 400, 1000, 0))
    @Test fun gateDebounceBlocksNearby() = assertFalse(g(600, 200, 500, true, 1000, 1290, 500))
    @Test fun gateDebounceAllowsLater() = assertTrue(g(600, 200, 500, true, 1000, 1300, 500))
    @Test fun gateRmsBoundary() {
        assertTrue(g(500, 200, 500, true, 1000, 2000, 0))
        assertFalse(g(499, 200, 500, true, 1000, 2000, 0))
    }
    @Test fun gateZeroRmsNeverTriggers() = assertFalse(g(0, 500, 500, true, 1000, 2000, 0))
}

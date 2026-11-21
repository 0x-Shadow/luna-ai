package com.pal9000.robot

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pins the two pure helpers extracted by the bug-fix pass:
 * `isAlarmKind` (PalBridge, sound/channel selection — alarms used to play
 * the notification sound because both ternary branches were identical)
 * and `scrollDownFrom` (AutomationBridge, scroll direction — the old
 * `text == "down" ?: false` put a needless elvis on a Boolean).
 */
class AlertLogicTest {
    @Test fun alarmKindIsAlarm() = assertTrue(isAlarmKind("alarm"))
    @Test fun reminderKindIsNotAlarm() = assertFalse(isAlarmKind("reminder"))
    @Test fun timerKindIsNotAlarm() = assertFalse(isAlarmKind("timer"))
    @Test fun scrollDownTextIsDown() = assertTrue(scrollDownFrom("down"))
    @Test fun scrollUpTextIsUp() = assertFalse(scrollDownFrom("up"))
    @Test fun scrollDefaultIsUp() = assertFalse(scrollDownFrom(null))
}

package com.pal9000.robot

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject

/**
 * T9: voice-level timer list + fuzzy cancel matching (matchScheduleItem).
 * Mirrors PalBridge.ScheduleStore item shape: {id, kind, title, atMs}.
 */
class ScheduleLogicTest {

    private fun items(vararg items: Pair<String, String>): JSONArray {
        val a = JSONArray()
        for ((kind, title) in items) a.put(JSONObject().put("kind", kind).put("title", title).put("atMs", 0))
        return a
    }

    @Test
    fun matchPrefersTimerKindOnTitleHit() {
        val m = matchScheduleItem(items("reminder" to "pasta", "timer" to "pasta"), "pasta")
        assertEquals("timer", m!!.optString("kind"))
    }

    @Test
    fun matchPrefixAndCaseAndAccentInsensitive() {
        val m = matchScheduleItem(items("timer" to "Pasta"), "pas")
        assertEquals("Pasta", m!!.optString("title"))
        val m2 = matchScheduleItem(items("timer" to "Caffè"), "caffe")
        assertEquals("Caffè", m2!!.optString("title"))
    }

    @Test
    fun matchNullOnNoHitAndEmptyName() {
        assertNull(matchScheduleItem(items("timer" to "pasta"), "milk"))
        assertNull(matchScheduleItem(items("timer" to "pasta"), ""))
    }
}

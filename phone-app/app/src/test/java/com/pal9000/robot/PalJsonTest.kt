package com.pal9000.robot

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PalJsonTest {
    @Test fun haStrStringPassthrough() { assertEquals("x", PalJson.haStr(JSONObject().put("a", "x"), "a")) }
    @Test fun haStrNullBecomesEmpty() { assertEquals("", PalJson.haStr(JSONObject().put("a", JSONObject.NULL), "a")) }
    @Test fun haStrMissingKeyEmpty() { assertEquals("", PalJson.haStr(JSONObject(), "a")) }
    @Test fun haStrNonStringValueEmpty() { assertEquals("", PalJson.haStr(JSONObject().put("a", 5), "a")) }
    @Test fun haChangedCountRootArray() { assertEquals(3, PalJson.haChangedCount("""[{"entity_id":"todo.x","state":"3"}]""")) }
    @Test fun haChangedCountWrapped() { assertEquals(7, PalJson.haChangedCount("""{"changed_states":[{"entity_id":"todo.y","state":"7"}]}""")) }
    @Test fun haChangedCountNoTodoReturnsMinusOne() { assertEquals(-1, PalJson.haChangedCount("""[{"entity_id":"light.a","state":"on"}]""")) }
    @Test fun haChangedCountMissingStateReturnsMinusOne() { assertEquals(-1, PalJson.haChangedCount("""[{"entity_id":"todo.x","state":"abc"}]""")) }
    @Test fun haChangedCountGarbageReturnsMinusOne() { assertEquals(-1, PalJson.haChangedCount("not json")) }
    @Test fun notifyOrderSavedFirst() { assertEquals(listOf("push", "mobile_app_x", "rest"), PalJson.orderNotifyTargets(listOf("push", "mobile_app_x", "rest"), "push")) }
    @Test fun notifyOrderSavedIgnoredIfAbsent() { assertEquals(listOf("push", "rest"), PalJson.orderNotifyTargets(listOf("push", "rest"), "dead")) }
    @Test fun notifyOrderMobileAppBeforeRest() { assertEquals(listOf("mobile_app_x", "push", "rest"), PalJson.orderNotifyTargets(listOf("push", "mobile_app_x", "rest"), "")) }
    @Test fun tokenHexIs128BitHex() {
        val t = PalJson.generateTokenHex()
        assertEquals(32, t.length)
        assertTrue(t.all { it in '0'..'9' || it in 'a'..'f' })
        assertFalse(PalJson.generateTokenHex() == t)
    }
    @Test fun ctEqualsMatchesExactly() {
        assertTrue(PalJson.ctEquals("abc123", "abc123"))
        assertFalse(PalJson.ctEquals("abc123", "abc124"))
        assertFalse(PalJson.ctEquals("abc123", "abc12"))
        assertFalse(PalJson.ctEquals(null, "x"))
        assertFalse(PalJson.ctEquals("x", null))
    }
}

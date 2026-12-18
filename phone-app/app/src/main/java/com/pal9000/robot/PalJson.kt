package com.pal9000.robot

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure JSON helpers carved out of PalBridge (Task 5). Kept as a top-level
 * object so unit tests run without a Context or Android runtime stubs.
 */
object PalJson {

    /** org.json's optString renders a JSON null as the literal "null" — HA
     *  sends location:null on events without one, so treat null as absent. */
    fun haStr(o: JSONObject, key: String): String =
        (o.opt(key) as? String) ?: ""

    /** Item count from a service call's response. Plain service POSTs answer
     *  with a root JSON array of changed states (todo lists report their open
     *  item count as the state); older shapes wrapped it in changed_states. */
    fun haChangedCount(txt: String): Int {
        val arr = try { JSONArray(txt) } catch (e: Exception) { null }
            ?: try { JSONObject(txt).optJSONArray("changed_states") } catch (e: Exception) { null }
            ?: return -1
        for (i in 0 until arr.length()) {
            val st = arr.getJSONObject(i)
            if (st.optString("entity_id").startsWith("todo.")) {
                val n = st.optString("state", "").toIntOrNull()
                if (n != null) return n
            }
        }
        return -1
    }

    /**
     * Order HA notify targets: the explicitly saved pick first (only when
     * still present), then `mobile_app_*` names, then everything else.
     */
    /** Random hex token (panel access). 16 bytes = 128 bits. */
    fun generateTokenHex(): String {
        val bytes = ByteArray(16)
        java.security.SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /** Constant-time equality for token comparison. */
    fun ctEquals(a: String?, b: String?): Boolean {
        if (a == null || b == null) return false
        return java.security.MessageDigest.isEqual(
            a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
    }

    fun orderNotifyTargets(all: List<String>, saved: String): List<String> {
        val out = mutableListOf<String>()
        if (saved.isNotBlank() && all.contains(saved)) out.add(saved)
        all.filter { it.startsWith("mobile_app_") && it !in out }.forEach { out.add(it) }
        all.filter { it !in out }.forEach { out.add(it) }
        return out
    }
}

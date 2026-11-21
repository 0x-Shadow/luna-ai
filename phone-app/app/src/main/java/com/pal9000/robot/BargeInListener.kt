package com.pal9000.robot

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import org.json.JSONObject

/**
 * Barge-in listener (T15). While PalBridge reports TTS actively speaking,
 * an echo-cancelled mic poller watches for speech bursts during the reply.
 * All decision logic is the pure `shouldTrigger` gate (see BargeInGateTest);
 * the poller feeds it frame metrics. Emits a `bargein` event so the page can
 * restart its turn with the interrupting speech (abortAll + startTurn).
 *
 * Failure-tolerant: if the device lacks the echo canceller or the mic, the
 * listener just never fires — the gate still runs and `ttsSpeaking=false`
 * means no self-triggers from the robot's own voice.
 */
class BargeInListener(private val host: BridgeHost) {

    companion object {
        internal const val FRAME_MS = 100L
        const val DEFAULT_THRESHOLD = 500
        internal const val MIN_TTS_MS = 300L
        internal const val DEBOUNCE_MS = 800L
        internal const val SUSTAINED_MS = 120

        /** Gate: false unless TTS is actively speaking; false before the robot
         *  spoke MIN_TTS_MS; false within DEBOUNCE_MS of the last trigger;
         *  false unless speech stayed >= SUSTAINED_MS above `threshold`. */
        internal fun shouldTrigger(rms: Int, sustainedMs: Int, threshold: Int,
                                   ttsSpeaking: Boolean, elapsedMs: Long,
                                   nowMs: Long, lastTriggerMs: Long): Boolean =
            ttsSpeaking &&
                elapsedMs >= MIN_TTS_MS &&
                nowMs - lastTriggerMs >= DEBOUNCE_MS &&
                sustainedMs >= SUSTAINED_MS &&
                rms >= threshold
    }

    @Volatile private var started = false
    @Volatile private var lastTriggerMs = 0L
    @Volatile private var inSustained = false
    @Volatile private var sustainedSinceMs = 0L
    @Volatile private var elapsedMs = 0L
    private var threshold = DEFAULT_THRESHOLD
    private var record: AudioRecord? = null
    private var recordStartedAt = 0L

    val active: Boolean get() = started

    fun start(threshold: Int = DEFAULT_THRESHOLD) {
        if (started) return
        this.threshold = threshold.coerceAtLeast(1)
        try {
            if (android.os.Build.VERSION.SDK_INT >= 29 && AcousticEchoCanceler.isAvailable()) {
                val aec = AcousticEchoCanceler.create(record?.audioSessionId ?: 0)
                aec?.enabled = true
            }
        } catch (e: Exception) { /* echo canceller unavailable — the gate still runs */ }
        val rec = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION, 16000,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                maxOf(AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT) * 2, 8192))
        } catch (e: Exception) { null }
        record = rec
        if (rec == null || rec.state != AudioRecord.STATE_INITIALIZED) return
        try { rec.startRecording() } catch (e: Exception) { return }
        started = true
        recordStartedAt = System.currentTimeMillis()
        poll()
    }

    fun stop() {
        started = false
        inSustained = false
        sustainedSinceMs = 0
        record = null
    }

    private fun poll() {
        val rec = record
        if (rec == null || !started) return
        val rms = readRms(rec)
        elapsedMs = System.currentTimeMillis() - recordStartedAt
        if (host.ttsSpeaking && rms >= threshold && elapsedMs >= MIN_TTS_MS && !inSustained) {
            inSustained = true
            sustainedSinceMs = System.currentTimeMillis()
        } else if (!host.ttsSpeaking || rms < threshold) {
            inSustained = false
        }
        val sustained = if (inSustained) System.currentTimeMillis() - sustainedSinceMs else 0
        val now = System.currentTimeMillis()
        if (shouldTrigger(rms, sustained.toInt(), threshold, host.ttsSpeaking, elapsedMs, now, lastTriggerMs)) {
            lastTriggerMs = now
            inSustained = false
            host.emitEvent("bargein", JSONObject().put("level", rms))
        }
        host.mainHandler.postDelayed(this::poll, FRAME_MS)
    }

    private fun readRms(rec: AudioRecord): Int {
        val buf = ShortArray(512)
        rec.read(buf, 0, buf.size, AudioRecord.READ_NON_BLOCKING)
        var sum = 0L
        for (v in buf) if (v.toInt() != 0) sum += v.toLong() * v
        return (kotlin.math.sqrt(sum / buf.size.toDouble())).toInt()
    }
}

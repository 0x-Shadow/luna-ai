package com.pal9000.robot

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.PixelFormat
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URL
import java.util.Locale

/**
Phone-notification fan-out (push to HA mobile_app targets, legacy targets).
 */
class NotifyBridge(private val host: BridgeHost) {
    private val ctx: Context get() = host.hostCtx
    private fun resolve(requestId: String, ok: Boolean, json: String) = host.resolve(requestId, ok, json)
    private fun err(msg: String): String = host.err(msg)
    private fun event(name: String, json: JSONObject) = host.emitEvent(name, json)

    fun notify(requestId: String, p: JSONObject) {
        val title = p.optString("title", "Loona")
        val message = p.optString("message", title)
        LoonaAlerts.post(ctx, "reminder", "pal.notify." + System.currentTimeMillis(), title, message)
        resolve(requestId, true, JSONObject().put("notified", title).toString())
    }

}

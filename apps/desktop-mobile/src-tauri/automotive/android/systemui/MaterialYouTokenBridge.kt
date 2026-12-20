package dev.emify.client.systemui

import android.content.Context
import android.os.Build
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Extracts Android 12+ Material You wallpaper dynamic color tokens and serializes
 * them into a JSON payload injected into `apps/web` for the opt-in Material You
 * theme preset (compatible with both Gamify 2.0 Full glass and Lite flat UI).
 */
object MaterialYouTokenBridge {

    fun extractTokensJson(context: Context): String {
        val supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
        val obj = JSONObject().apply {
            put("supported", supported)
        }
        if (!supported) {
            return obj.toString()
        }
        return runCatching {
            val primary = ContextCompat.getColor(context, android.R.color.system_accent1_300)
            val primaryContainer = ContextCompat.getColor(context, android.R.color.system_accent1_700)
            val secondary = ContextCompat.getColor(context, android.R.color.system_accent2_300)
            val surface = ContextCompat.getColor(context, android.R.color.system_neutral1_900)
            val surfaceContainer = ContextCompat.getColor(context, android.R.color.system_neutral1_800)
            val onSurface = ContextCompat.getColor(context, android.R.color.system_neutral1_50)
            val outline = ContextCompat.getColor(context, android.R.color.system_neutral2_500)

            obj.put("primary", toCssHex(primary))
            obj.put("primaryContainer", toCssHex(primaryContainer))
            obj.put("secondary", toCssHex(secondary))
            obj.put("surface", toCssHex(surface))
            obj.put("surfaceContainer", toCssHex(surfaceContainer))
            obj.put("onSurface", toCssHex(onSurface))
            obj.put("outline", toCssHex(outline))
            obj.toString()
        }.getOrElse {
            JSONObject().put("supported", false).toString()
        }
    }

    fun toCssHex(argb: Int): String = String.format("#%06X", 0xFFFFFF and argb)
}

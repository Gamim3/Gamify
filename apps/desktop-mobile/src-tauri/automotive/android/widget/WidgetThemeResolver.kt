package dev.emify.client.widget

import android.content.Context
import android.os.Build
import androidx.compose.ui.graphics.Color
import androidx.core.content.ContextCompat
import dev.emify.client.systemui.ExtractedPalette
import dev.emify.client.systemui.WidgetSnapshot

data class ResolvedWidgetColors(
    val background: Color,
    val surface: Color,
    val accent: Color,
    val onBackground: Color,
    val onSurfaceMuted: Color
)

/**
 * Resolves Glance widget colors according to per-widget config:
 * - [WidgetThemeMode.ALBUM_ART]: uses extracted cover art palette when a track is loaded,
 *   gracefully falling back to Material You (API 31+) or Gamify dark-slate when idle.
 * - [WidgetThemeMode.MATERIAL_YOU]: uses Android 12+ system wallpaper dynamic palette.
 * - [WidgetThemeMode.GAMIFY_DARK_GLASS]: uses Gamify's signature dark-slate + cool-violet theme.
 */
object WidgetThemeResolver {
    fun resolve(
        context: Context,
        config: WidgetInstanceConfig,
        snapshot: WidgetSnapshot
    ): ResolvedWidgetColors {
        val alpha = config.opacity.alpha
        return when (config.themeMode) {
            WidgetThemeMode.ALBUM_ART -> {
                if (snapshot.hasActiveTrack) {
                    val p = snapshot.palette
                    ResolvedWidgetColors(
                        background = Color(p.backgroundArgb).copy(alpha = alpha),
                        surface = Color(p.surfaceArgb).copy(alpha = (alpha * 0.92f).coerceIn(0.45f, 1f)),
                        accent = Color(p.accentArgb),
                        onBackground = Color(p.onBackgroundArgb),
                        onSurfaceMuted = Color(p.onBackgroundArgb).copy(alpha = 0.72f)
                    )
                } else {
                    resolveMaterialYouOrGamify(context, alpha)
                }
            }
            WidgetThemeMode.MATERIAL_YOU -> resolveMaterialYouOrGamify(context, alpha)
            WidgetThemeMode.GAMIFY_DARK_GLASS -> resolveGamifyGlass(alpha)
        }
    }

    private fun resolveMaterialYouOrGamify(context: Context, alpha: Float): ResolvedWidgetColors {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return runCatching {
                val bg = ContextCompat.getColor(context, android.R.color.system_neutral1_900)
                val surface = ContextCompat.getColor(context, android.R.color.system_neutral1_800)
                val accent = ContextCompat.getColor(context, android.R.color.system_accent1_300)
                val onBg = ContextCompat.getColor(context, android.R.color.system_neutral1_50)
                ResolvedWidgetColors(
                    background = Color(bg).copy(alpha = alpha),
                    surface = Color(surface).copy(alpha = (alpha * 0.92f).coerceIn(0.45f, 1f)),
                    accent = Color(accent),
                    onBackground = Color(onBg),
                    onSurfaceMuted = Color(onBg).copy(alpha = 0.72f)
                )
            }.getOrElse { resolveGamifyGlass(alpha) }
        }
        return resolveGamifyGlass(alpha)
    }

    private fun resolveGamifyGlass(alpha: Float): ResolvedWidgetColors {
        val bg = Color(ExtractedPalette.DEFAULT_BG_ARGB)
        val surface = Color(ExtractedPalette.DEFAULT_SURFACE_ARGB)
        val accent = Color(ExtractedPalette.DEFAULT_ACCENT_ARGB)
        val onBg = Color(ExtractedPalette.DEFAULT_ON_BG_ARGB)
        return ResolvedWidgetColors(
            background = bg.copy(alpha = alpha),
            surface = surface.copy(alpha = (alpha * 0.90f).coerceIn(0.45f, 1f)),
            accent = accent,
            onBackground = onBg,
            onSurfaceMuted = onBg.copy(alpha = 0.72f)
        )
    }
}

package dev.emify.client.widget

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.first

enum class WidgetThemeMode(val wire: String, val label: String) {
    ALBUM_ART("album_art", "Album Art (Dynamic)"),
    MATERIAL_YOU("material_you", "Material You"),
    GAMIFY_DARK_GLASS("gamify_glass", "Gamify Dark Glass");

    companion object {
        fun fromWire(value: String?): WidgetThemeMode =
            entries.firstOrNull { it.wire == value } ?: ALBUM_ART
    }
}

enum class WidgetOpacity(val wire: String, val label: String, val alpha: Float) {
    SOLID("solid", "100% Solid", 1.0f),
    TRANSLUCENT("translucent", "85% Translucent", 0.85f),
    FROSTED("frosted", "65% Frosted", 0.65f);

    companion object {
        fun fromWire(value: String?): WidgetOpacity =
            entries.firstOrNull { it.wire == value } ?: TRANSLUCENT
    }
}

enum class WidgetCornerStyle(val wire: String, val label: String, val radiusDp: Int) {
    SYSTEM_ROUNDED("system", "Rounded (24dp)", 24),
    COMPACT("compact", "Compact (12dp)", 12);

    companion object {
        fun fromWire(value: String?): WidgetCornerStyle =
            entries.firstOrNull { it.wire == value } ?: SYSTEM_ROUNDED
    }
}

data class WidgetInstanceConfig(
    val themeMode: WidgetThemeMode = WidgetThemeMode.ALBUM_ART,
    val opacity: WidgetOpacity = WidgetOpacity.TRANSLUCENT,
    val cornerStyle: WidgetCornerStyle = WidgetCornerStyle.SYSTEM_ROUNDED
)

private val Context.widgetConfigDataStore by preferencesDataStore(name = "gamify_widget_configs")

object WidgetConfigStore {
    private fun themeKey(id: Int) = stringPreferencesKey("w_${id}_theme")
    private fun opacityKey(id: Int) = stringPreferencesKey("w_${id}_opacity")
    private fun cornerKey(id: Int) = stringPreferencesKey("w_${id}_corner")

    suspend fun load(context: Context, appWidgetId: Int): WidgetInstanceConfig {
        val prefs = context.widgetConfigDataStore.data.first()
        return WidgetInstanceConfig(
            themeMode = WidgetThemeMode.fromWire(prefs[themeKey(appWidgetId)]),
            opacity = WidgetOpacity.fromWire(prefs[opacityKey(appWidgetId)]),
            cornerStyle = WidgetCornerStyle.fromWire(prefs[cornerKey(appWidgetId)])
        )
    }

    suspend fun save(context: Context, appWidgetId: Int, config: WidgetInstanceConfig) {
        context.widgetConfigDataStore.edit { prefs ->
            prefs[themeKey(appWidgetId)] = config.themeMode.wire
            prefs[opacityKey(appWidgetId)] = config.opacity.wire
            prefs[cornerKey(appWidgetId)] = config.cornerStyle.wire
        }
    }

    suspend fun delete(context: Context, appWidgetId: Int) {
        context.widgetConfigDataStore.edit { prefs ->
            prefs.remove(themeKey(appWidgetId))
            prefs.remove(opacityKey(appWidgetId))
            prefs.remove(cornerKey(appWidgetId))
        }
    }
}

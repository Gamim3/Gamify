package dev.emify.client.widget

import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.media3.common.util.UnstableApi
import dev.emify.client.systemui.WidgetSnapshot
import dev.emify.client.systemui.WidgetSnapshotStore
import kotlinx.coroutines.launch

/**
 * Lightweight per-widget configurator allowing users to choose Theme Mode
 * (Album Art Dynamic, Material You, Gamify Dark Glass), Opacity, and Corner Style.
 */
@UnstableApi
class WidgetConfigActivity : ComponentActivity() {
    private var appWidgetId: Int = AppWidgetManager.INVALID_APPWIDGET_ID

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        appWidgetId = intent?.extras?.getInt(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID

        setResult(RESULT_CANCELED)
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        val snapshot = WidgetSnapshotStore(this).load()
        setContent {
            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = Color(0xFF8B5CF6),
                    background = Color(0xFF090D16),
                    surface = Color(0xFF111827)
                )
            ) {
                WidgetConfigScreen(
                    appWidgetId = appWidgetId,
                    snapshot = snapshot,
                    onSave = { config -> saveAndFinish(config) }
                )
            }
        }
    }

    private fun saveAndFinish(config: WidgetInstanceConfig) {
        val resultIntent = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        setResult(RESULT_OK, resultIntent)
        kotlinx.coroutines.MainScope().launch {
            WidgetConfigStore.save(applicationContext, appWidgetId, config)
            runCatching {
                val manager = GlanceAppWidgetManager(applicationContext)
                val glanceId = manager.getGlanceIdBy(appWidgetId)
                NowPlayingGlanceWidget().update(applicationContext, glanceId)
                QuickLaunchGlanceWidget().update(applicationContext, glanceId)
            }
            finish()
        }
    }
}

@Composable
private fun WidgetConfigScreen(
    appWidgetId: Int,
    snapshot: WidgetSnapshot,
    onSave: (WidgetInstanceConfig) -> Unit
) {
    val context = LocalContext.current
    var config by remember { mutableStateOf(WidgetInstanceConfig()) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(appWidgetId) {
        config = WidgetConfigStore.load(context, appWidgetId)
    }

    val previewColors = WidgetThemeResolver.resolve(context, config, snapshot)

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.background
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .safeDrawingPadding()
                .verticalScroll(rememberScrollState())
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            Text(
                text = "Customize Gamify Widget",
                fontSize = 22.sp,
                fontWeight = FontWeight.Bold,
                color = Color(0xFFF8FAFC)
            )

            // Live Preview Card
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(config.cornerStyle.radiusDp.dp))
                    .background(previewColors.background)
                    .border(
                        1.dp,
                        previewColors.accent.copy(alpha = 0.35f),
                        RoundedCornerShape(config.cornerStyle.radiusDp.dp)
                    )
                    .padding(16.dp)
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = if (snapshot.hasActiveTrack) snapshot.title else "Gamify Now Playing",
                        color = previewColors.onBackground,
                        fontWeight = FontWeight.Bold,
                        fontSize = 16.sp
                    )
                    Text(
                        text = if (snapshot.hasActiveTrack) snapshot.artist else "Live style preview",
                        color = previewColors.onSurfaceMuted,
                        fontSize = 13.sp
                    )
                    Spacer(Modifier.height(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(previewColors.accent)
                            .padding(horizontal = 12.dp, vertical = 5.dp)
                    ) {
                        Text(
                            text = config.themeMode.label,
                            color = previewColors.background,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            }

            OptionSection(
                title = "Color Theme",
                options = WidgetThemeMode.entries.map { it to it.label },
                selected = config.themeMode,
                onSelect = { config = config.copy(themeMode = it) }
            )

            OptionSection(
                title = "Background Opacity",
                options = WidgetOpacity.entries.map { it to it.label },
                selected = config.opacity,
                onSelect = { config = config.copy(opacity = it) }
            )

            OptionSection(
                title = "Corner Style",
                options = WidgetCornerStyle.entries.map { it to it.label },
                selected = config.cornerStyle,
                onSelect = { config = config.copy(cornerStyle = it) }
            )

            Spacer(Modifier.height(8.dp))

            Button(
                onClick = { scope.launch { onSave(config) } },
                modifier = Modifier.fillMaxWidth().height(52.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF8B5CF6))
            ) {
                Text("Apply Widget Style", fontWeight = FontWeight.Bold, fontSize = 15.sp)
            }
        }
    }
}

@Composable
private fun <T> OptionSection(
    title: String,
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = title,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = Color(0xFF94A3B8)
        )
        options.forEach { (value, label) ->
            val isSelected = value == selected
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (isSelected) Color(0xFF8B5CF6).copy(alpha = 0.22f) else Color(0xFF1E293B))
                    .border(
                        width = 1.dp,
                        color = if (isSelected) Color(0xFF8B5CF6) else Color(0xFF334155),
                        shape = RoundedCornerShape(12.dp)
                    )
                    .clickable { onSelect(value) }
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = label,
                    color = Color(0xFFF8FAFC),
                    fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Normal,
                    fontSize = 14.sp
                )
            }
        }
    }
}

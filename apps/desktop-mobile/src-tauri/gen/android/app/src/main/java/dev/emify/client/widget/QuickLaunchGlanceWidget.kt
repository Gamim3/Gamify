package dev.emify.client.widget

import android.content.Context
import android.graphics.BitmapFactory
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalSize
import androidx.glance.action.actionParametersOf
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ContentScale
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import androidx.media3.common.util.UnstableApi
import dev.emify.client.R
import dev.emify.client.systemui.DeepLinkContract
import dev.emify.client.systemui.QuickLaunchAlbum
import dev.emify.client.systemui.SystemUiActions
import dev.emify.client.systemui.WidgetSnapshot
import dev.emify.client.systemui.WidgetSnapshotStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File

@UnstableApi
class QuickLaunchGlanceWidget : GlanceAppWidget() {

    override val sizeMode: SizeMode = SizeMode.Responsive(
        setOf(SIZE_GRID_2X2, SIZE_WIDE_4X2)
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val manager = GlanceAppWidgetManager(context)
        val appWidgetId = runCatching { manager.getAppWidgetId(id) }.getOrDefault(-1)
        val config = if (appWidgetId != -1) {
            WidgetConfigStore.load(context, appWidgetId)
        } else {
            WidgetInstanceConfig()
        }
        val snapshot = WidgetSnapshotStore(context).load()
        val colors = WidgetThemeResolver.resolve(context, config, snapshot)

        provideContent {
            QuickLaunchContent(
                snapshot = snapshot,
                colors = colors,
                cornerRadiusDp = config.cornerStyle.radiusDp.dp
            )
        }
    }

    companion object {
        val SIZE_GRID_2X2 = DpSize(130.dp, 120.dp)
        val SIZE_WIDE_4X2 = DpSize(250.dp, 120.dp)
    }
}

@UnstableApi
@Composable
private fun QuickLaunchContent(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    cornerRadiusDp: Dp
) {
    val size = LocalSize.current
    Box(
        modifier = GlanceModifier
            .fillMaxSize()
            .cornerRadius(cornerRadiusDp)
            .background(colors.background)
            .padding(10.dp)
    ) {
        if (size.width < 220.dp) {
            // 2x2 Quick Action Grid
            Column(modifier = GlanceModifier.fillMaxSize()) {
                Row(modifier = GlanceModifier.fillMaxWidth().defaultWeight()) {
                    QuickTileButton(
                        label = "Resume",
                        iconRes = R.drawable.ic_widget_play,
                        colors = colors,
                        accent = true,
                        modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                        onClick = actionRunCallback<PlaybackActionCallback>(
                            actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_RESUME_LAST)
                        )
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    QuickTileButton(
                        label = "Offline",
                        iconRes = R.drawable.ic_widget_offline,
                        colors = colors,
                        accent = false,
                        modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                        onClick = actionRunCallback<PlaybackActionCallback>(
                            actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_PLAY_OFFLINE_MIX)
                        )
                    )
                }
                Spacer(GlanceModifier.height(6.dp))
                Row(modifier = GlanceModifier.fillMaxWidth().defaultWeight()) {
                    QuickTileButton(
                        label = "Favorites",
                        iconRes = R.drawable.ic_widget_fav_filled,
                        colors = colors,
                        accent = false,
                        modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                        onClick = actionRunCallback<DeepLinkActionCallback>(
                            actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_FAVORITES)
                        )
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    QuickTileButton(
                        label = "Search",
                        iconRes = R.drawable.ic_widget_search,
                        colors = colors,
                        accent = false,
                        modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                        onClick = actionRunCallback<DeepLinkActionCallback>(
                            actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_SEARCH)
                        )
                    )
                }
            }
        } else {
            // 4x2 Quick Launch Hub (Chips + Recent Albums)
            Column(modifier = GlanceModifier.fillMaxSize()) {
                Row(
                    modifier = GlanceModifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    CompactChip(
                        label = "Resume",
                        iconRes = R.drawable.ic_widget_play,
                        colors = colors,
                        highlight = true,
                        onClick = actionRunCallback<PlaybackActionCallback>(
                            actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_RESUME_LAST)
                        )
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    CompactChip(
                        label = "Offline",
                        iconRes = R.drawable.ic_widget_offline,
                        colors = colors,
                        highlight = false,
                        onClick = actionRunCallback<PlaybackActionCallback>(
                            actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_PLAY_OFFLINE_MIX)
                        )
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    CompactChip(
                        label = "Radio",
                        iconRes = R.drawable.ic_widget_radio,
                        colors = colors,
                        highlight = false,
                        onClick = actionRunCallback<PlaybackActionCallback>(
                            actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_START_RADIO)
                        )
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    CompactChip(
                        label = "Search",
                        iconRes = R.drawable.ic_widget_search,
                        colors = colors,
                        highlight = false,
                        onClick = actionRunCallback<DeepLinkActionCallback>(
                            actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_SEARCH)
                        )
                    )
                }
                Spacer(GlanceModifier.height(10.dp))
                if (snapshot.recentAlbums.isEmpty()) {
                    Row(
                        modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        QuickTileButton(
                            label = "Favorites",
                            iconRes = R.drawable.ic_widget_fav_filled,
                            colors = colors,
                            accent = false,
                            modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                            onClick = actionRunCallback<DeepLinkActionCallback>(
                                actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_FAVORITES)
                            )
                        )
                        Spacer(GlanceModifier.width(8.dp))
                        QuickTileButton(
                            label = "Now Playing",
                            iconRes = R.drawable.ic_stat_gamify,
                            colors = colors,
                            accent = false,
                            modifier = GlanceModifier.defaultWeight().fillMaxSize(),
                            onClick = actionRunCallback<DeepLinkActionCallback>(
                                actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_NOW_PLAYING)
                            )
                        )
                    }
                } else {
                    Row(
                        modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        snapshot.recentAlbums.take(4).forEachIndexed { idx, album ->
                            if (idx > 0) Spacer(GlanceModifier.width(6.dp))
                            RecentAlbumTile(album, colors, GlanceModifier.defaultWeight().fillMaxSize())
                        }
                    }
                }
            }
        }
    }
}

@UnstableApi
@Composable
private fun QuickTileButton(
    label: String,
    iconRes: Int,
    colors: ResolvedWidgetColors,
    accent: Boolean,
    modifier: GlanceModifier,
    onClick: androidx.glance.action.Action
) {
    val bg = if (accent) colors.accent else colors.surface
    val fg = if (accent) colors.background else colors.onBackground
    Column(
        modifier = modifier
            .cornerRadius(14.dp)
            .background(bg)
            .clickable(onClick)
            .padding(6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = label,
            colorFilter = ColorFilter.tint(ColorProvider(fg)),
            modifier = GlanceModifier.size(20.dp)
        )
        Spacer(GlanceModifier.height(3.dp))
        Text(
            text = label,
            style = TextStyle(
                color = ColorProvider(fg),
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold
            ),
            maxLines = 1
        )
    }
}

@UnstableApi
@Composable
private fun CompactChip(
    label: String,
    iconRes: Int,
    colors: ResolvedWidgetColors,
    highlight: Boolean,
    onClick: androidx.glance.action.Action
) {
    val bg = if (highlight) colors.accent else colors.surface
    val fg = if (highlight) colors.background else colors.onBackground
    Row(
        modifier = GlanceModifier
            .cornerRadius(14.dp)
            .background(bg)
            .clickable(onClick)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = label,
            colorFilter = ColorFilter.tint(ColorProvider(fg)),
            modifier = GlanceModifier.size(14.dp)
        )
        Spacer(GlanceModifier.width(4.dp))
        Text(
            text = label,
            style = TextStyle(
                color = ColorProvider(fg),
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold
            ),
            maxLines = 1
        )
    }
}

@UnstableApi
@Composable
private fun RecentAlbumTile(
    album: QuickLaunchAlbum,
    colors: ResolvedWidgetColors,
    modifier: GlanceModifier
) {
    val bmp = album.artworkPath?.takeIf { File(it).exists() }?.let {
        runCatching { BitmapFactory.decodeFile(it) }.getOrNull()
    }
    Box(
        modifier = modifier
            .cornerRadius(12.dp)
            .background(colors.surface)
            .clickable(
                actionRunCallback<PlaybackActionCallback>(
                    actionParametersOf(
                        WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_PLAY_ALBUM,
                        WidgetActionKeys.ALBUM_ID to album.albumId
                    )
                )
            ),
        contentAlignment = Alignment.BottomStart
    ) {
        if (bmp != null) {
            Image(
                provider = ImageProvider(bmp),
                contentDescription = album.title,
                contentScale = ContentScale.Crop,
                modifier = GlanceModifier.fillMaxSize().cornerRadius(12.dp)
            )
        }
        Box(
            modifier = GlanceModifier
                .fillMaxWidth()
                .background(colors.background.copy(alpha = 0.72f))
                .padding(horizontal = 5.dp, vertical = 3.dp)
        ) {
            Text(
                text = album.title,
                style = TextStyle(
                    color = ColorProvider(colors.onBackground),
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Medium
                ),
                maxLines = 1
            )
        }
    }
}

@UnstableApi
class QuickLaunchWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = QuickLaunchGlanceWidget()

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        CoroutineScope(Dispatchers.IO).launch {
            appWidgetIds.forEach { id -> WidgetConfigStore.delete(context, id) }
        }
    }
}

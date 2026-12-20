package dev.emify.client.widget

import android.content.Context
import android.graphics.Bitmap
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
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import dev.emify.client.R
import dev.emify.client.systemui.DeepLinkContract
import dev.emify.client.systemui.SystemUiActions
import dev.emify.client.systemui.UpNextItem
import dev.emify.client.systemui.WidgetSnapshot
import dev.emify.client.systemui.WidgetSnapshotStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File

@UnstableApi
class NowPlayingGlanceWidget : GlanceAppWidget() {

    override val sizeMode: SizeMode = SizeMode.Responsive(
        setOf(
            SIZE_MINI,
            SIZE_COMPACT_BAR,
            SIZE_EXPANDED_CARD,
            SIZE_PLAYER_QUEUE
        )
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
        val artworkBitmap = loadSafeBitmap(snapshot.artworkPath)

        provideContent {
            NowPlayingWidgetContent(
                snapshot = snapshot,
                colors = colors,
                cornerRadiusDp = config.cornerStyle.radiusDp.dp,
                artworkBitmap = artworkBitmap
            )
        }
    }

    private fun loadSafeBitmap(path: String?): Bitmap? {
        if (path.isNullOrBlank()) return null
        val file = File(path)
        if (!file.exists()) return null
        return runCatching { BitmapFactory.decodeFile(file.absolutePath) }.getOrNull()
    }

    companion object {
        val SIZE_MINI = DpSize(130.dp, 56.dp)
        val SIZE_COMPACT_BAR = DpSize(250.dp, 56.dp)
        val SIZE_EXPANDED_CARD = DpSize(250.dp, 120.dp)
        val SIZE_PLAYER_QUEUE = DpSize(250.dp, 210.dp)
    }
}

@UnstableApi
@Composable
private fun NowPlayingWidgetContent(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    cornerRadiusDp: Dp,
    artworkBitmap: Bitmap?
) {
    val size = LocalSize.current
    val openNowPlaying = actionRunCallback<DeepLinkActionCallback>(
        actionParametersOf(WidgetActionKeys.DEEP_LINK to DeepLinkContract.ROUTE_NOW_PLAYING)
    )

    Box(
        modifier = GlanceModifier
            .fillMaxSize()
            .cornerRadius(cornerRadiusDp)
            .background(colors.background)
            .clickable(openNowPlaying)
            .padding(12.dp)
    ) {
        if (!snapshot.hasActiveTrack) {
            IdleStateContent(colors = colors, compact = size.height < 110.dp)
        } else if (size.width < 220.dp) {
            MiniLayout(snapshot, colors, artworkBitmap)
        } else if (size.height < 110.dp) {
            CompactBarLayout(snapshot, colors, artworkBitmap)
        } else if (size.height < 190.dp) {
            ExpandedCardLayout(snapshot, colors, artworkBitmap)
        } else {
            PlayerWithQueueLayout(snapshot, colors, artworkBitmap)
        }
    }
}

@UnstableApi
@Composable
private fun IdleStateContent(colors: ResolvedWidgetColors, compact: Boolean) {
    Column(
        modifier = GlanceModifier.fillMaxSize(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalAlignment = Alignment.Start
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Image(
                provider = ImageProvider(R.drawable.ic_stat_gamify),
                contentDescription = "Gamify",
                colorFilter = ColorFilter.tint(ColorProvider(colors.accent)),
                modifier = GlanceModifier.size(22.dp)
            )
            Spacer(GlanceModifier.width(8.dp))
            Text(
                text = "Gamify",
                style = TextStyle(
                    color = ColorProvider(colors.onBackground),
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                ),
                maxLines = 1
            )
        }
        Spacer(GlanceModifier.height(if (compact) 6.dp else 10.dp))
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            ActionPill(
                label = "Resume",
                iconRes = R.drawable.ic_widget_play,
                bgColor = colors.accent,
                contentColor = colors.background,
                actionName = SystemUiActions.ACTION_RESUME_LAST
            )
            Spacer(GlanceModifier.width(8.dp))
            ActionPill(
                label = "Offline Mix",
                iconRes = R.drawable.ic_widget_offline,
                bgColor = colors.surface,
                contentColor = colors.onBackground,
                actionName = SystemUiActions.ACTION_PLAY_OFFLINE_MIX
            )
        }
    }
}

@UnstableApi
@Composable
private fun MiniLayout(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    artworkBitmap: Bitmap?
) {
    Row(
        modifier = GlanceModifier.fillMaxSize(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        ArtworkBox(artworkBitmap, colors, size = 40.dp, radius = 10.dp)
        Spacer(GlanceModifier.width(8.dp))
        Text(
            text = snapshot.title,
            style = TextStyle(
                color = ColorProvider(colors.onBackground),
                fontSize = 13.sp,
                fontWeight = FontWeight.Bold
            ),
            maxLines = 1,
            modifier = GlanceModifier.defaultWeight()
        )
        Spacer(GlanceModifier.width(4.dp))
        PlayPauseButton(snapshot.isPlaying, colors, size = 36.dp)
    }
}

@UnstableApi
@Composable
private fun CompactBarLayout(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    artworkBitmap: Bitmap?
) {
    Row(
        modifier = GlanceModifier.fillMaxSize(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        ArtworkBox(artworkBitmap, colors, size = 44.dp, radius = 10.dp)
        Spacer(GlanceModifier.width(10.dp))
        Column(modifier = GlanceModifier.defaultWeight()) {
            Text(
                text = snapshot.title,
                style = TextStyle(
                    color = ColorProvider(colors.onBackground),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold
                ),
                maxLines = 1
            )
            Text(
                text = snapshot.artist.ifBlank { "Unknown Artist" },
                style = TextStyle(
                    color = ColorProvider(colors.onSurfaceMuted),
                    fontSize = 12.sp
                ),
                maxLines = 1
            )
        }
        Spacer(GlanceModifier.width(6.dp))
        ControlIcon(R.drawable.ic_widget_prev, "Previous", colors.onBackground, SystemUiActions.ACTION_SKIP_PREV)
        Spacer(GlanceModifier.width(4.dp))
        PlayPauseButton(snapshot.isPlaying, colors, size = 38.dp)
        Spacer(GlanceModifier.width(4.dp))
        ControlIcon(R.drawable.ic_widget_next, "Next", colors.onBackground, SystemUiActions.ACTION_SKIP_NEXT)
    }
}

@UnstableApi
@Composable
private fun ExpandedCardLayout(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    artworkBitmap: Bitmap?
) {
    Column(modifier = GlanceModifier.fillMaxSize()) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            ArtworkBox(artworkBitmap, colors, size = 56.dp, radius = 12.dp)
            Spacer(GlanceModifier.width(12.dp))
            Column(modifier = GlanceModifier.defaultWeight()) {
                Text(
                    text = snapshot.title,
                    style = TextStyle(
                        color = ColorProvider(colors.onBackground),
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold
                    ),
                    maxLines = 1
                )
                Text(
                    text = snapshot.artist.ifBlank { "Unknown Artist" },
                    style = TextStyle(
                        color = ColorProvider(colors.onSurfaceMuted),
                        fontSize = 13.sp
                    ),
                    maxLines = 1
                )
                if (snapshot.album.isNotBlank()) {
                    Text(
                        text = snapshot.album,
                        style = TextStyle(
                            color = ColorProvider(colors.onSurfaceMuted),
                            fontSize = 11.sp
                        ),
                        maxLines = 1
                    )
                }
            }
            ControlIcon(
                iconRes = if (snapshot.isStarred) R.drawable.ic_widget_fav_filled else R.drawable.ic_widget_fav_outline,
                contentDesc = "Favorite",
                tint = if (snapshot.isStarred) colors.accent else colors.onSurfaceMuted,
                actionName = SystemUiActions.ACTION_TOGGLE_FAVORITE
            )
        }
        Spacer(GlanceModifier.defaultWeight())
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            ControlIcon(
                iconRes = R.drawable.ic_widget_shuffle,
                contentDesc = "Shuffle",
                tint = if (snapshot.shuffleEnabled) colors.accent else colors.onSurfaceMuted,
                actionName = SystemUiActions.ACTION_TOGGLE_SHUFFLE
            )
            Spacer(GlanceModifier.defaultWeight())
            ControlIcon(R.drawable.ic_widget_prev, "Previous", colors.onBackground, SystemUiActions.ACTION_SKIP_PREV)
            Spacer(GlanceModifier.width(12.dp))
            PlayPauseButton(snapshot.isPlaying, colors, size = 42.dp)
            Spacer(GlanceModifier.width(12.dp))
            ControlIcon(R.drawable.ic_widget_next, "Next", colors.onBackground, SystemUiActions.ACTION_SKIP_NEXT)
            Spacer(GlanceModifier.defaultWeight())
            val repeatIcon = if (snapshot.repeatMode == Player.REPEAT_MODE_ONE) {
                R.drawable.ic_widget_repeat_one
            } else {
                R.drawable.ic_widget_repeat
            }
            val repeatTint = if (snapshot.repeatMode != Player.REPEAT_MODE_OFF) {
                colors.accent
            } else {
                colors.onSurfaceMuted
            }
            ControlIcon(repeatIcon, "Repeat", repeatTint, SystemUiActions.ACTION_CYCLE_REPEAT)
        }
    }
}

@UnstableApi
@Composable
private fun PlayerWithQueueLayout(
    snapshot: WidgetSnapshot,
    colors: ResolvedWidgetColors,
    artworkBitmap: Bitmap?
) {
    Column(modifier = GlanceModifier.fillMaxSize()) {
        Box(modifier = GlanceModifier.fillMaxWidth().height(112.dp)) {
            ExpandedCardLayout(snapshot, colors, artworkBitmap)
        }
        Spacer(GlanceModifier.height(8.dp))
        Text(
            text = "UP NEXT",
            style = TextStyle(
                color = ColorProvider(colors.onSurfaceMuted),
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold
            )
        )
        Spacer(GlanceModifier.height(4.dp))
        if (snapshot.upNext.isEmpty()) {
            Text(
                text = "Queue empty — tap to explore",
                style = TextStyle(
                    color = ColorProvider(colors.onSurfaceMuted),
                    fontSize = 12.sp
                )
            )
        } else {
            snapshot.upNext.take(4).forEach { item ->
                UpNextRow(item, colors)
            }
        }
    }
}

@UnstableApi
@Composable
private fun UpNextRow(item: UpNextItem, colors: ResolvedWidgetColors) {
    Row(
        modifier = GlanceModifier
            .fillMaxWidth()
            .cornerRadius(8.dp)
            .clickable(
                actionRunCallback<PlaybackActionCallback>(
                    actionParametersOf(
                        WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_PLAY_QUEUE_INDEX,
                        WidgetActionKeys.QUEUE_INDEX to item.queueIndex
                    )
                )
            )
            .padding(vertical = 4.dp, horizontal = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = item.title,
            style = TextStyle(
                color = ColorProvider(colors.onBackground),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium
            ),
            maxLines = 1,
            modifier = GlanceModifier.defaultWeight()
        )
        if (item.artist.isNotBlank()) {
            Spacer(GlanceModifier.width(6.dp))
            Text(
                text = item.artist,
                style = TextStyle(
                    color = ColorProvider(colors.onSurfaceMuted),
                    fontSize = 11.sp
                ),
                maxLines = 1
            )
        }
    }
}

@Composable
private fun ArtworkBox(
    bitmap: Bitmap?,
    colors: ResolvedWidgetColors,
    size: Dp,
    radius: Dp
) {
    Box(
        modifier = GlanceModifier
            .size(size)
            .cornerRadius(radius)
            .background(colors.surface),
        contentAlignment = Alignment.Center
    ) {
        if (bitmap != null) {
            Image(
                provider = ImageProvider(bitmap),
                contentDescription = "Album artwork",
                contentScale = ContentScale.Crop,
                modifier = GlanceModifier.fillMaxSize().cornerRadius(radius)
            )
        } else {
            Image(
                provider = ImageProvider(R.drawable.ic_stat_gamify),
                contentDescription = "Gamify",
                colorFilter = ColorFilter.tint(ColorProvider(colors.accent)),
                modifier = GlanceModifier.size(size * 0.55f)
            )
        }
    }
}

@UnstableApi
@Composable
private fun PlayPauseButton(
    isPlaying: Boolean,
    colors: ResolvedWidgetColors,
    size: Dp
) {
    Box(
        modifier = GlanceModifier
            .size(size)
            .cornerRadius(size / 2)
            .background(colors.accent)
            .clickable(
                actionRunCallback<PlaybackActionCallback>(
                    actionParametersOf(WidgetActionKeys.ACTION_NAME to SystemUiActions.ACTION_PLAY_PAUSE)
                )
            ),
        contentAlignment = Alignment.Center
    ) {
        Image(
            provider = ImageProvider(if (isPlaying) R.drawable.ic_widget_pause else R.drawable.ic_widget_play),
            contentDescription = if (isPlaying) "Pause" else "Play",
            colorFilter = ColorFilter.tint(ColorProvider(colors.background)),
            modifier = GlanceModifier.size(size * 0.52f)
        )
    }
}

@UnstableApi
@Composable
private fun ControlIcon(
    iconRes: Int,
    contentDesc: String,
    tint: androidx.compose.ui.graphics.Color,
    actionName: String
) {
    Box(
        modifier = GlanceModifier
            .size(34.dp)
            .cornerRadius(17.dp)
            .clickable(
                actionRunCallback<PlaybackActionCallback>(
                    actionParametersOf(WidgetActionKeys.ACTION_NAME to actionName)
                )
            ),
        contentAlignment = Alignment.Center
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = contentDesc,
            colorFilter = ColorFilter.tint(ColorProvider(tint)),
            modifier = GlanceModifier.size(20.dp)
        )
    }
}

@UnstableApi
@Composable
private fun ActionPill(
    label: String,
    iconRes: Int,
    bgColor: androidx.compose.ui.graphics.Color,
    contentColor: androidx.compose.ui.graphics.Color,
    actionName: String
) {
    Row(
        modifier = GlanceModifier
            .cornerRadius(16.dp)
            .background(bgColor)
            .clickable(
                actionRunCallback<PlaybackActionCallback>(
                    actionParametersOf(WidgetActionKeys.ACTION_NAME to actionName)
                )
            )
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = label,
            colorFilter = ColorFilter.tint(ColorProvider(contentColor)),
            modifier = GlanceModifier.size(16.dp)
        )
        Spacer(GlanceModifier.width(4.dp))
        Text(
            text = label,
            style = TextStyle(
                color = ColorProvider(contentColor),
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold
            ),
            maxLines = 1
        )
    }
}

@UnstableApi
class NowPlayingWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = NowPlayingGlanceWidget()

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        CoroutineScope(Dispatchers.IO).launch {
            appWidgetIds.forEach { id -> WidgetConfigStore.delete(context, id) }
        }
    }
}

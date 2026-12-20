package dev.emify.wear

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material.*
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.Wearable
import org.json.JSONObject

data class WearQueueItem(
    val index: Int,
    val trackId: String,
    val title: String,
    val artist: String
)

data class WearUiState(
    val title: String = "Not Playing",
    val artist: String = "Open Gamify on phone",
    val isPlaying: Boolean = false,
    val isFavorite: Boolean = false,
    val volumePct: Int = 80,
    val transport: String = "Phone",
    val queue: List<WearQueueItem> = emptyList()
)

class WearMainActivity : ComponentActivity(), DataClient.OnDataChangedListener {
    private val uiState = mutableStateOf(WearUiState())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            WearGamifyApp(
                state = uiState.value,
                onCommand = { path, payload -> sendWearCommand(path, payload) }
            )
        }
    }

    override fun onResume() {
        super.onResume()
        val dataClient = Wearable.getDataClient(this)
        dataClient.addListener(this)
        // Hydrate latest cached snapshot immediately & ask phone for fresh state
        dataClient.dataItems.addOnSuccessListener { items ->
            try {
                for (item in items) {
                    if (item.uri.path == "/gamify/state") {
                        val raw = item.data?.toString(Charsets.UTF_8) ?: continue
                        parseStateJson(raw)?.let { uiState.value = it }
                    }
                }
            } finally {
                items.release()
            }
        }
        sendWearCommand("/gamify/cmd/request_state")
    }

    override fun onPause() {
        Wearable.getDataClient(this).removeListener(this)
        super.onPause()
    }

    override fun onDataChanged(events: DataEventBuffer) {
        for (event in events) {
            if (event.type == DataEvent.TYPE_CHANGED && event.dataItem.uri.path == "/gamify/state") {
                val raw = event.dataItem.data?.toString(Charsets.UTF_8) ?: continue
                parseStateJson(raw)?.let { uiState.value = it }
            }
        }
    }

    private fun parseStateJson(raw: String): WearUiState? {
        return runCatching {
            val obj = JSONObject(raw)
            val qArr = obj.optJSONArray("queue")
            val queue = buildList {
                if (qArr != null) {
                    for (i in 0 until qArr.length()) {
                        val item = qArr.optJSONObject(i) ?: continue
                        add(
                            WearQueueItem(
                                index = item.optInt("index", i),
                                trackId = item.optString("trackId", ""),
                                title = item.optString("title", ""),
                                artist = item.optString("artist", "")
                            )
                        )
                    }
                }
            }
            WearUiState(
                title = obj.optString("title", "Not Playing"),
                artist = obj.optString("artist", ""),
                isPlaying = obj.optBoolean("isPlaying", false),
                isFavorite = obj.optBoolean("isFavorite", false),
                volumePct = obj.optInt("volumePct", 80).coerceIn(0, 100),
                transport = "Phone",
                queue = queue
            )
        }.getOrNull()
    }

    private fun sendWearCommand(path: String, payload: String? = null) {
        val nodeClient = Wearable.getNodeClient(this)
        val msgClient = Wearable.getMessageClient(this)
        val bytes = payload?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        nodeClient.connectedNodes.addOnSuccessListener { nodes ->
            for (node in nodes) {
                msgClient.sendMessage(node.id, path, bytes)
            }
        }
    }
}

@Composable
private fun WearGamifyApp(
    state: WearUiState,
    onCommand: (String, String?) -> Unit
) {
    var showQueue by remember { mutableStateOf(false) }
    var localVol by remember(state.volumePct) { mutableStateOf(state.volumePct) }
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        runCatching { focusRequester.requestFocus() }
    }

    MaterialTheme {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color(0xFF0A0B12))
                .onRotaryScrollEvent { event ->
                    val delta = if (event.verticalScrollPixels > 0) 5 else -5
                    localVol = (localVol + delta).coerceIn(0, 100)
                    onCommand("/gamify/cmd/volume", localVol.toString())
                    true
                }
                .focusRequester(focusRequester)
                .focusable(),
            contentAlignment = Alignment.Center
        ) {
            if (showQueue) {
                ScalingLazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    item {
                        CompactChip(
                            onClick = { showQueue = false },
                            label = { Text("← Back to Player") }
                        )
                    }
                    items(state.queue) { item ->
                        Chip(
                            modifier = Modifier.fillMaxWidth(0.9f),
                            onClick = {
                                onCommand("/gamify/cmd/jump_queue", item.index.toString())
                                showQueue = false
                            },
                            label = {
                                Text(item.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            },
                            secondaryLabel = {
                                Text(item.artist, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        )
                    }
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = "${state.transport} · Vol $localVol%",
                        color = Color(0xFFA78BFA),
                        fontSize = 10.sp
                    )
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(
                            text = state.title,
                            color = Color.White,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center
                        )
                        Text(
                            text = state.artist,
                            color = Color(0xFF9CA3AF),
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center
                        )
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        CompactButton(onClick = { onCommand("/gamify/cmd/prev", null) }) {
                            Text("⏮")
                        }
                        Button(onClick = { onCommand("/gamify/cmd/toggle", null) }) {
                            Text(if (state.isPlaying) "⏸" else "▶")
                        }
                        CompactButton(onClick = { onCommand("/gamify/cmd/next", null) }) {
                            Text("⏭")
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        CompactChip(
                            onClick = { onCommand("/gamify/cmd/favorite", null) },
                            label = { Text(if (state.isFavorite) "♥" else "♡") }
                        )
                        CompactChip(
                            onClick = { showQueue = true },
                            label = { Text("Queue (${state.queue.size})") }
                        )
                    }
                }
            }
        }
    }
}

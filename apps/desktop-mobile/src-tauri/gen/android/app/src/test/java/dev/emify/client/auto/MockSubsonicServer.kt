package dev.emify.client.auto

import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Lightweight real HTTP/1.1 mock server using java.net.ServerSocket implementing the
 * Subsonic / Navidrome REST API for deterministic JVM unit & integration tests.
 */
class MockSubsonicServer {
    data class RecordedRequest(val path: String, val params: Map<String, String>)

    private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool: ExecutorService = Executors.newCachedThreadPool()
    @Volatile
    private var running = false

    val requests = CopyOnWriteArrayList<RecordedRequest>()
    val starredIds = linkedSetOf("s1", "s2")
    var failNextRequests = false
    var customHandler: ((String, Map<String, String>) -> Pair<Int, String>?)? = null

    val baseUrl: String
        get() = "http://127.0.0.1:${serverSocket.localPort}"

    fun start() {
        running = true
        pool.execute {
            while (running) {
                val socket = try {
                    serverSocket.accept()
                } catch (_: SocketException) {
                    break
                } catch (_: Exception) {
                    break
                }
                pool.execute {
                    socket.use { s ->
                        val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                        val requestLine = reader.readLine() ?: return@use
                        // Drain request headers
                        while (true) {
                            val line = reader.readLine()
                            if (line.isNullOrEmpty()) break
                        }
                        val target = requestLine.split(" ").getOrNull(1) ?: "/"
                        val qIdx = target.indexOf('?')
                        val rawPath = if (qIdx >= 0) target.substring(0, qIdx) else target
                        val rawQuery = if (qIdx >= 0) target.substring(qIdx + 1) else null
                        val path = rawPath.removePrefix("/rest/")
                        val params = parseQuery(rawQuery)
                        requests.add(RecordedRequest(path, params))

                        val (status, body) = if (failNextRequests) {
                            503 to """{"subsonic-response":{"status":"failed","error":{"code":0,"message":"unavailable"}}}"""
                        } else {
                            customHandler?.invoke(path, params) ?: handleDefault(path, params)
                        }

                        val bytes = body.toByteArray(Charsets.UTF_8)
                        val statusText = if (status in 200..299) "OK" else "Error"
                        val header = buildString {
                            append("HTTP/1.1 $status $statusText\r\n")
                            append("Content-Type: application/json; charset=utf-8\r\n")
                            append("Content-Length: ${bytes.size}\r\n")
                            append("Connection: close\r\n\r\n")
                        }
                        val out = s.getOutputStream()
                        out.write(header.toByteArray(Charsets.US_ASCII))
                        out.write(bytes)
                        out.flush()
                    }
                }
            }
        }
    }

    fun stop() {
        running = false
        runCatching { serverSocket.close() }
        pool.shutdownNow()
    }

    private fun handleDefault(path: String, params: Map<String, String>): Pair<Int, String> {
        return when (path) {
            "getAlbumList2.view" -> {
                val type = params["type"] ?: "newest"
                200 to ok(
                    """
                    "albumList2": {
                      "album": [
                        {"id":"alb_${type}_1","name":"Album $type One","artist":"Daft Punk","artistId":"ar1","year":2013,"songCount":10,"coverArt":"cov_alb_1"},
                        {"id":"alb_${type}_2","name":"Album $type Two","artist":"M83","artistId":"ar2","year":2011,"songCount":8,"coverArt":"cov_alb_2"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getAlbum.view" -> {
                val id = params["id"] ?: "alb1"
                200 to ok(
                    """
                    "album": {
                      "id":"$id","name":"Discovery","artist":"Daft Punk",
                      "song": [
                        {"id":"s1","title":"One More Time","artist":"Daft Punk","album":"Discovery","albumId":"$id","duration":320,"track":1,"discNumber":1,"year":2001,"genre":"Electronic","coverArt":"cov_s1","starred":"2026-01-01T00:00:00Z"},
                        {"id":"s2","title":"Aerodynamic","artist":"Daft Punk","album":"Discovery","albumId":"$id","duration":212,"track":2,"discNumber":1,"year":2001,"genre":"Electronic","coverArt":"cov_s2"},
                        {"id":"s3","title":"Digital Love","artist":"Daft Punk","album":"Discovery","albumId":"$id","duration":298,"track":3,"discNumber":1,"year":2001,"genre":"Electronic","coverArt":"cov_s3"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getArtists.view" -> 200 to ok(
                """
                "artists": {
                  "index": [
                    {"name":"D","artist":[{"id":"ar1","name":"Daft Punk","albumCount":4,"coverArt":"cov_ar1"}]},
                    {"name":"M","artist":{"id":"ar2","name":"M83","albumCount":3,"coverArt":"cov_ar2"}}
                  ]
                }
                """.trimIndent()
            )
            "getArtist.view" -> {
                val id = params["id"] ?: "ar1"
                200 to ok(
                    """
                    "artist": {
                      "id":"$id","name":"Daft Punk","albumCount":2,"coverArt":"cov_ar1",
                      "album": [
                        {"id":"alb_disc","name":"Discovery","artist":"Daft Punk","year":2001,"songCount":14,"coverArt":"cov_disc"},
                        {"id":"alb_ram","name":"Random Access Memories","artist":"Daft Punk","year":2013,"songCount":13,"coverArt":"cov_ram"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getTopSongs.view" -> 200 to ok(
                """
                "topSongs": {
                  "song": [
                    {"id":"s1","title":"One More Time","artist":"Daft Punk","album":"Discovery","duration":320,"coverArt":"cov_s1"},
                    {"id":"s4","title":"Get Lucky","artist":"Daft Punk","album":"Random Access Memories","duration":369,"coverArt":"cov_s4"}
                  ]
                }
                """.trimIndent()
            )
            "getPlaylists.view" -> 200 to ok(
                """
                "playlists": {
                  "playlist": [
                    {"id":"pl1","name":"Chill Vibes","songCount":12,"duration":2400,"coverArt":"cov_pl1"},
                    {"id":"pl2","name":"Highway Workout","songCount":20,"duration":4200,"coverArt":"cov_pl2"}
                  ]
                }
                """.trimIndent()
            )
            "getPlaylist.view" -> {
                val id = params["id"] ?: "pl1"
                200 to ok(
                    """
                    "playlist": {
                      "id":"$id","name":"Chill Vibes",
                      "entry": [
                        {"id":"s10","title":"Midnight City","artist":"M83","album":"Hurry Up, We're Dreaming","duration":243,"coverArt":"cov_s10"},
                        {"id":"s11","title":"Wait","artist":"M83","album":"Hurry Up, We're Dreaming","duration":343,"coverArt":"cov_s11"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getStarred2.view" -> {
                val songJson = starredIds.joinToString(",") { sid ->
                    """{"id":"$sid","title":"Starred $sid","artist":"Daft Punk","album":"Discovery","duration":240,"coverArt":"cov_$sid","starred":"2026-01-01T00:00:00Z"}"""
                }
                200 to ok(
                    """
                    "starred2": {
                      "song": [$songJson],
                      "album": [
                        {"id":"alb_star_1","name":"Discovery","artist":"Daft Punk","year":2001,"coverArt":"cov_disc"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getGenres.view" -> 200 to ok(
                """
                "genres": {
                  "genre": [
                    {"value":"Electronic","songCount":120,"albumCount":14},
                    {"value":"Jazz","songCount":45,"albumCount":6},
                    {"value":"Rock","songCount":210,"albumCount":25}
                  ]
                }
                """.trimIndent()
            )
            "getSongsByGenre.view" -> {
                val genre = params["genre"] ?: "Electronic"
                200 to ok(
                    """
                    "songsByGenre": {
                      "song": [
                        {"id":"sg1","title":"Genre Track 1","artist":"Artist A","album":"Album A","duration":210,"genre":"$genre","coverArt":"cov_sg1"},
                        {"id":"sg2","title":"Genre Track 2","artist":"Artist B","album":"Album B","duration":195,"genre":"$genre","coverArt":"cov_sg2"}
                      ]
                    }
                    """.trimIndent()
                )
            }
            "getRandomSongs.view" -> 200 to ok(
                """
                "randomSongs": {
                  "song": [
                    {"id":"r1","title":"Random One","artist":"Artist R1","album":"Rand","duration":200,"coverArt":"cov_r1"},
                    {"id":"r2","title":"Random Two","artist":"Artist R2","album":"Rand","duration":215,"coverArt":"cov_r2"}
                  ]
                }
                """.trimIndent()
            )
            "getSimilarSongs2.view" -> 200 to ok(
                """
                "similarSongs2": {
                  "song": [
                    {"id":"sim1","title":"Similar Track 1","artist":"Justice","album":"Cross","duration":230,"coverArt":"cov_sim1"},
                    {"id":"sim2","title":"Similar Track 2","artist":"Kavinsky","album":"OutRun","duration":258,"coverArt":"cov_sim2"}
                  ]
                }
                """.trimIndent()
            )
            "search3.view" -> {
                val q = (params["query"] ?: "").lowercase()
                val songs = mutableListOf<String>()
                val albums = mutableListOf<String>()
                val artists = mutableListOf<String>()
                if (q.contains("daft") || q.contains("one more")) {
                    songs.add("""{"id":"s1","title":"One More Time","artist":"Daft Punk","album":"Discovery","duration":320,"coverArt":"cov_s1"}""")
                    songs.add("""{"id":"s4","title":"Get Lucky","artist":"Daft Punk","album":"Random Access Memories","duration":369,"coverArt":"cov_s4"}""")
                    albums.add("""{"id":"alb_disc","name":"Discovery","artist":"Daft Punk","year":2001,"coverArt":"cov_disc"}""")
                    artists.add("""{"id":"ar1","name":"Daft Punk","albumCount":4,"coverArt":"cov_ar1"}""")
                }
                if (q.contains("midnight") || q.contains("m83")) {
                    songs.add("""{"id":"s10","title":"Midnight City","artist":"M83","album":"Hurry Up, We're Dreaming","duration":243,"coverArt":"cov_s10"}""")
                    artists.add("""{"id":"ar2","name":"M83","albumCount":3,"coverArt":"cov_ar2"}""")
                }
                if (q.contains("discovery")) {
                    albums.add("""{"id":"alb_disc","name":"Discovery","artist":"Daft Punk","year":2001,"coverArt":"cov_disc"}""")
                }
                200 to ok(
                    """
                    "searchResult3": {
                      "song": [${songs.joinToString(",")}],
                      "album": [${albums.joinToString(",")}],
                      "artist": [${artists.joinToString(",")}]
                    }
                    """.trimIndent()
                )
            }
            "star.view" -> {
                params["id"]?.let { starredIds.add(it) }
                200 to ok("")
            }
            "unstar.view" -> {
                params["id"]?.let { starredIds.remove(it) }
                200 to ok("")
            }
            "scrobble.view" -> 200 to ok("")
            else -> 404 to """{"subsonic-response":{"status":"failed","error":{"code":70,"message":"Not found"}}}"""
        }
    }

    private fun ok(inner: String): String {
        val comma = if (inner.isBlank()) "" else ",$inner"
        return """{"subsonic-response":{"status":"ok","version":"1.16.1"$comma}}"""
    }

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split("&")) {
            val idx = pair.indexOf('=')
            if (idx > 0) {
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                out[k] = v
            }
        }
        return out
    }
}

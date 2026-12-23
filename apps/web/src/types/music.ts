export type TrackSource = "navidrome" | "downloaded" | "local_private";

export type TransitionMode = "off" | "gapless" | "smart_crossfade" | "auto_mix" | "myxer";

export type MyxerStylePreset =
  | "dynamic"
  | "vocal_relay"
  | "club_smooth"
  | "radio_tight"
  | "velvet_fade"
  | "power_drop";

export interface MyxerTuning {
  /** Max seconds before track end Myxer may jump in on a ramp-down (0 = never cut early, default 10). */
  earlyMixWindowSec: number;
  /** Target blend duration / softness in seconds (3..14, default 7). */
  smoothnessSec: number;
  /** Whether to trim long (>12s) instrumental intros on Track B ("auto" | "off" | "on"). */
  trimLongIntros: "auto" | "off" | "on";
}

export type MyxerMoveKind =
  | "gapless_album"
  | "harmonic_blend"
  | "vocal_relay"
  | "energy_glide"
  | "hard_cut"
  | "loop_out_extend";

export interface MyxerTrackAnalysis {
  trackId: string;
  durationSec: number;
  bpm: number;
  bpmSource?: "tag" | "detected";
  beatConfidence?: number;
  beatGridOffsetSec: number;
  introOnsetSec?: number;
  introPhraseEndSec: number;
  outroPhraseStartSec: number;
  outroRampDownSec?: number | null;
  outroDecaySec?: number;
  firstVocalSec: number | null;
  lastVocalSec: number | null;
  introEnergy?: number;
  bodyEnergy?: number;
  outroEnergy?: number;
  introBrightness?: number;
  outroBrightness?: number;
  coldOpen: boolean;
  abruptEnding: boolean;
  source: "pcm" | "pcm+lyrics" | "heuristic" | "gamifai";
  analyzedAt: number;
}

export interface GamifaiTrackProfile {
  schemaVersion: number;
  trackId: string;
  durationSec: number;
  bpm: number;
  bpmSource: "tag" | "detected";
  beatConfidence: number;
  beatGridOffsetSec: number;
  introOnsetSec: number;
  introPhraseEndSec: number;
  outroPhraseStartSec: number;
  outroRampDownSec?: number | null;
  outroDecaySec: number;
  firstVocalSec: number | null;
  lastVocalSec: number | null;
  introEnergy: number;
  bodyEnergy: number;
  outroEnergy: number;
  introBrightness: number;
  outroBrightness: number;
  coldOpen: boolean;
  abruptEnding: boolean;
  source: string;
  analyzedAt: number;
}

export interface GamifaiStatus {
  analyzedCount: number;
  queuedCount: number;
  scanning: boolean;
  sidecarEnabled: boolean;
}

export interface MyxerTransitionPlan {
  move: MyxerMoveKind;
  preset: MyxerStylePreset;
  label: string;
  crossfadeSecs: number;
  mixOutSec: number;
  cueInSec: number;
  bassSwapAtFraction: number;
  initialPlaybackRate: number;
  postMixReturnBars: number;
  bpmDeltaPct: number;
  isHalfOrDoubleTime: boolean;
  vocalDuckDb: number;
  echoDelaySec: number;
  echoFeedback: number;
  loopBeatCount: number;
  compatibilityScore: number;
  harmonicDistance: number | null;
  outgoingBpm: number | null;
  incomingBpm: number | null;
}

export interface MyxerPreviewBadge {
  move: MyxerMoveKind;
  preset: MyxerStylePreset;
  label: string;
  bpmDeltaPct: number;
  incomingTrackId?: string;
}

export type RepeatMode = "off" | "all" | "one";

export type ReplayGainMode = "off" | "track" | "album";

export type NavTab =
  | "home"
  | "favorites"
  | "stats"
  | "albums"
  | "tracks"
  | "artists"
  | "playlists"
  | "album_detail"
  | "artist_detail"
  | "playlist_detail"
  | "radio"
  | "ingest"
  | "tagger"
  | "connect"
  | "jam_guest"
  | `plugin:${string}`;

export interface RouteParams {
  id?: string;
  code?: string;
  token?: string;
}

export interface RouteEntry {
  tab: NavTab;
  id?: string; // albumId, artistName/id, or playlistId
  params?: RouteParams;
}

export type MoodFilter = "All" | "Energize" | "Relax" | "Focus" | "Workout" | "Late Night";

export type LyricSinger = "v1" | "v2" | "duet";

export interface LyricWord {
  timeSec: number;
  startTimeSec?: number;
  endSec?: number;
  text: string;
  isBackground?: boolean;
  singer?: LyricSinger;
}

export interface LyricLine {
  timeSec: number;
  endSec?: number;
  text: string;
  words?: LyricWord[];
  translation?: string;
  romanization?: string;
  singer?: LyricSinger;
  isBackground?: boolean;
  backgroundText?: string;
  backgroundWords?: LyricWord[];
}

export interface ArtistCreditRef {
  id?: string;
  name: string;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  /** Structured multi-artist entries from OpenSubsonic `song.artists`. */
  artists?: ArtistCreditRef[];
  /** Display artist string from OpenSubsonic `song.displayArtist`. */
  displayArtist?: string;
  album: string;
  albumId?: string;
  albumArtist?: string;
  /** Structured album-artist entries from OpenSubsonic `song.albumArtists`. */
  albumArtists?: ArtistCreditRef[];
  /** Display album-artist string from OpenSubsonic `song.displayAlbumArtist`. */
  displayAlbumArtist?: string;
  durationSecs: number;
  trackNumber?: number;
  discNumber?: number;
  year?: number;
  genre?: string;
  /** Multi-genre tags from OpenSubsonic / embedded metadata. */
  genres?: string[];
  /** Multi-mood tags from OpenSubsonic / embedded metadata. */
  moods?: string[];
  /** Normalized custom tags (grouping, comment keywords/hashtags). */
  tags?: string[];
  /** Explicit ISO/tag language code when present in metadata. */
  language?: string;
  bitrateKbps?: number;
  bitDepth?: number;
  sampleRateHz?: number;
  channels?: number;
  sizeBytes?: number;
  path?: string;
  dateAdded?: string;
  lastPlayed?: string;
  plays?: number;
  rating?: number; // 0-5 (Feishin & Symfonium)
  suffix?: string;
  coverArtUrl?: string;
  coverArtId?: string;
  streamUrl?: string;
  /** Optional embedded chapter / break timestamps in seconds (for Long-Listen Skip) */
  breaksSec?: number[];
  starred?: boolean;
  bpm?: number;
  camelotKey?: string;
  mood?: Exclude<MoodFilter, "All">;
  palette: [string, string, string];
  source: TrackSource;
  /** Distinguishes explicit user downloads ("manual", exempt from auto-eviction) from rolling queue "precache". */
  offlineOrigin?: "manual" | "precache";
  syncedLyrics?: LyricLine[];
  plainLyrics?: string;
  replayGainTrackDb?: number;
  replayGainAlbumDb?: number;
  replayGainTrackPeak?: number;
  replayGainAlbumPeak?: number;
}

export interface Album {
  id: string;
  name: string;
  artist: string;
  artistId?: string;
  artists?: ArtistCreditRef[];
  albumArtists?: ArtistCreditRef[];
  displayArtist?: string;
  isCompilation?: boolean;
  year?: number;
  genre?: string;
  /** Multi-genre tags from OpenSubsonic / embedded metadata. */
  genres?: string[];
  /** Multi-mood tags from OpenSubsonic / embedded metadata. */
  moods?: string[];
  /** Normalized custom tags (grouping, comment keywords/hashtags). */
  tags?: string[];
  /** Explicit ISO/tag language code when present in metadata. */
  language?: string;
  songCount: number;
  coverArtUrl?: string;
  coverArtId?: string;
  palette: [string, string, string];
}

export interface ArtistSummary {
  id: string;
  name: string;
  albumCount: number;
  coverArtUrl?: string;
  roles?: string[];
  musicBrainzId?: string;
}

export interface PlaylistSummary {
  id: string;
  name: string;
  songCount: number;
  durationLabel: string;
  coverArtUrl: string;
  trackIds: string[];
}

export interface GenreItem {
  name: string;
  accent: string;
  songCount?: number;
  albumCount?: number;
}

export interface MixCard {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  palette: [string, string];
  trackIds: string[];
}

export interface ParametricEqBand {
  id: string;
  enabled: boolean;
  type: "peaking" | "lowshelf" | "highshelf" | "highpass" | "lowpass" | "notch";
  frequency: number;
  gainDb: number;
  q: number;
}

export interface EqSettings {
  enabled: boolean;
  preset: string;
  preampDb: number;
  bands: number[]; // 10 bands: 32, 64, 125, 250, 500, 1k, 2k, 4k, 8k, 16k Hz (-12..+12 dB)
  replayGain: ReplayGainMode;
  playbackSpeed: number;
  mode?: "graphic" | "parametric";
  parametricBands?: ParametricEqBand[];
  crossfeed?: number; // 0..1 Bauer headphone crossfeed blend
  stereoBalance?: number; // -1 (L) .. 0 (Center) .. +1 (R)
  monoDownmix?: boolean;
}

export type MusicProviderType = "subsonic" | "jellyfin" | "plex";

export interface ServerConfig {
  navidromeUrl: string;
  username: string;
  password: string;
  providerType?: MusicProviderType;
  apiKey?: string;
  companionUrl?: string;
  demoMode: boolean;
  localOnlyMode?: boolean;
}

export type SessionStatus =
  | "unauthenticated"
  | "authenticating"
  | "authenticated"
  | "demo"
  | "guest_jam";

export type VocalPreset = "original" | "lead_reduced" | "instrumental";

export interface SavedQueueSnapshot {
  id: string;
  name: string;
  trackIds: string[];
  tracks?: Track[];
  queueIndex: number;
  createdAt: number;
}

export type LibrarySortField =
  | "title"
  | "artist"
  | "album"
  | "year"
  | "genre"
  | "bpm"
  | "bitrate"
  | "duration"
  | "plays"
  | "rating"
  | "dateAdded";

export type SortDirection = "asc" | "desc";

export interface LibrarySort {
  field: LibrarySortField;
  direction: SortDirection;
}

export interface LibraryFilters {
  source: "all" | TrackSource;
  genre: string | null;
  mood: MoodFilter;
  starredOnly: boolean;
  losslessOnly: boolean;
  minRating: number;
  bpmMin?: number;
  bpmMax?: number;
  yearMin?: number;
  yearMax?: number;
}

export interface DownloadProgressState {
  active: boolean;
  total: number;
  completed: number;
  failed: number;
  currentTrackId?: string;
  currentTrackTitle?: string;
}

export interface CacheStats {
  offlineTrackCount: number;
  offlineStorageBytes: number;
  localTrackCount: number;
  localStorageBytes: number;
  quotaBytes: number;
}

export type UiDensity = "compact" | "comfortable" | "spacious";
export type StreamingQuality = "original" | "320" | "192" | "128";
export type StreamFormat = "raw" | "opus" | "mp3" | "aac" | "flac";
export type PlayerBarPreset = "balanced" | "power" | "minimal" | "custom";

export interface PlayerBarControlsConfig {
  signalPath: boolean;
  rating: boolean;
  favorite: boolean;
  radio: boolean;
  share: boolean;
  addToPlaylist: boolean;
  connectJam: boolean;
  eq: boolean;
  karaoke: boolean;
  autoMix: boolean;
  queueToggle: boolean;
  fullscreen: boolean;
}

export type TrackTableColumn =
  | "index"
  | "title"
  | "artist"
  | "album"
  | "source"
  | "codec"
  | "bpm"
  | "year"
  | "plays"
  | "rating"
  | "duration"
  | "actions";

export type LyricsOverlayMode = "off" | "romanized" | "translated" | "both";
export type MetadataLocalizationMode = "off" | "alongside" | "prefer_localized";
export type LocalizationProvider = "auto" | "libretranslate" | "deepl";

export interface UserPreferences {
  density: UiDensity;
  visibleColumns: TrackTableColumn[];
  streamingQuality: StreamingQuality;
  streamFormat: StreamFormat;
  scrobbleEnabled: boolean;
  autoMixDurationSec: number;
  playPauseFadeEnabled: boolean;
  playPauseFadeMs: number;
  dynamicSkipEnabled: boolean;
  dynamicSkipDurationSec: number;
  audioOutputDeviceId: string;
  lyricsOverlayMode?: LyricsOverlayMode;
  metadataLocalizationMode?: MetadataLocalizationMode;
  localizationTargetLang?: string;
  localizationProvider?: LocalizationProvider;
  localizationCustomEndpoint?: string;
  localizationCustomApiKey?: string;
}

export interface IngestJob {
  id: string;
  sourceLabel: string;
  kind: "youtube" | "upload";
  autoSync?: boolean;
  status: "queued" | "downloading" | "tagging" | "scanning" | "completed" | "failed";
  progressPct: number;
  createdAt: string;
  error?: string;
}

export interface PlaylistSubscription {
  id: string;
  url: string;
  format: string;
  intervalMins: number;
  lastSyncedAt?: string;
  createdAt: string;
}

export type DevicePlatform = "Web" | "Linux" | "Windows" | "Android" | "Chromecast" | "DLNA";

export interface ConnectDeviceProtocol {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  isActive: boolean;
  volume: number;
  lastSeen: number;
  capabilities: string[];
  ownerUser?: string;
}

/** Compatible with both Phase 4 wire payloads (`deviceId`/`isActive`) and legacy `DEMO_DEVICES` (`id`/`active`). */
export interface ConnectDevice {
  deviceId?: string;
  /** @deprecated Use `deviceId` */
  id?: string;
  name: string;
  platform: DevicePlatform;
  isActive?: boolean;
  /** @deprecated Use `isActive` */
  active?: boolean;
  volume: number;
  lastSeen?: number;
  capabilities?: string[];
  ownerUser?: string;
}

export type CastProtocol = "chromecast" | "dlna" | "sonos" | "airplay";
export type CastTargetStatus = "available" | "connecting" | "playing" | "paused" | "error";

export interface CastTarget {
  targetId: string;
  name: string;
  protocol: CastProtocol;
  host: string;
  port: number;
  model?: string;
  roomName?: string;
  pairingRequired?: boolean;
  isManual: boolean;
  status: CastTargetStatus;
  errorMessage?: string;
}

export interface CastDiagnostics {
  multicastAvailable: boolean;
  dockerBridgeSuspected: boolean;
  mdnsEnabled: boolean;
  ssdpEnabled: boolean;
  lastScanAt?: number;
  message?: string;
}

export interface JamPermissions {
  guestCanAdd: boolean;
  guestCanVote: boolean;
  guestCanReorder: boolean;
  guestCanControlPlayback: boolean;
}

export interface JamParticipant {
  participantId: string;
  displayName: string;
  isGuest: boolean;
  isHost: boolean;
  joinedAt: number;
}

export interface JamTrackRef {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  coverUrl?: string;
  streamUrl?: string;
  /** Optional embedded chapter / break timestamps in seconds (for Long-Listen Skip) */
  breaksSec?: number[];
}

export interface JamQueueItem {
  itemId: string;
  trackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  coverUrl?: string;
  addedBy: string;
  votes: number;
  voterIds: string[];
}

export interface JamReactionEvent {
  id: string;
  roomCode: string;
  participantId?: string;
  displayName?: string;
  emoji: string;
  tsMs: number;
}

export interface JamHistoryTrack {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
}

export interface JamHistoryEntry {
  id: string;
  roomCode: string;
  hostUser: string;
  startedAtMs: number;
  endedAtMs: number;
  participants: string[];
  tracks: JamHistoryTrack[];
  reactionCount: number;
}

export interface JamSession {
  roomCode: string;
  hostDeviceId: string;
  hostUser: string;
  partyRemoteOnly: boolean;
  queueLocked: boolean;
  permissions: JamPermissions;
  participants: JamParticipant[];
  queue: JamQueueItem[];
  currentTrack?: JamTrackRef;
  positionMs: number;
  isPlaying: boolean;
  anchorServerTsMs: number;
  skipVoterIds?: string[];
}

export type JamRole = "none" | "host" | "participant" | "guest";
export type WsStatus = "disconnected" | "connecting" | "connected" | "error";

export type RemoteCommandAction =
  | "play"
  | "pause"
  | "toggle"
  | "seek"
  | "next"
  | "prev"
  | "set_volume"
  | "play_track";

export interface RemoteCommandPayload {
  targetDeviceId: string;
  command: RemoteCommandAction;
  positionMs?: number;
  volume?: number;
  trackId?: string;
}

export type CastCommandAction = "load" | "play" | "pause" | "seek" | "set_volume" | "stop";
export type JamCommandAction =
  | "add"
  | "add_next"
  | "play_now"
  | "clear_queue"
  | "vote"
  | "reorder"
  | "remove"
  | "play"
  | "pause"
  | "seek"
  | "next"
  | "vote_skip"
  | "lock_queue"
  | "set_permissions"
  | "kick"
  | "end";

export interface PlaybackSnapshot {
  sourceDeviceId: string;
  activeDeviceId: string;
  trackId?: string;
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  positionMs: number;
  isPlaying: boolean;
  volume: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  queueTrackIds: string[];
  serverTsMs: number;
}

export type RealtimeMessage =
  | {
      type: "auth_hello";
      deviceId: string;
      deviceName: string;
      platform: DevicePlatform;
      sessionToken?: string;
      user?: string;
      password?: string;
      guestToken?: string;
      roomCode?: string;
    }
  | {
      type: "auth_ack";
      ok: boolean;
      deviceId: string;
      role: string;
      serverTsMs: number;
      error?: string;
    }
  | { type: "ping"; clientTsMs: number }
  | { type: "pong"; clientTsMs: number; serverTsMs?: number }
  | { type: "device_announce"; device: ConnectDeviceProtocol }
  | { type: "device_list"; devices: ConnectDeviceProtocol[] }
  | ({ type: "playback_state" } & PlaybackSnapshot)
  | ({ type: "remote_command" } & RemoteCommandPayload)
  | {
      type: "playback_transfer";
      fromDeviceId: string;
      targetDeviceId: string;
      trackId?: string;
      positionMs: number;
      isPlaying: boolean;
      queueTrackIds: string[];
    }
  | { type: "cast_targets"; targets: CastTarget[]; diagnostics?: CastDiagnostics }
  | {
      type: "cast_command";
      targetId: string;
      action: CastCommandAction;
      trackId?: string;
      positionMs?: number;
      volume?: number;
    }
  | { type: "jam_state_sync"; session: JamSession; serverTsMs: number }
  | {
      type: "jam_reaction";
      roomCode: string;
      participantId?: string;
      displayName?: string;
      emoji: string;
      tsMs?: number;
    }
  | {
      type: "jam_command";
      roomCode: string;
      action: JamCommandAction;
      track?: JamTrackRef;
      tracks?: JamTrackRef[];
      trackId?: string;
      itemId?: string;
      fromIndex?: number;
      toIndex?: number;
      positionMs?: number;
      queueLocked?: boolean;
      permissions?: Partial<JamPermissions>;
      participantId?: string;
    }
  | { type: "error"; code: string; message: string };

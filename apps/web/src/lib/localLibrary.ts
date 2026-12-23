import { parseBlob } from "music-metadata";
import type { Track } from "../types/music";
import {
  isAbortError,
  registerTransientObjectUrl,
  saveLocalPrivateTrack,
} from "./offlineCache";

const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "flac",
  "opus",
  "ogg",
  "oga",
  "m4a",
  "m4b",
  "mp4",
  "aac",
  "wav",
  "webm",
]);

const EXT_TO_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  flac: "audio/flac",
  opus: "audio/ogg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  webm: "audio/webm",
};

const FOLDER_COVER_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp"]);

function makeLocalCover(title: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#4f46e5"/>
        <stop offset="100%" stop-color="#11121c"/>
      </linearGradient>
    </defs>
    <rect width="400" height="400" fill="url(#g)"/>
    <circle cx="200" cy="200" r="100" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="2"/>
    <text x="24" y="366" font-family="system-ui, sans-serif" font-size="20" font-weight="700" fill="rgba(255,255,255,0.88)">${title.slice(0, 18)}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function probeAudioDuration(
  file: File,
  options?: { shouldAbort?: () => boolean; signal?: AbortSignal }
): Promise<number> {
  if (options?.shouldAbort?.() || options?.signal?.aborted) {
    return Promise.resolve(0);
  }
  if (
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof Audio === "undefined"
  ) {
    return Promise.resolve(0);
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = "metadata";
    let settled = false;
    let unregister: (() => void) | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const finish = (duration: number, revokeUrl = true) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.src = "";
      options?.signal?.removeEventListener("abort", onAbort);
      const cleanupFn = unregister;
      unregister = null;
      if (revokeUrl) {
        cleanupFn?.();
      }
      resolve(duration);
    };

    const onAbort = () => {
      finish(0, true);
    };

    unregister = registerTransientObjectUrl(url, () => {
      finish(0, false);
    });

    if (options?.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    timeoutId = setTimeout(() => {
      finish(0, true);
    }, 1500);

    audio.onloadedmetadata = () => {
      const dur = Number.isFinite(audio.duration) ? Math.round(audio.duration) : 0;
      finish(dur, true);
    };
    audio.onerror = () => {
      finish(0, true);
    };
    audio.src = url;

    if (options?.shouldAbort?.() || options?.signal?.aborted) {
      onAbort();
    }
  });
}

function parseFilenameMetadata(file: File): { artist: string; title: string; album: string; suffix: string } {
  const parts = file.name.split(".");
  const suffix = (parts.length > 1 ? parts.pop() : "audio")?.toLowerCase() ?? "audio";
  const baseName = parts.join(".").replace(/^\d+\s*[-._]\s*/, "");

  // Extract album folder name if imported via webkitdirectory
  const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || "";
  const pathSegments = relPath.split("/").filter(Boolean);
  let album = pathSegments.length >= 2 ? pathSegments[pathSegments.length - 2] : "Local Library";
  let folderArtist = pathSegments.length >= 3 ? pathSegments[pathSegments.length - 3] : "";
  if (!folderArtist && album.includes(" - ")) {
    const [maybeArtist, ...maybeAlbum] = album.split(" - ");
    if (maybeArtist.trim() && maybeAlbum.join(" - ").trim()) {
      folderArtist = maybeArtist.trim();
      album = maybeAlbum.join(" - ").trim();
    }
  }

  if (baseName.includes(" - ")) {
    const [artist, ...rest] = baseName.split(" - ");
    return {
      artist: artist.trim() || folderArtist || "Local Artist",
      title: rest.join(" - ").trim() || baseName,
      album,
      suffix,
    };
  }

  return {
    artist: folderArtist || "Local Artist",
    title: baseName || file.name,
    album,
    suffix,
  };
}

function uint8ToDataUrl(data: Uint8Array, mime: string): string {
  // Keep data URL conversion safe for large images by chunking String.fromCharCode
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < data.length; i += chunkSize) {
    binary += String.fromCharCode(...data.subarray(i, i + chunkSize));
  }
  const safeMime = mime && mime.startsWith("image/") ? mime : "image/jpeg";
  return `data:${safeMime};base64,${btoa(binary)}`;
}

async function compressCoverArtToDataUrl(data: Uint8Array, mime: string): Promise<string> {
  const safeMime = mime && mime.startsWith("image/") ? mime : "image/jpeg";
  // Fast path for already-small covers or non-DOM test environments
  if (
    data.length <= 48 * 1024 ||
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return uint8ToDataUrl(data, safeMime);
  }
  try {
    const blob = new Blob([data as BlobPart], { type: safeMime });
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("img decode failed"));
        el.src = objUrl;
      });
      const maxDim = 320;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(1, Math.round((img.naturalWidth || maxDim) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || maxDim) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return uint8ToDataUrl(data, safeMime);
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL("image/jpeg", 0.82);
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    return uint8ToDataUrl(data, safeMime);
  }
}

async function parseEmbeddedAudioMetadata(file: File): Promise<{
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  genre?: string;
  trackNumber?: number;
  discNumber?: number;
  durationSecs?: number;
  bpm?: number;
  bitrate?: number;
  sampleRate?: number;
  bitDepth?: number;
  replayGainTrackDb?: number;
  replayGainAlbumDb?: number;
  replayGainTrackPeak?: number;
  coverArtUrl?: string;
}> {
  try {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    const inferredMime = file.type || EXT_TO_MIME[ext] || "";
    const blobForParser: Blob =
      !file.type && inferredMime && typeof file.slice === "function"
        ? file.slice(0, file.size, inferredMime)
        : file;

    let parsed;
    try {
      parsed = await parseBlob(blobForParser, { duration: true, skipCovers: false });
    } catch {
      // Retry without full-file duration scan so huge .opus/.mp3 files never lose their tags & cover art
      parsed = await parseBlob(blobForParser, { duration: false, skipCovers: false });
    }
    const common = parsed.common;
    const format = parsed.format;
    const pic = common.picture?.[0];
    let coverArtUrl: string | undefined;
    if (pic && pic.data && pic.data.length > 0 && pic.data.length <= 4 * 1024 * 1024) {
      coverArtUrl = await compressCoverArtToDataUrl(pic.data, pic.format || "image/jpeg");
    }

    const durationSecs =
      typeof format.duration === "number" && Number.isFinite(format.duration) && format.duration > 0
        ? Math.round(format.duration)
        : undefined;
    const bitrate =
      typeof format.bitrate === "number" && Number.isFinite(format.bitrate) && format.bitrate > 0
        ? Math.round(format.bitrate / 1000)
        : undefined;

    return {
      title: common.title?.trim() || undefined,
      artist: common.artist?.trim() || common.albumArtist?.trim() || undefined,
      album: common.album?.trim() || undefined,
      year: typeof common.year === "number" && common.year > 1000 ? common.year : undefined,
      genre: common.genres?.[0]?.trim() || undefined,
      trackNumber: typeof common.trackNumber === "number" && common.trackNumber > 0 ? common.trackNumber : undefined,
      discNumber: typeof common.discNumber === "number" && common.discNumber > 0 ? common.discNumber : undefined,
      durationSecs,
      bpm: typeof common.bpm === "number" && Number.isFinite(common.bpm) && common.bpm > 0 ? Math.round(common.bpm) : undefined,
      bitrate,
      sampleRate: typeof format.sampleRate === "number" && format.sampleRate > 0 ? Math.round(format.sampleRate) : undefined,
      bitDepth: typeof format.bitsPerSample === "number" && format.bitsPerSample > 0 ? format.bitsPerSample : undefined,
      replayGainTrackDb:
        typeof common.replayGainTrackGain?.dB === "number" && Number.isFinite(common.replayGainTrackGain.dB)
          ? common.replayGainTrackGain.dB
          : undefined,
      replayGainAlbumDb:
        typeof common.replayGainAlbumGain?.dB === "number" && Number.isFinite(common.replayGainAlbumGain.dB)
          ? common.replayGainAlbumGain.dB
          : undefined,
      replayGainTrackPeak:
        typeof common.replayGainTrackPeak?.ratio === "number" && Number.isFinite(common.replayGainTrackPeak.ratio)
          ? common.replayGainTrackPeak.ratio
          : undefined,
      coverArtUrl,
    };
  } catch {
    return {};
  }
}

function getRelativeDir(file: File): string {
  const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || "";
  const idx = relPath.lastIndexOf("/");
  return idx > 0 ? relPath.slice(0, idx) : "";
}

function scoreFolderCoverName(name: string): number {
  const lower = name.toLowerCase();
  if (/^(cover|folder|front|album|artwork|thumb)\b/.test(lower)) return 0;
  if (/cover|front|folder|album|art/.test(lower)) return 1;
  return 2;
}

export async function importLocalAudioFiles(
  fileList: FileList | File[],
  options?: { shouldAbort?: () => boolean; signal?: AbortSignal }
): Promise<Track[]> {
  const allFiles = Array.from(fileList);

  // Index folder-level cover images (cover.jpg, folder.png, front.webp, etc.) from webkitdirectory imports
  const dirCoverFileMap = new Map<string, { file: File; priority: number }>();
  for (const f of allFiles) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!FOLDER_COVER_EXTENSIONS.has(ext) && !f.type.startsWith("image/")) continue;
    const dir = getRelativeDir(f);
    if (!dir) continue;
    const priority = scoreFolderCoverName(f.name);
    const existing = dirCoverFileMap.get(dir);
    if (!existing || priority < existing.priority) {
      dirCoverFileMap.set(dir, { file: f, priority });
    }
  }
  const dirCoverDataUrlCache = new Map<string, string | null>();
  const resolveDirCover = async (dir: string): Promise<string | undefined> => {
    if (!dir) return undefined;
    if (dirCoverDataUrlCache.has(dir)) {
      return dirCoverDataUrlCache.get(dir) ?? undefined;
    }
    const candidate = dirCoverFileMap.get(dir);
    if (!candidate) {
      dirCoverDataUrlCache.set(dir, null);
      return undefined;
    }
    try {
      const buf = new Uint8Array(await candidate.file.arrayBuffer());
      if (buf.length > 0 && buf.length <= 6 * 1024 * 1024) {
        const dataUrl = await compressCoverArtToDataUrl(buf, candidate.file.type || "image/jpeg");
        dirCoverDataUrlCache.set(dir, dataUrl);
        return dataUrl;
      }
    } catch {
      // ignore unreadable folder image
    }
    dirCoverDataUrlCache.set(dir, null);
    return undefined;
  };

  const files = allFiles.filter((f) => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return f.type.startsWith("audio/") || AUDIO_EXTENSIONS.has(ext);
  });

  const imported: Track[] = [];
  for (const file of files) {
    if (options?.shouldAbort?.() || options?.signal?.aborted) break;
    const fallback = parseFilenameMetadata(file);
    const embedded = await parseEmbeddedAudioMetadata(file);
    if (options?.shouldAbort?.() || options?.signal?.aborted) break;

    const durationSecs =
      embedded.durationSecs ??
      (await probeAudioDuration(file, {
        shouldAbort: options?.shouldAbort,
        signal: options?.signal,
      }));
    if (options?.shouldAbort?.() || options?.signal?.aborted) break;

    const title = embedded.title ?? fallback.title;
    const artist = embedded.artist ?? fallback.artist;
    const album = embedded.album ?? fallback.album;
    const folderCover = embedded.coverArtUrl ? undefined : await resolveDirCover(getRelativeDir(file));
    const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const draft: Track = {
      id,
      title,
      artist,
      album,
      year: embedded.year,
      genre: embedded.genre,
      trackNumber: embedded.trackNumber,
      discNumber: embedded.discNumber,
      durationSecs,
      bpm: embedded.bpm,
      bitrateKbps: embedded.bitrate,
      sampleRateHz: embedded.sampleRate,
      bitDepth: embedded.bitDepth,
      replayGainTrackDb: embedded.replayGainTrackDb,
      replayGainAlbumDb: embedded.replayGainAlbumDb,
      replayGainTrackPeak: embedded.replayGainTrackPeak,
      suffix: fallback.suffix,
      plays: 0,
      source: "local_private",
      palette: ["#6366f1", "#312e81", "#0f1018"],
      coverArtUrl: embedded.coverArtUrl ?? folderCover ?? makeLocalCover(title),
    };

    try {
      const saved = await saveLocalPrivateTrack(draft, file, {
        shouldAbort: options?.shouldAbort,
      });
      imported.push(saved);
    } catch (err) {
      if (isAbortError(err)) {
        break;
      }
      throw err;
    }
  }
  return imported;
}

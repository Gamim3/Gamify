import { createElement } from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  TrackInspectorModal,
  deriveSpectralPurityBadge,
  type ForensicsResponse,
  type TrackForensicsReport,
} from "../components/TrackInspectorModal";
import { PicardTaggerView } from "../views/PicardTaggerView";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "trk-1",
    title: "Neon Skyline",
    artist: "Synth Lab",
    album: "Night Drive",
    albumId: "alb-1",
    durationSecs: 215,
    suffix: "flac",
    sampleRateHz: 44100,
    bitDepth: 16,
    bitrateKbps: 920,
    path: "Synth Lab/Night Drive/01 Neon Skyline.flac",
    palette: ["#1e1b4b", "#4c1d95", "#0f172a"],
    source: "navidrome",
    ...overrides,
  };
}

describe("deriveSpectralPurityBadge", () => {
  it("maps forensics purity states to accurate badges", () => {
    const flac = makeTrack();
    const trueLossless: TrackForensicsReport = {
      trackId: flac.id,
      path: flac.path!,
      codecExt: "flac",
      purity: "true_lossless",
      highFreqRolloffHz: 20500,
      maxVolumeDb: -0.8,
      meanVolumeDb: -13.2,
      clippingAlert: false,
      dynamicRangeAlert: false,
      dynamicRangeDb: 12.4,
      warnings: [],
      probeBackend: "ffmpeg_volumedetect",
    };
    expect(deriveSpectralPurityBadge(flac, trueLossless)).toEqual({
      label: "True Lossless",
      tone: "emerald",
      detail: "Shelf 20.5 kHz",
    });

    const fakeFlac: TrackForensicsReport = {
      ...trueLossless,
      purity: "suspect_upsample",
      highFreqRolloffHz: 15000,
      warnings: ["High-frequency roll-off at 15000 Hz (< 16 kHz shelf)"],
    };
    expect(deriveSpectralPurityBadge(flac, fakeFlac)).toEqual({
      label: "Suspect Upsample",
      tone: "rose",
      detail: "Cutoff 15.0 kHz (<16 kHz)",
    });

    const lossy: TrackForensicsReport = {
      ...trueLossless,
      codecExt: "mp3",
      purity: "lossy_transcode",
      highFreqRolloffHz: null,
    };
    expect(deriveSpectralPurityBadge(makeTrack({ suffix: "mp3", bitrateKbps: 320 }), lossy)).toEqual({
      label: "Lossy · MP3",
      tone: "sky",
      detail: "320 kbps",
    });

    const unknown: TrackForensicsReport = {
      ...trueLossless,
      purity: "unknown",
      highFreqRolloffHz: null,
    };
    expect(deriveSpectralPurityBadge(flac, unknown)).toEqual({
      label: "Unverified",
      tone: "zinc",
      detail: "Spectral probe unavailable",
    });
  });

  it("falls back to container format metrics when forensics is absent", () => {
    const flac = makeTrack({ bitDepth: 24, sampleRateHz: 96000 });
    expect(deriveSpectralPurityBadge(flac)).toEqual({
      label: "Lossless",
      tone: "emerald",
      detail: "24-bit / 96.0 kHz",
    });

    const mp3 = makeTrack({ suffix: "mp3", bitrateKbps: 320, bitDepth: undefined, sampleRateHz: undefined });
    expect(deriveSpectralPurityBadge(mp3)).toEqual({
      label: "Lossy · MP3",
      tone: "sky",
      detail: "320 kbps",
    });
  });
});

describe("TrackInspectorModal spectral purity badge", () => {
  it("renders Suspect Upsample and Clipping Alert badges when forensics data is provided", () => {
    const track = makeTrack();
    const report: TrackForensicsReport = {
      trackId: track.id,
      path: track.path!,
      codecExt: "flac",
      purity: "suspect_upsample",
      highFreqRolloffHz: 14800,
      maxVolumeDb: 0.0,
      meanVolumeDb: -5.2,
      clippingAlert: true,
      dynamicRangeAlert: false,
      dynamicRangeDb: 5.2,
      warnings: ["High-frequency roll-off at 14800 Hz (< 16 kHz shelf)"],
      probeBackend: "ffmpeg_volumedetect",
    };

    render(createElement(TrackInspectorModal, { track, open: true, onClose: () => {}, forensics: report }));
    expect(screen.getByTestId("spectral-purity-badge").textContent).toBe("Suspect Upsample");
    expect(screen.getByTestId("clipping-alert-badge").textContent).toBe("Clipping Alert");
    expect(screen.getByText(/Cutoff: 14.8 kHz/)).toBeTruthy();
    expect(screen.getByText(/Peak: 0.0 dBFS/)).toBeTruthy();
  });
});

describe("PicardTaggerView Library Health tab", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    useEmifyStore.setState({
      albums: [],
      tracks: [
        makeTrack({ id: "t-srv", source: "navidrome", path: "Artist/Album/01.flac" }),
        makeTrack({ id: "t-local", source: "local_private", path: "/home/user/private.flac" }),
      ],
      companionConnected: false,
      serverConfig: {
        ...useEmifyStore.getState().serverConfig,
        companionUrl: "http://127.0.0.1:4534",
      },
    });
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("shows graceful offline state when Companion is disconnected", () => {
    render(createElement(PicardTaggerView));
    fireEvent.click(screen.getByRole("button", { name: /Library Health/i }));
    expect(screen.getByText(/Companion offline — local summary shown/i)).toBeTruthy();
    expect(screen.getByText("True Lossless")).toBeTruthy();
    expect(screen.getByText(/Suspect Upsample \/ Fake-FLAC/i)).toBeTruthy();
    expect(screen.getByText("Clipping Alerts")).toBeTruthy();
    expect(screen.getByText(/Incomplete \/ Duplicates/i)).toBeTruthy();
    const runBtn = screen.getByRole("button", { name: /Run Forensics/i }) as HTMLButtonElement;
    expect(runBtn.disabled).toBe(true);
  });

  it("runs Companion forensics excluding local_private tracks and renders summary pills", async () => {
    const mockResp: ForensicsResponse = {
      ffmpegAvailable: true,
      summary: {
        total: 1,
        trueLossless: 0,
        suspectUpsample: 1,
        lossyTranscode: 0,
        unknown: 0,
        clippingAlerts: 1,
        incompleteAlbums: 0,
        duplicates: 0,
      },
      reports: [
        {
          trackId: "t-srv",
          path: "Artist/Album/01.flac",
          codecExt: "flac",
          purity: "suspect_upsample",
          highFreqRolloffHz: 15000,
          maxVolumeDb: 0.0,
          meanVolumeDb: -6.0,
          clippingAlert: true,
          dynamicRangeAlert: false,
          dynamicRangeDb: 6.0,
          warnings: ["High-frequency roll-off at 15000 Hz (< 16 kHz shelf)"],
          probeBackend: "ffmpeg_volumedetect",
        },
      ],
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockResp,
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    useEmifyStore.setState({ companionConnected: true });

    render(createElement(PicardTaggerView));
    fireEvent.click(screen.getByRole("button", { name: /Library Health/i }));
    fireEvent.click(screen.getByRole("button", { name: /Run Forensics/i }));

    await waitFor(() => {
      expect(screen.getByText("Artist/Album/01.flac")).toBeTruthy();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4534/api/v1/library/forensics");
    const body = JSON.parse(String(init.body)) as { tracks: Array<{ id: string; path: string }> };
    expect(body.tracks).toHaveLength(1);
    expect(body.tracks[0].id).toBe("t-srv");
    expect(screen.getByText(/FFmpeg spectral probe active/)).toBeTruthy();
    expect(screen.getByText("Clipping")).toBeTruthy();
  });
});

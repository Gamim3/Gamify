import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import {
  computeSha256Hex,
  fetchTrackFromLanPeer,
  isAllowedLanEndpoint,
} from "../lib/lanP2pSync";
import { PublicShareView } from "../components/PublicShareView";

describe("LAN P2P offline cache sync", () => {
  it("validates RFC1918/loopback/LAN endpoints and rejects metadata/public URLs", () => {
    expect(isAllowedLanEndpoint("http://192.168.1.42:4534")).toBe(true);
    expect(isAllowedLanEndpoint("https://10.0.0.5:4534")).toBe(true);
    expect(isAllowedLanEndpoint("http://127.0.0.1:4534")).toBe(true);
    expect(isAllowedLanEndpoint("http://living-room.local:4534")).toBe(true);

    expect(isAllowedLanEndpoint("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAllowedLanEndpoint("https://example.com")).toBe(false);
    expect(isAllowedLanEndpoint("http://user:pass@192.168.1.42:4534")).toBe(false);
    expect(isAllowedLanEndpoint("ftp://192.168.1.42:21")).toBe(false);
  });

  it("fetches verified bytes from the first matching LAN peer", async () => {
    const payload = new TextEncoder().encode("flac-verified-bytes-1234");
    const expectedSha = await computeSha256Hex(payload);
    const mockFetch = vi.fn(async () => new Response(payload, { status: 200 }));

    const result = await fetchTrackFromLanPeer(
      [{ deviceId: "peer-a", lanEndpoint: "http://192.168.1.10:4534" }],
      "trk-42",
      expectedSha,
      mockFetch as unknown as typeof fetch
    );

    expect(result).not.toBeNull();
    expect(result?.source).toBe("lan_p2p");
    expect(result?.peerDeviceId).toBe("peer-a");
    expect(Array.from(result!.bytes)).toEqual(Array.from(payload));
    expect(mockFetch).toHaveBeenCalledWith(
      "http://192.168.1.10:4534/api/v1/p2p/cache/trk-42",
      { method: "GET" }
    );
  });

  it("rejects tampered peer payloads and falls back to the next valid peer or null", async () => {
    const goodPayload = new TextEncoder().encode("authentic-audio-stream");
    const tamperedPayload = new TextEncoder().encode("tampered-audio-stream!");
    const expectedSha = await computeSha256Hex(goodPayload);

    const fallbackFetch = vi.fn(async (url: string) => {
      if (url.includes("192.168.1.10")) {
        return new Response(tamperedPayload, { status: 200 });
      }
      return new Response(goodPayload, { status: 200 });
    });

    const recovered = await fetchTrackFromLanPeer(
      [
        { deviceId: "peer-tampered", lanEndpoint: "http://192.168.1.10:4534" },
        { deviceId: "peer-good", lanEndpoint: "http://192.168.1.11:4534" },
      ],
      "trk-99",
      expectedSha,
      fallbackFetch as unknown as typeof fetch
    );

    expect(recovered?.source).toBe("lan_p2p");
    expect(recovered?.peerDeviceId).toBe("peer-good");
    expect(Array.from(recovered!.bytes)).toEqual(Array.from(goodPayload));

    // When every peer is tampered or unreachable, returns null so caller falls back to Navidrome.
    const allBadFetch = vi.fn(async () => new Response(tamperedPayload, { status: 200 }));
    const none = await fetchTrackFromLanPeer(
      [
        { deviceId: "peer-bad-1", lanEndpoint: "http://192.168.1.10:4534" },
        { deviceId: "peer-unsafe", lanEndpoint: "http://169.254.169.254" },
      ],
      "trk-99",
      expectedSha,
      allBadFetch as unknown as typeof fetch
    );

    expect(none).toBeNull();
    expect(allBadFetch).toHaveBeenCalledTimes(1);
  });
});

describe("PublicShareView Live-Mixed Gamify Mixtape rendering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders mixtape header badge, settings pills, and 4-point energy curve SVG", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "mix-123",
          kind: "playlist",
          title: "Sunset Warehouse Set",
          subtitle: "Curated rooftop flow",
          allowDownload: false,
          startTimeSec: 0,
          createdAt: "2026-12-19T12:00:00Z",
          expiresAt: "2026-12-26T12:00:00Z",
          tracks: [
            {
              id: "t-1",
              title: "Warmup Groove",
              artist: "DJ Nova",
              album: "Live Set",
              durationSec: 200,
              streamUrl: "/api/v1/shares/mix-123/media/t-1?kind=stream",
            },
            {
              id: "t-2",
              title: "Peak Laser",
              artist: "DJ Pulse",
              album: "Live Set",
              durationSec: 240,
              streamUrl: "/api/v1/shares/mix-123/media/t-2?kind=stream",
            },
          ],
          mixtape: {
            trackIds: ["t-1", "t-2"],
            transitionMode: "auto_mix",
            crossfadeSecs: 6,
            eqPreset: "Electronic",
            energyCurve: [25, 68, 92, 50],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    render(createElement(PublicShareView, { shareId: "mix-123" }));

    await waitFor(() => {
      expect(screen.getByTestId("mixtape-header-badge")).toBeInTheDocument();
    });

    const badge = screen.getByTestId("mixtape-header-badge");
    expect(badge).toHaveTextContent("Live-Mixed Gamify Mixtape");
    expect(badge).toHaveTextContent("AutoMix");
    expect(badge).toHaveTextContent("6s crossfade");
    expect(badge).toHaveTextContent("EQ: Electronic");

    const svg = screen.getByRole("img", { name: /Mixtape energy curve 25, 68, 92, 50/i });
    expect(svg).toBeInTheDocument();
    expect(svg.querySelectorAll("circle")).toHaveLength(4);
  });

  it("remains backward compatible with legacy shares without mixtape metadata", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "legacy-1",
          kind: "track",
          title: "Single Classic",
          subtitle: "Artist One",
          allowDownload: false,
          startTimeSec: 0,
          createdAt: "2026-12-19T12:00:00Z",
          tracks: [
            {
              id: "t-legacy",
              title: "Single Classic",
              artist: "Artist One",
              album: "Album One",
              durationSec: 185,
              streamUrl: "/api/v1/shares/legacy-1/media/t-legacy?kind=stream",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    render(createElement(PublicShareView, { shareId: "legacy-1" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Single Classic" })).toBeInTheDocument();
    });
    expect(screen.queryByTestId("mixtape-header-badge")).not.toBeInTheDocument();
    expect(screen.getByText("Shared Song")).toBeInTheDocument();
  });
});

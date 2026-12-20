import "fake-indexeddb/auto";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  computeServerId,
  sealServerProfiles,
  unsealServerProfiles,
} from "../lib/credentialVault";
import {
  clearOfflineCache,
  listOfflineTracks,
  saveOfflineTrack,
  setOfflineCacheServerId,
} from "../lib/offlineCache";
import {
  evaluateSmartPlaylist,
  exportToNavidromeNsp,
  type SmartPlaylistDefinition,
} from "../lib/smartPlaylist";
import { DEMO_TRACKS } from "../lib/demoData";
import { useEmifyStore } from "../store/useEmifyStore";

describe("v2.4.0 Roadmap Features Suite", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setOfflineCacheServerId(null);
  });

  afterEach(async () => {
    setOfflineCacheServerId(null);
    await clearOfflineCache();
  });

  it("1. Multi-Server Switching: computes deterministic serverIds and isolates offline caches per server", async () => {
    const srvA = computeServerId("https://music-a.example.com/", "Alice");
    const srvB = computeServerId("https://music-b.example.com", "alice");
    expect(srvA).toBe(computeServerId("https://music-a.example.com", "alice"));
    expect(srvA).not.toBe(srvB);

    // Seal & unseal multi-server profiles via AES-256-GCM
    const sealed = await sealServerProfiles([
      {
        serverId: srvA,
        label: "alice@music-a.example.com",
        navidromeUrl: "https://music-a.example.com",
        username: "alice",
        password: "secret-a",
        lastUsedAt: Date.now(),
      },
    ]);
    expect(sealed).toBeTruthy();
    expect(sealed).not.toContain("secret-a");
    const unsealed = await unsealServerProfiles(sealed);
    expect(unsealed).toHaveLength(1);
    expect(unsealed[0].password).toBe("secret-a");

    // Isolate offline downloads between Server A and Server B
    const track = DEMO_TRACKS[0];
    setOfflineCacheServerId(srvA);
    await saveOfflineTrack(track, new Blob(["audio-a"], { type: "audio/mpeg" }));
    expect((await listOfflineTracks()).tracks.map((t) => t.id)).toContain(track.id);

    setOfflineCacheServerId(srvB);
    expect((await listOfflineTracks()).tracks).toHaveLength(0);

    // Switching back to Server A still has Server A's track
    setOfflineCacheServerId(srvA);
    expect((await listOfflineTracks()).tracks.map((t) => t.id)).toContain(track.id);
    await clearOfflineCache(srvA);
  });

  it("2. Smart Playlists & Rule Builder: evaluates ALL/ANY rules and exports valid Navidrome .nsp JSON", () => {
    const tracks = DEMO_TRACKS.map((t, idx) => ({
      ...t,
      bpm: idx === 0 ? 132 : 95,
      suffix: idx === 0 ? "flac" : "mp3",
      rating: idx === 0 ? 5 : 2,
      starred: idx === 0,
    }));

    const def: SmartPlaylistDefinition = {
      id: "sp-workout",
      name: "Lossless High BPM",
      match: "all",
      rules: [
        { id: "r1", field: "bpm", operator: "gte", value: "120" },
        { id: "r2", field: "codec", operator: "contains", value: "flac" },
      ],
      sortBy: "bpm",
      sortDir: "desc",
      limit: 25,
      updatedAt: Date.now(),
    };

    const matched = evaluateSmartPlaylist(def, tracks);
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe(tracks[0].id);

    const nsp = JSON.parse(exportToNavidromeNsp(def)) as Record<string, unknown>;
    expect(nsp.name).toBe("Lossless High BPM");
    expect(Array.isArray(nsp.all)).toBe(true);
    expect(nsp.limit).toBe(25);
  });

  it("3. Jam Reactions: handles incoming jam_reaction messages and tracks recent emoji bursts", () => {
    useEmifyStore.getState().handleRealtimeMessage({
      type: "jam_reaction",
      roomCode: "EMIFY-12345678",
      participantId: "p-1",
      displayName: "DJ Bob",
      emoji: "🔥",
      tsMs: Date.now(),
    });
    const reactions = useEmifyStore.getState().jamReactions;
    expect(reactions.length).toBeGreaterThanOrEqual(1);
    expect(reactions[reactions.length - 1].emoji).toBe("🔥");
    expect(reactions[reactions.length - 1].displayName).toBe("DJ Bob");
  });
});

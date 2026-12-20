import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JellyfinProvider } from "../lib/providers/jellyfinProvider";
import { PlexProvider } from "../lib/providers/plexProvider";
import { SubsonicProvider } from "../lib/providers/subsonicProvider";
import { ProviderError } from "../lib/providers/types";
import { getActiveMusicProvider, setActiveMusicProvider } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("v2.6.0 Multi-Backend Music Providers (Subsonic / Jellyfin / Plex)", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setActiveMusicProvider(null);
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setActiveMusicProvider(null);
  });

  describe("SubsonicProvider", () => {
    it("pings, normalizes tracks/albums/artists, and builds stream URLs", async () => {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/rest/ping.view")) {
          return jsonResponse({
            "subsonic-response": {
              status: "ok",
              version: "1.16.1",
              type: "navidrome",
              serverVersion: "0.53.0",
              openSubsonic: true,
            },
          });
        }
        if (url.includes("/rest/search3.view")) {
          return jsonResponse({
            "subsonic-response": {
              status: "ok",
              searchResult3: {
                song: [
                  {
                    id: "sub-trk-1",
                    title: "Midnight City",
                    artist: "M83",
                    artistId: "sub-art-1",
                    album: "Hurry Up, We're Dreaming",
                    albumId: "sub-alb-1",
                    duration: 243,
                    track: 2,
                    year: 2011,
                    genre: "Synthpop",
                    bitRate: 320,
                    suffix: "flac",
                    coverArt: "cov-1",
                  },
                ],
              },
            },
          });
        }
        if (url.includes("/rest/getAlbumList2.view")) {
          return jsonResponse({
            "subsonic-response": {
              status: "ok",
              albumList2: {
                album: [
                  {
                    id: "sub-alb-1",
                    name: "Hurry Up, We're Dreaming",
                    artist: "M83",
                    artistId: "sub-art-1",
                    year: 2011,
                    songCount: 22,
                    coverArt: "cov-1",
                  },
                ],
              },
            },
          });
        }
        if (url.includes("/rest/getArtists.view")) {
          return jsonResponse({
            "subsonic-response": {
              status: "ok",
              artists: {
                index: [
                  {
                    name: "M",
                    artist: [{ id: "sub-art-1", name: "M83", albumCount: 4 }],
                  },
                ],
              },
            },
          });
        }
        return jsonResponse({ "subsonic-response": { status: "ok" } });
      });

      const provider = new SubsonicProvider({
        navidromeUrl: "https://nav.example.com",
        username: "alice",
        password: "secret",
      });

      const ping = await provider.ping();
      expect(ping.ok).toBe(true);
      expect(ping.serverVersion).toBe("0.53.0");
      expect(ping.openSubsonic).toBe(true);

      const tracks = await provider.getTracks(50, 0);
      expect(tracks).toHaveLength(1);
      expect(tracks[0]).toMatchObject({
        id: "sub-trk-1",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationSecs: 243,
      });

      const albums = await provider.getAlbums(20, 0);
      expect(albums).toHaveLength(1);
      expect(albums[0]).toMatchObject({
        id: "sub-alb-1",
        name: "Hurry Up, We're Dreaming",
        artist: "M83",
        songCount: 22,
      });

      const artists = await provider.getArtists();
      expect(artists).toHaveLength(1);
      expect(artists[0]).toMatchObject({ id: "sub-art-1", name: "M83", albumCount: 4 });

      const streamUrl = provider.getStreamUrl("sub-trk-1");
      expect(streamUrl).toContain("https://nav.example.com/rest/stream.view");
      expect(streamUrl).toContain("id=sub-trk-1");
    });
  });

  describe("JellyfinProvider", () => {
    it("authenticates via username/password, normalizes ticks/catalog, and builds stream URLs", async () => {
      let authBody: Record<string, unknown> | null = null;
      fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/System/Info/Public")) {
          return jsonResponse({ ServerName: "Home Jellyfin", Version: "10.10.3" });
        }
        if (url.endsWith("/Users/AuthenticateByName")) {
          authBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return jsonResponse({
            AccessToken: "jf-token-xyz",
            User: { Id: "jf-user-42", Name: "alice" },
          });
        }
        if (url.includes("/Users/jf-user-42/Items") && url.includes("IncludeItemTypes=Audio")) {
          return jsonResponse({
            Items: [
              {
                Id: "jf-trk-1",
                Name: "Resonance",
                Artists: ["HOME"],
                ArtistItems: [{ Id: "jf-art-1", Name: "HOME" }],
                Album: "Odyssey",
                AlbumId: "jf-alb-1",
                RunTimeTicks: 2_120_000_000, // 212 seconds
                IndexNumber: 7,
                ProductionYear: 2014,
                Genres: ["Synthwave"],
                ImageTags: { Primary: "img-tag-1" },
                UserData: { IsFavorite: true, PlayCount: 12 },
              },
            ],
          });
        }
        if (url.includes("/Users/jf-user-42/Items") && url.includes("IncludeItemTypes=MusicAlbum")) {
          return jsonResponse({
            Items: [
              {
                Id: "jf-alb-1",
                Name: "Odyssey",
                AlbumArtist: "HOME",
                ProductionYear: 2014,
                ChildCount: 12,
                ImageTags: { Primary: "alb-tag-1" },
              },
            ],
          });
        }
        if (url.includes("/Artists")) {
          return jsonResponse({
            Items: [{ Id: "jf-art-1", Name: "HOME", AlbumCount: 3 }],
          });
        }
        return jsonResponse({ Items: [] });
      });

      const provider = new JellyfinProvider({
        baseUrl: "https://jf.example.com",
        username: "alice",
        password: "pw",
      });

      const ping = await provider.ping();
      expect(ping.ok).toBe(true);
      expect(ping.serverName).toBe("Home Jellyfin");
      expect(ping.serverVersion).toBe("10.10.3");
      expect(authBody).toEqual({ Username: "alice", Pw: "pw" });

      const tracks = await provider.getTracks(100, 0);
      expect(tracks).toHaveLength(1);
      expect(tracks[0]).toMatchObject({
        id: "jf-trk-1",
        title: "Resonance",
        artist: "HOME",
        album: "Odyssey",
        durationSecs: 212,
        starred: true,
        plays: 12,
      });

      const albums = await provider.getAlbums(50, 0);
      expect(albums).toHaveLength(1);
      expect(albums[0]).toMatchObject({
        id: "jf-alb-1",
        name: "Odyssey",
        artist: "HOME",
        songCount: 12,
      });

      const artists = await provider.getArtists();
      expect(artists).toHaveLength(1);
      expect(artists[0]).toMatchObject({ id: "jf-art-1", name: "HOME", albumCount: 3 });

      const streamUrl = provider.getStreamUrl("jf-trk-1");
      expect(streamUrl).toContain("https://jf.example.com/Audio/jf-trk-1/universal");
      expect(streamUrl).toContain("api_key=jf-token-xyz");
    });

    it("supports direct API key auth via X-Emby-Token and /Users/Me", async () => {
      let seenTokenHeader: string | null = null;
      fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["X-Emby-Token"]) {
          seenTokenHeader = headers["X-Emby-Token"];
        }
        if (url.endsWith("/System/Info/Public")) {
          return jsonResponse({ ServerName: "API Jellyfin", Version: "10.9.11" });
        }
        if (url.endsWith("/Users/Me")) {
          return jsonResponse({ Id: "jf-api-user", Name: "apikey-user" });
        }
        return jsonResponse({ Items: [] });
      });

      const provider = new JellyfinProvider({
        baseUrl: "https://jf.example.com",
        apiKey: "super-secret-jf-key",
      });

      const ping = await provider.ping();
      expect(ping.ok).toBe(true);
      expect(seenTokenHeader).toBe("super-secret-jf-key");
      expect(provider.getUserId()).toBe("jf-api-user");
    });
  });

  describe("PlexProvider", () => {
    it("discovers music section, pings, normalizes tracks/albums/artists, and builds stream URLs", async () => {
      const seenTokens: string[] = [];
      fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["X-Plex-Token"]) seenTokens.push(headers["X-Plex-Token"]);

        if (url.endsWith("/identity")) {
          return jsonResponse({
            MediaContainer: {
              machineIdentifier: "plex-machine-1",
              version: "1.41.2",
              friendlyName: "Living Room Plex",
            },
          });
        }
        if (url.endsWith("/library/sections")) {
          return jsonResponse({
            MediaContainer: {
              Directory: [
                { key: "1", type: "movie", title: "Movies" },
                { key: "7", type: "artist", title: "Music" },
              ],
            },
          });
        }
        if (url.includes("/library/sections/7/all") && url.includes("type=10")) {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: "501",
                  title: "Nightcall",
                  grandparentTitle: "Kavinsky",
                  grandparentRatingKey: "100",
                  parentTitle: "OutRun",
                  parentRatingKey: "200",
                  duration: 258_000,
                  index: 2,
                  year: 2013,
                  userRating: 10,
                  thumb: "/library/metadata/200/thumb/123",
                  Media: [
                    {
                      bitrate: 320,
                      audioChannels: 2,
                      container: "flac",
                      Part: [{ key: "/library/parts/9001/file.flac", size: 28_000_000 }],
                    },
                  ],
                },
              ],
            },
          });
        }
        if (url.includes("/library/sections/7/all") && url.includes("type=9")) {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: "200",
                  title: "OutRun",
                  parentTitle: "Kavinsky",
                  parentRatingKey: "100",
                  year: 2013,
                  leafCount: 13,
                  thumb: "/library/metadata/200/thumb/123",
                },
              ],
            },
          });
        }
        if (url.includes("/library/sections/7/all") && url.includes("type=8")) {
          return jsonResponse({
            MediaContainer: {
              Metadata: [{ ratingKey: "100", title: "Kavinsky", childCount: 2 }],
            },
          });
        }
        return jsonResponse({ MediaContainer: { Metadata: [] } });
      });

      const provider = new PlexProvider({
        baseUrl: "http://192.168.1.50:32400",
        token: "plex-token-abc",
      });

      const ping = await provider.ping();
      expect(ping.ok).toBe(true);
      expect(ping.serverVersion).toBe("1.41.2");
      expect(ping.serverName).toBe("Living Room Plex");
      expect(seenTokens).toContain("plex-token-abc");

      const tracks = await provider.getTracks(100, 0);
      expect(tracks).toHaveLength(1);
      expect(tracks[0]).toMatchObject({
        id: "501",
        title: "Nightcall",
        artist: "Kavinsky",
        album: "OutRun",
        durationSecs: 258,
        starred: true,
        rating: 5,
      });
      expect(tracks[0].streamUrl).toContain(
        "http://192.168.1.50:32400/library/parts/9001/file.flac"
      );
      expect(tracks[0].streamUrl).toContain("X-Plex-Token=plex-token-abc");

      const albums = await provider.getAlbums(50, 0);
      expect(albums).toHaveLength(1);
      expect(albums[0]).toMatchObject({
        id: "200",
        name: "OutRun",
        artist: "Kavinsky",
        songCount: 13,
      });

      const artists = await provider.getArtists();
      expect(artists).toHaveLength(1);
      expect(artists[0]).toMatchObject({ id: "100", name: "Kavinsky", albumCount: 2 });
    });

    it("throws ProviderError('auth') on 401 unauthorized responses", async () => {
      fetchSpy.mockResolvedValue(new Response("Unauthorized", { status: 401 }));
      const provider = new PlexProvider({
        baseUrl: "http://192.168.1.50:32400",
        token: "bad-token",
      });
      await expect(provider.ping()).rejects.toMatchObject({
        name: "ProviderError",
        kind: "auth",
      } satisfies Partial<ProviderError>);
    });
  });

  describe("Store Auth Flow (authSlice + catalogSlice)", () => {
    it("authenticates directly against Plex without Gamify Connect and sets active MusicProvider", async () => {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/identity")) {
          return jsonResponse({
            MediaContainer: { version: "1.41.0", friendlyName: "Studio Plex" },
          });
        }
        if (url.endsWith("/library/sections")) {
          return jsonResponse({
            MediaContainer: { Directory: [{ key: "3", type: "artist", title: "Music" }] },
          });
        }
        if (url.includes("/library/sections/3/all") && url.includes("type=10")) {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: "99",
                  title: "Sunset",
                  grandparentTitle: "The Midnight",
                  parentTitle: "Endless Summer",
                  duration: 276_000,
                },
              ],
            },
          });
        }
        if (url.includes("/library/sections/3/all") && url.includes("type=9")) {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: "88",
                  title: "Endless Summer",
                  parentTitle: "The Midnight",
                  leafCount: 12,
                },
              ],
            },
          });
        }
        if (url.includes("/library/sections/3/all") && url.includes("type=8")) {
          return jsonResponse({
            MediaContainer: { Metadata: [{ ratingKey: "77", title: "The Midnight", childCount: 5 }] },
          });
        }
        return jsonResponse({ MediaContainer: { Metadata: [] } });
      });

      const ok = await useEmifyStore.getState().login(
        {
          providerType: "plex",
          navidromeUrl: "http://192.168.1.99:32400",
          username: "",
          password: "",
          apiKey: "my-plex-token",
          companionUrl: "",
        },
        false
      );

      expect(ok).toBe(true);
      const state = useEmifyStore.getState();
      expect(state.sessionStatus).toBe("authenticated");
      expect(state.companionConnected).toBe(false);
      expect(state.serverConfig.providerType).toBe("plex");
      expect(state.tracks.some((t) => t.id === "99" && t.title === "Sunset")).toBe(true);
      expect(state.albums.some((a) => a.id === "88" && a.name === "Endless Summer")).toBe(true);
      expect(state.artists.some((ar) => ar.id === "77" && ar.name === "The Midnight")).toBe(true);
      expect(getActiveMusicProvider()?.type).toBe("plex");
    });

    it("authenticates directly against Jellyfin with API key without Gamify Connect", async () => {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/System/Info/Public")) {
          return jsonResponse({ ServerName: "Jellyfin Direct", Version: "10.10.0" });
        }
        if (url.endsWith("/Users/Me")) {
          return jsonResponse({ Id: "u-1", Name: "tester" });
        }
        if (url.includes("/Users/u-1/Items") && url.includes("IncludeItemTypes=Audio")) {
          return jsonResponse({
            Items: [
              {
                Id: "jf-1",
                Name: "Days of Thunder",
                Artists: ["The Midnight"],
                Album: "Days of Thunder",
                RunTimeTicks: 2_400_000_000,
              },
            ],
          });
        }
        if (url.includes("/Users/u-1/Items") && url.includes("IncludeItemTypes=MusicAlbum")) {
          return jsonResponse({
            Items: [{ Id: "jf-a-1", Name: "Days of Thunder", AlbumArtist: "The Midnight", ChildCount: 6 }],
          });
        }
        if (url.includes("/Artists")) {
          return jsonResponse({
            Items: [{ Id: "jf-ar-1", Name: "The Midnight", AlbumCount: 2 }],
          });
        }
        return jsonResponse({ Items: [] });
      });

      const ok = await useEmifyStore.getState().login(
        {
          providerType: "jellyfin",
          navidromeUrl: "https://jellyfin.local",
          username: "",
          password: "",
          apiKey: "jf-api-key-123",
          companionUrl: "",
        },
        false
      );

      expect(ok).toBe(true);
      const state = useEmifyStore.getState();
      expect(state.sessionStatus).toBe("authenticated");
      expect(state.companionConnected).toBe(false);
      expect(state.serverConfig.providerType).toBe("jellyfin");
      expect(state.tracks.some((t) => t.id === "jf-1" && t.durationSecs === 240)).toBe(true);
      expect(getActiveMusicProvider()?.type).toBe("jellyfin");
    });
  });
});

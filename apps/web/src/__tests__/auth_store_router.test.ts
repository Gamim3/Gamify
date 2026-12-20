import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { DEMO_ALBUMS, DEMO_TRACKS } from "../lib/demoData";
import { parseRoute, safeDecodeURIComponent, serializeRoute } from "../lib/router";
import { SubsonicClient, SubsonicError } from "../lib/subsonic";
import { setActiveSubsonicClient } from "../store/clientContext";
import {
  PREFS_STORAGE_KEY,
  REMEMBERED_STORAGE_KEY,
  SESSION_STORAGE_KEY,
} from "../store/slices/authSlice";
import { PREFERENCES_STORAGE_KEY } from "../store/slices/preferencesSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { NavTab, RealtimeMessage, RouteParams } from "../types/music";

type MockFetchMode = "ok" | "invalid_credentials" | "http_502" | "network_error";

interface MockFetchOptions {
  mode?: MockFetchMode;
  withCompanion?: boolean;
}

function resetAppState(url = "/") {
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  if (typeof window !== "undefined") {
    window.history.replaceState(null, "", url);
  }
  useEmifyStore.getState().logout();
  setActiveSubsonicClient(null);
  useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  if (typeof window !== "undefined") {
    window.history.replaceState(null, "", url);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockSubsonicFetch(options: MockFetchOptions = {}) {
  const mode = options.mode ?? "ok";
  const withCompanion = options.withCompanion ?? false;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);

    if (mode === "network_error") {
      throw new TypeError("Failed to fetch");
    }

    if (url.includes("/rest/ping.view")) {
      if (mode === "invalid_credentials") {
        return jsonResponse({
          "subsonic-response": {
            status: "failed",
            version: "1.16.1",
            error: { code: 40, message: "Wrong username or password" },
          },
        });
      }
      if (mode === "http_502") {
        return new Response("Bad Gateway", { status: 502 });
      }
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          version: "1.16.1",
          serverVersion: "0.54.0",
          openSubsonic: true,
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
                id: "nd-alb-1",
                name: "Midnight Signal",
                artist: "Kaelen Voss",
                year: 2025,
                songCount: 8,
              },
            ],
          },
        },
      });
    }

    if (url.includes("/rest/getRandomSongs.view")) {
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          randomSongs: {
            song: [
              {
                id: "nd-song-1",
                title: "Velvet Telemetry",
                artist: "Kaelen Voss",
                album: "Midnight Signal",
                albumId: "nd-alb-1",
                duration: 214,
                bitRate: 960,
                suffix: "flac",
              },
            ],
          },
        },
      });
    }

    if (url.includes("/rest/getPlaylists.view")) {
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          playlists: {
            playlist: [{ id: "nd-pl-1", name: "Night Drive", songCount: 1, duration: 214 }],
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
                artist: [{ id: "nd-art-1", name: "Kaelen Voss", albumCount: 1 }],
              },
            ],
          },
        },
      });
    }

    if (url.includes("/rest/getAlbum.view")) {
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          album: {
            song: [
              {
                id: "nd-song-1",
                title: "Velvet Telemetry",
                artist: "Kaelen Voss",
                album: "Midnight Signal",
                albumId: "nd-alb-1",
                duration: 214,
              },
            ],
          },
        },
      });
    }

    if (url.endsWith("/health")) {
      return withCompanion ? jsonResponse({ ok: true }) : new Response("Not Found", { status: 404 });
    }

    if (url.includes("/api/v1/ingest/jobs") || url.includes("/api/v1/subscriptions")) {
      return jsonResponse([]);
    }

    return jsonResponse({
      "subsonic-response": { status: "ok" },
    });
  });

  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  triggerMessage(msg: RealtimeMessage) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(msg) }));
  }
}

beforeEach(() => {
  MockWebSocket.instances = [];
  resetAppState("/");
});

describe("1. Login Gate, Auth Security & Sign Out", () => {
  it("renders LoginPage on unauthenticated boot without rendering main app shell", () => {
    render(createElement(App));

    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
    expect(screen.getByLabelText("Navidrome Server URL")).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByLabelText(/Remember session/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue in Demo Mode/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Jam room code")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Join Jam/i })).toBeInTheDocument();

    // Workspace controls must stay hidden behind login gate
    expect(screen.queryByPlaceholderText("Search (/)")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign out/i })).not.toBeInTheDocument();
  });

  it("keeps Companion URL collapsed initially and reveals it on toggle", async () => {
    const user = userEvent.setup();
    render(createElement(App));

    expect(screen.queryByPlaceholderText("http://localhost:4534")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: /Gamify Link URL/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByPlaceholderText("http://localhost:4534")).toBeInTheDocument();
  });

  it("shows sanitized inline error on invalid credentials, stays gated, and never logs password", async () => {
    const user = userEvent.setup();
    const fetchMock = mockSubsonicFetch({ mode: "invalid_credentials" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const secretPass = "SuperSecret!Pass#99";
    render(createElement(App));

    await user.type(screen.getByLabelText("Navidrome Server URL"), "https://music.example.com");
    await user.type(screen.getByLabelText("Username"), "gami");
    await user.type(screen.getByLabelText("Password"), secretPass);
    await user.click(screen.getByRole("button", { name: /^Sign In$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Wrong username or password/i);
    });

    const pingCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/rest/ping.view"));
    expect(pingCall).toBeDefined();
    const pingUrl = new URL(String(pingCall![0]));
    expect(pingUrl.searchParams.get("u")).toBe("gami");
    expect(pingUrl.searchParams.get("t")).toBeTruthy();
    expect(pingUrl.searchParams.get("s")).toBeTruthy();
    expect(pingUrl.searchParams.get("v")).toBe("1.16.1");
    expect(pingUrl.searchParams.get("c")).toBe("Gamify");
    expect(pingUrl.searchParams.get("f")).toBe("json");

    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
    expect(screen.getByLabelText("Navidrome Server URL")).toBeInTheDocument();
    expect(screen.getByRole("alert").textContent).not.toContain(secretPass);

    for (const spy of [logSpy, warnSpy, errSpy]) {
      const serialized = JSON.stringify(spy.mock.calls);
      expect(serialized).not.toContain(secretPass);
    }
  });

  it("shows inline network error when server is unreachable and stays gated", async () => {
    const user = userEvent.setup();
    mockSubsonicFetch({ mode: "network_error" });
    render(createElement(App));

    await user.type(screen.getByLabelText("Navidrome Server URL"), "https://offline.example.com");
    await user.type(screen.getByLabelText("Username"), "gami");
    await user.type(screen.getByLabelText("Password"), "secret123");
    await user.click(screen.getByRole("button", { name: /^Sign In$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Unable to reach Navidrome server/i);
    });
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
  });

  it("classifies HTTP errors and request timeouts cleanly in SubsonicClient", async () => {
    mockSubsonicFetch({ mode: "http_502" });
    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "gami",
      password: "pw",
    });

    await expect(client.ping()).rejects.toMatchObject({
      name: "SubsonicError",
      kind: "http",
      status: 502,
    } satisfies Partial<SubsonicError>);

    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      })
    );

    const fastTimeoutClient = new SubsonicClient(
      { navidromeUrl: "https://slow.example.com", username: "gami", password: "pw" },
      15
    );
    await expect(fastTimeoutClient.ping()).rejects.toMatchObject({
      name: "SubsonicError",
      kind: "timeout",
    } satisfies Partial<SubsonicError>);
  });

  it("logs in via ping.view with Remember Session = true and rehydrates from localStorage", async () => {
    const user = userEvent.setup();
    mockSubsonicFetch({ mode: "ok" });
    render(createElement(App));

    await user.type(screen.getByLabelText("Navidrome Server URL"), "https://music.example.com/");
    await user.type(screen.getByLabelText("Username"), "gami");
    await user.type(screen.getByLabelText("Password"), "valid-pass");
    await user.click(screen.getByLabelText(/Remember session/i));
    await user.click(screen.getByRole("button", { name: /^Sign In$/i }));

    await waitFor(() => {
      expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
    });

    expect(screen.queryByLabelText("Navidrome Server URL")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search (/)")).toBeInTheDocument();

    const prefsRaw = localStorage.getItem(PREFS_STORAGE_KEY);
    expect(prefsRaw).toBeTruthy();
    expect(prefsRaw).not.toContain("valid-pass");
    expect(localStorage.getItem(REMEMBERED_STORAGE_KEY)).toBeTruthy();

    // Simulate reload: reset Zustand memory (keep localStorage), clear sessionStorage, rehydrate
    sessionStorage.clear();
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
    await useEmifyStore.getState().hydrateSession();
    expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
    expect(useEmifyStore.getState().tracks[0]?.title).toBe("Velvet Telemetry");
  });

  it("logs in with Remember Session = false scoped to sessionStorage only", async () => {
    const user = userEvent.setup();
    mockSubsonicFetch({ mode: "ok" });
    render(createElement(App));

    await user.type(screen.getByLabelText("Navidrome Server URL"), "https://music.example.com");
    await user.type(screen.getByLabelText("Username"), "gami");
    await user.type(screen.getByLabelText("Password"), "tab-only-secret");
    await user.click(screen.getByRole("button", { name: /^Sign In$/i }));

    await waitFor(() => {
      expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
    });

    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeTruthy();
    expect(localStorage.getItem(REMEMBERED_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(PREFS_STORAGE_KEY)).not.toContain("tab-only-secret");

    // Closing tab wipes sessionStorage -> next boot stays unauthenticated
    sessionStorage.clear();
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
    await useEmifyStore.getState().hydrateSession();
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
  });

  it("enters guest Jam directly from the visible Join a Jam section on LoginPage", async () => {
    const user = userEvent.setup();
    render(createElement(App));

    await user.type(screen.getByLabelText("Jam room code"), "GAMIFY-7788");
    await user.click(screen.getByRole("button", { name: /Join Jam/i }));

    expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
    expect(useEmifyStore.getState().guestJamCode).toBe("GAMIFY-7788");
  });

  it("clears session, pauses playback, and returns to LoginPage on Sign Out", async () => {
    const user = userEvent.setup();
    mockSubsonicFetch({ mode: "ok" });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause");

    await useEmifyStore.getState().login(
      {
        navidromeUrl: "https://music.example.com",
        username: "gami",
        password: "secret",
        companionUrl: "",
        demoMode: false,
      },
      true
    );

    // Simulate active playback with streamUrl so pause() triggers on HTMLMediaElement
    const firstTrack = useEmifyStore.getState().tracks[0];
    if (firstTrack) {
      useEmifyStore.getState().playTrack({
        ...firstTrack,
        streamUrl: "https://music.example.com/rest/stream.view?id=1",
      });
    }

    render(createElement(App));

    const signOutButtons = screen.getAllByRole("button", { name: /Sign out/i });
    await user.click(signOutButtons[0]);

    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
    expect(pauseSpy).toHaveBeenCalled();
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(REMEMBERED_STORAGE_KEY)).toBeNull();
    expect(screen.getByLabelText("Navidrome Server URL")).toBeInTheDocument();

    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
    await useEmifyStore.getState().hydrateSession();
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
  });

  it("bypasses LoginPage into guest_jam on /jam/:code and allows signing in to Gamify", async () => {
    const user = userEvent.setup();
    resetAppState("/jam/ABCD-1234?token=guest-tok");
    render(createElement(App));

    await waitFor(() => {
      expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
    });

    expect(useEmifyStore.getState().guestJamCode).toBe("ABCD-1234");
    expect(useEmifyStore.getState().guestJamToken).toBe("guest-tok");
    expect(screen.queryByLabelText("Navidrome Server URL")).not.toBeInTheDocument();
    expect(screen.getByText(/ABCD-1234/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Sign in to Gamify/i }));
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
    expect(screen.getByLabelText("Navidrome Server URL")).toBeInTheDocument();
  });

  it("renders authenticated workspace cleanly on an empty 0-track Navidrome catalog (AmbientMesh regression)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/ping.view")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            version: "1.16.1",
            serverVersion: "0.54.0",
            openSubsonic: true,
          },
        });
      }
      if (url.includes("/rest/getAlbumList2.view")) {
        return jsonResponse({ "subsonic-response": { status: "ok", albumList2: { album: [] } } });
      }
      if (url.includes("/rest/getRandomSongs.view")) {
        return jsonResponse({ "subsonic-response": { status: "ok", randomSongs: { song: [] } } });
      }
      if (url.includes("/rest/getPlaylists.view")) {
        return jsonResponse({ "subsonic-response": { status: "ok", playlists: { playlist: [] } } });
      }
      if (url.includes("/rest/getArtists.view")) {
        return jsonResponse({ "subsonic-response": { status: "ok", artists: { index: [] } } });
      }
      return jsonResponse({ "subsonic-response": { status: "ok" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ok = await useEmifyStore.getState().login(
      {
        navidromeUrl: "https://empty.example.com",
        username: "gami",
        password: "secret",
        companionUrl: "",
        demoMode: false,
      },
      false
    );

    expect(ok).toBe(true);
    expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
    expect(useEmifyStore.getState().currentTrack).toBeNull();
    expect(useEmifyStore.getState().tracks).toEqual([]);

    expect(() => render(createElement(App))).not.toThrow();
    expect(screen.getByPlaceholderText("Search (/)")).toBeInTheDocument();
  });

  it("deduplicates concurrent hydrateSession() calls and skips when already authenticated", async () => {
    localStorage.setItem(
      REMEMBERED_STORAGE_KEY,
      JSON.stringify({
        navidromeUrl: "https://music.example.com",
        username: "gami",
        password: "secret",
        companionUrl: "",
      })
    );

    const fetchMock = mockSubsonicFetch({ mode: "ok" });

    await Promise.all([
      useEmifyStore.getState().hydrateSession(),
      useEmifyStore.getState().hydrateSession(),
      useEmifyStore.getState().hydrateSession(),
    ]);

    const pingCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("/rest/ping.view"));
    expect(pingCalls).toHaveLength(1);
    expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");

    // Subsequent hydrateSession() while already authenticated must be a no-op
    await useEmifyStore.getState().hydrateSession();
    const pingCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u).includes("/rest/ping.view"));
    expect(pingCallsAfter).toHaveLength(1);
  });

  it("keeps isPlaying false if logout() runs while HTMLMediaElement.play() is pending", async () => {
    let resolvePlay!: () => void;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve;
        })
    );

    try {
      useEmifyStore.getState().enterDemoMode();
      const firstTrack = useEmifyStore.getState().tracks[0];
      expect(firstTrack).toBeDefined();

      useEmifyStore.getState().playTrack({
        ...firstTrack!,
        streamUrl: "https://music.example.com/rest/stream.view?id=1",
      });

      useEmifyStore.getState().logout();
      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().isPlaying).toBe(false);
      expect(useEmifyStore.getState().currentTrack).toBeNull();

      resolvePlay();
      await Promise.resolve();
      await Promise.resolve();

      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().isPlaying).toBe(false);
      expect(useEmifyStore.getState().currentTrack).toBeNull();
    } finally {
      playSpy.mockRestore();
    }
  });

  it("aborts hanging Companion /health fetch after timeout without blocking login()", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        if (url.includes("/rest/ping.view")) {
          return Promise.resolve(
            jsonResponse({
              "subsonic-response": {
                status: "ok",
                version: "1.16.1",
                serverVersion: "0.54.0",
              },
            })
          );
        }
        if (url.includes("/rest/getAlbumList2.view")) {
          return Promise.resolve(
            jsonResponse({ "subsonic-response": { status: "ok", albumList2: { album: [] } } })
          );
        }
        if (url.includes("/rest/getRandomSongs.view")) {
          return Promise.resolve(
            jsonResponse({ "subsonic-response": { status: "ok", randomSongs: { song: [] } } })
          );
        }
        if (url.includes("/rest/getPlaylists.view")) {
          return Promise.resolve(
            jsonResponse({ "subsonic-response": { status: "ok", playlists: { playlist: [] } } })
          );
        }
        if (url.includes("/rest/getArtists.view")) {
          return Promise.resolve(
            jsonResponse({ "subsonic-response": { status: "ok", artists: { index: [] } } })
          );
        }
        return Promise.resolve(jsonResponse({ "subsonic-response": { status: "ok" } }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const loginPromise = useEmifyStore.getState().login(
        {
          navidromeUrl: "https://music.example.com",
          username: "gami",
          password: "secret",
          companionUrl: "http://hanging-companion.local:4534",
          demoMode: false,
        },
        false
      );

      await vi.waitFor(() => {
        expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/health"))).toBe(true);
      });

      const healthCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/health"));
      expect(healthCall?.[1]?.signal).toBeDefined();

      await vi.advanceTimersByTimeAsync(5000);
      const ok = await loginPromise;

      expect(ok).toBe(true);
      expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
      expect(useEmifyStore.getState().companionConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates global keyboard shortcuts while on LoginPage or GuestJamGate", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause");
    const storeState = useEmifyStore.getState();
    const toggleSpy = vi.spyOn(storeState, "togglePlay");
    const nextSpy = vi.spyOn(storeState, "nextTrack");
    const prevSpy = vi.spyOn(storeState, "prevTrack");
    const volSpy = vi.spyOn(storeState, "setVolume");
    useEmifyStore.setState({
      togglePlay: toggleSpy,
      nextTrack: nextSpy,
      prevTrack: prevSpy,
      setVolume: volSpy,
    });

    try {
      const dispatchShortcuts = () => {
        fireEvent.keyDown(window, { key: "/", code: "Slash" });
        fireEvent.keyDown(window, { key: " ", code: "Space" });
        fireEvent.keyDown(window, { key: "m", code: "KeyM" });
        fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
        fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
      };

      // LoginPage (unauthenticated)
      const { unmount } = render(createElement(App));
      const initialVol = useEmifyStore.getState().volume;
      playSpy.mockClear();
      pauseSpy.mockClear();
      dispatchShortcuts();
      expect(useEmifyStore.getState().isPlaying).toBe(false);
      expect(useEmifyStore.getState().volume).toBe(initialVol);
      expect(playSpy).not.toHaveBeenCalled();
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(toggleSpy).not.toHaveBeenCalled();
      expect(nextSpy).not.toHaveBeenCalled();
      expect(prevSpy).not.toHaveBeenCalled();
      expect(volSpy).not.toHaveBeenCalled();
      unmount();

      // GuestJamGate (guest_jam)
      useEmifyStore.getState().enterGuestJam("TEST-1", "tok-1");
      render(createElement(App));
      playSpy.mockClear();
      pauseSpy.mockClear();
      dispatchShortcuts();
      expect(useEmifyStore.getState().isPlaying).toBe(false);
      expect(useEmifyStore.getState().volume).toBe(initialVol);
      expect(playSpy).not.toHaveBeenCalled();
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(toggleSpy).not.toHaveBeenCalled();
      expect(nextSpy).not.toHaveBeenCalled();
      expect(prevSpy).not.toHaveBeenCalled();
      expect(volSpy).not.toHaveBeenCalled();
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      toggleSpy.mockRestore();
      nextSpy.mockRestore();
      prevSpy.mockRestore();
      volSpy.mockRestore();
    }
  });

  it("toggles password visibility on LoginPage", async () => {
    const user = userEvent.setup();
    render(createElement(App));

    const pwInput = screen.getByLabelText("Password") as HTMLInputElement;
    expect(pwInput.type).toBe("password");

    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(pwInput.type).toBe("text");

    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(pwInput.type).toBe("password");
  });
});

describe("2. Bidirectional URL Router (lib/router.ts)", () => {
  it("parses all supported routes, encoded params, query Jam links, malformed URI, and unknown paths", () => {
    expect(parseRoute("/")).toEqual({ tab: "home", params: {}, isJamInvite: false });
    expect(parseRoute("/library")).toEqual({ tab: "tracks", params: {}, isJamInvite: false });
    expect(parseRoute("/tracks")).toEqual({ tab: "tracks", params: {}, isJamInvite: false });
    expect(parseRoute("/albums")).toEqual({ tab: "albums", params: {}, isJamInvite: false });
    expect(parseRoute("/favorites")).toEqual({ tab: "favorites", params: {}, isJamInvite: false });
    expect(parseRoute("/artists")).toEqual({ tab: "artists", params: {}, isJamInvite: false });
    expect(parseRoute("/radio")).toEqual({ tab: "radio", params: {}, isJamInvite: false });
    expect(parseRoute("/ingest")).toEqual({ tab: "ingest", params: {}, isJamInvite: false });
    expect(parseRoute("/connect")).toEqual({ tab: "connect", params: {}, isJamInvite: false });
    expect(parseRoute("/album/alb-1")).toEqual({
      tab: "album_detail",
      params: { id: "alb-1" },
      isJamInvite: false,
    });
    expect(parseRoute("/artist/Kaelen%20Voss")).toEqual({
      tab: "artist_detail",
      params: { id: "Kaelen Voss" },
      isJamInvite: false,
    });
    expect(parseRoute("/playlist/pl-1")).toEqual({
      tab: "playlist_detail",
      params: { id: "pl-1" },
      isJamInvite: false,
    });
    expect(parseRoute("/jam/EMIFY-99", "?token=t1")).toEqual({
      tab: "connect",
      params: { code: "EMIFY-99", token: "t1" },
      isJamInvite: true,
    });
    expect(parseRoute("/", "?jam=EMIFY-88&token=t2")).toEqual({
      tab: "connect",
      params: { code: "EMIFY-88", token: "t2" },
      isJamInvite: true,
    });
    // Single-argument query & embedded query + hash stripping
    expect(parseRoute("/?jam=CODE-1&token=t1")).toEqual({
      tab: "connect",
      params: { code: "CODE-1", token: "t1" },
      isJamInvite: true,
    });
    expect(parseRoute("?jam=CODE-1")).toEqual({
      tab: "connect",
      params: { code: "CODE-1" },
      isJamInvite: true,
    });
    expect(parseRoute("/?jam=CODE-1", "?token=t1")).toEqual({
      tab: "connect",
      params: { code: "CODE-1", token: "t1" },
      isJamInvite: true,
    });
    expect(parseRoute("/jam/CODE-1?token=old", "?token=new")).toEqual({
      tab: "connect",
      params: { code: "CODE-1", token: "new" },
      isJamInvite: true,
    });
    expect(parseRoute("/jam/CODE-1?token=t1#section")).toEqual({
      tab: "connect",
      params: { code: "CODE-1", token: "t1" },
      isJamInvite: true,
    });
    expect(parseRoute("/library#top?jam=FAKE")).toEqual({
      tab: "tracks",
      params: {},
      isJamInvite: false,
    });
    expect(parseRoute("/album/alb-1?autoplay=1")).toEqual({
      tab: "album_detail",
      params: { id: "alb-1" },
      isJamInvite: false,
    });
    expect(parseRoute("/?jam=CODE%2520X&token=tok%2520Y")).toEqual({
      tab: "connect",
      params: { code: "CODE%20X", token: "tok%20Y" },
      isJamInvite: true,
    });
    expect(parseRoute("/unknown/xyz")).toEqual({
      tab: "home",
      params: {},
      isJamInvite: false,
    });

    // Malformed % sequence must not throw URIError
    expect(() => safeDecodeURIComponent("%E0%A4%A")).not.toThrow();
    expect(parseRoute("/artist/%E0%A4%A").tab).toBe("artist_detail");
  });

  it("serializes and round-trips routes deterministically via single-arg parseRoute(serializeRoute(...))", () => {
    const artistUrl = serializeRoute("artist_detail", { id: "Aether & The Drift" });
    expect(artistUrl).toBe("/artist/Aether%20%26%20The%20Drift");
    expect(parseRoute(artistUrl)).toEqual({
      tab: "artist_detail",
      params: { id: "Aether & The Drift" },
      isJamInvite: false,
    });

    const jamUrl = serializeRoute("connect", { code: "EMIFY-99", token: "t1" });
    expect(jamUrl).toBe("/jam/EMIFY-99?token=t1");
    expect(parseRoute(jamUrl)).toEqual({
      tab: "connect",
      params: { code: "EMIFY-99", token: "t1" },
      isJamInvite: true,
    });

    const complexJamUrl = serializeRoute("connect", {
      code: "CODE-1",
      token: "tok/1?a=b&c",
    });
    expect(complexJamUrl).toBe("/jam/CODE-1?token=tok%2F1%3Fa%3Db%26c");
    expect(parseRoute(complexJamUrl)).toEqual({
      tab: "connect",
      params: { code: "CODE-1", token: "tok/1?a=b&c" },
      isJamInvite: true,
    });

    const jamGuestUrl = serializeRoute("jam_guest", {
      code: "A/B?C#D&E",
      token: "t#1?x=2",
    });
    expect(parseRoute(jamGuestUrl)).toEqual({
      tab: "connect",
      params: { code: "A/B?C#D&E", token: "t#1?x=2" },
      isJamInvite: true,
    });

    const roundTripCases: Array<[NavTab, RouteParams]> = [
      ["home", {}],
      ["tracks", {}],
      ["albums", {}],
      ["favorites", {}],
      ["artists", {}],
      ["radio", {}],
      ["ingest", {}],
      ["connect", {}],
      ["album_detail", { id: "alb/1?v=2" }],
      ["artist_detail", { id: "Aether & The Drift" }],
      ["playlist_detail", { id: "pl-42" }],
      ["connect", { code: "CODE-1" }],
      ["connect", { code: "CODE-1", token: "tok/1?a=b&c" }],
    ];
    for (const [tab, params] of roundTripCases) {
      expect(parseRoute(serializeRoute(tab, params))).toEqual({
        tab,
        params,
        isJamInvite: Boolean(params.code),
      });
    }

    // Missing detail IDs degrade safely
    expect(serializeRoute("album_detail", {})).toBe("/albums");
    expect(serializeRoute("artist_detail", {})).toBe("/artists");
    expect(serializeRoute("playlist_detail", {})).toBe("/library");
  });

  it("hydrates unauthenticated /?jam=CODE-1&token=t1 into guest_jam and canonicalizes URL", async () => {
    resetAppState("/?jam=CODE-1&token=t1");
    await useEmifyStore.getState().hydrateSession();
    expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
    expect(useEmifyStore.getState().guestJamCode).toBe("CODE-1");
    expect(useEmifyStore.getState().guestJamToken).toBe("t1");
    expect(window.location.pathname).toBe("/jam/CODE-1");
    expect(window.location.search).toBe("?token=t1");
  });

  it("synchronizes store navigation with pushState, goBack, goForward, and popstate", async () => {
    const cleanup = useEmifyStore.getState().initRouter();
    useEmifyStore.getState().enterDemoMode();

    useEmifyStore.getState().setActiveTab("albums");
    expect(window.location.pathname).toBe("/albums");

    await useEmifyStore.getState().openAlbum(DEMO_ALBUMS[0]);
    expect(window.location.pathname).toBe(`/album/${encodeURIComponent(DEMO_ALBUMS[0].id)}`);

    useEmifyStore.getState().goBack();
    expect(useEmifyStore.getState().activeTab).toBe("albums");
    expect(window.location.pathname).toBe("/albums");

    useEmifyStore.getState().goForward();
    expect(useEmifyStore.getState().activeTab).toBe("album_detail");
    expect(window.location.pathname).toBe(`/album/${encodeURIComponent(DEMO_ALBUMS[0].id)}`);

    window.history.replaceState(null, "", "/radio");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(useEmifyStore.getState().activeTab).toBe("radio");

    // popstate while in guest_jam updates guestJamCode/guestJamToken
    useEmifyStore.getState().enterGuestJam("ROOM-A", "tok-a");
    window.history.replaceState(null, "", "/jam/ROOM-B?token=tok-b");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
    expect(useEmifyStore.getState().guestJamCode).toBe("ROOM-B");
    expect(useEmifyStore.getState().guestJamToken).toBe("tok-b");

    cleanup();
  });
});

describe("3. playbackSlice", () => {
  it("handles playTrack, nextTrack, prevTrack, repeat modes, and volume clamping", () => {
    const s = useEmifyStore.getState();
    s.enterDemoMode();

    s.setVolume(-0.5);
    expect(useEmifyStore.getState().volume).toBe(0);
    s.setVolume(1.5);
    expect(useEmifyStore.getState().volume).toBe(1);

    const subset = DEMO_TRACKS.slice(0, 2);
    useEmifyStore.getState().playTrack(subset[0], subset);
    expect(useEmifyStore.getState().currentTrack?.id).toBe(subset[0].id);

    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().currentTrack?.id).toBe(subset[1].id);

    // Repeat off at end with Infinite Queue disabled pauses playback
    useEmifyStore.setState({ infiniteQueue: false });
    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().queueIndex).toBe(1);
    expect(useEmifyStore.getState().isPlaying).toBe(false);

    // Repeat off at end with Infinite Queue enabled auto-appends tracks and keeps playing
    useEmifyStore.setState({ infiniteQueue: true });
    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().queue.length).toBeGreaterThan(2);
    expect(useEmifyStore.getState().queueIndex).toBe(2);

    // Reset back to 2-track subset to test repeatMode="all" wrap
    useEmifyStore.getState().playTrack(subset[1], subset, 1);

    // Repeat all wraps to index 0
    useEmifyStore.getState().cycleRepeatMode();
    expect(useEmifyStore.getState().repeatMode).toBe("all");
    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().queueIndex).toBe(0);

    // prevTrack seeks to 0 when currentTime > 3, else wraps backwards
    useEmifyStore.setState({ currentTime: 12 });
    useEmifyStore.getState().prevTrack();
    expect(useEmifyStore.getState().currentTime).toBe(0);
    expect(useEmifyStore.getState().queueIndex).toBe(0);

    useEmifyStore.setState({ currentTime: 1 });
    useEmifyStore.getState().prevTrack();
    expect(useEmifyStore.getState().queueIndex).toBe(1);
  });

  it("manages queue order, snapshots, and clearCompletedQueue", () => {
    useEmifyStore.getState().enterDemoMode();
    const t0 = DEMO_TRACKS[0];
    const t1 = DEMO_TRACKS[1];
    const t2 = DEMO_TRACKS[2];
    const t3 = DEMO_TRACKS[3];

    useEmifyStore.getState().playTrack(t0, [t0, t1, t2]);
    useEmifyStore.getState().playNext(t3);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual([t0.id, t3.id, t1.id, t2.id]);

    // Move track 2 (t1) to index 0 -> queueIndex for t0 shifts from 0 to 1
    useEmifyStore.getState().reorderQueue(2, 0);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual([t1.id, t0.id, t3.id, t2.id]);
    expect(useEmifyStore.getState().queueIndex).toBe(1);

    const snap = useEmifyStore.getState().saveQueueSnapshot("Night Mix");
    expect(useEmifyStore.getState().savedQueues[0].id).toBe(snap.id);

    useEmifyStore.getState().clearCompletedQueue();
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual([t0.id, t3.id, t2.id]);
    expect(useEmifyStore.getState().queueIndex).toBe(0);

    useEmifyStore.getState().restoreQueueSnapshot(snap.id);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual([t1.id, t0.id, t3.id, t2.id]);
    expect(useEmifyStore.getState().queueIndex).toBe(1);

    useEmifyStore.getState().removeFromQueue(0);
    expect(useEmifyStore.getState().queueIndex).toBe(0);

    useEmifyStore.getState().clearQueue();
    expect(useEmifyStore.getState().queue).toHaveLength(1);
  });

  it("updates Karaoke controls and persists EQ preset changes", () => {
    useEmifyStore.getState().setKaraokeEnabled(true);
    expect(useEmifyStore.getState().karaokeEnabled).toBe(true);

    useEmifyStore.getState().setVocalAttenuation(1.4);
    expect(useEmifyStore.getState().vocalAttenuation).toBe(1);
    expect(useEmifyStore.getState().vocalPreset).toBe("instrumental");

    useEmifyStore.getState().setVocalAttenuation(-0.2);
    expect(useEmifyStore.getState().vocalAttenuation).toBe(0);
    expect(useEmifyStore.getState().vocalPreset).toBe("original");

    useEmifyStore.getState().setVocalPreset("lead_reduced");
    expect(useEmifyStore.getState().vocalAttenuation).toBeCloseTo(0.7);
    expect(useEmifyStore.getState().karaokeEnabled).toBe(true);

    useEmifyStore.getState().setLyricsOffsetSec(0.5);
    expect(useEmifyStore.getState().lyricsOffsetSec).toBe(0.5);

    useEmifyStore.getState().selectEqPreset("Bass Boost");
    expect(useEmifyStore.getState().eqSettings.preset).toBe("Bass Boost");
    expect(useEmifyStore.getState().eqSettings.enabled).toBe(true);
    expect(localStorage.getItem("emify_eq_settings_v1")).toContain("Bass Boost");
  });

  it("ignores NaN, Infinity, and non-integer inputs in playback and rating numeric setters", () => {
    const s = useEmifyStore.getState();
    s.enterDemoMode();

    const initialQueueIds = useEmifyStore.getState().queue.map((t) => t.id);
    s.setVolume(0.5);
    s.setVolume(Number.NaN);
    s.setVolume(Number.POSITIVE_INFINITY);
    expect(useEmifyStore.getState().volume).toBe(0.5);

    s.seek(15);
    s.seek(Number.NaN);
    s.seek(Number.NEGATIVE_INFINITY);
    expect(useEmifyStore.getState().currentTime).toBe(15);

    s.setVocalAttenuation(0.4);
    s.setVocalAttenuation(Number.NaN);
    expect(useEmifyStore.getState().vocalAttenuation).toBe(0.4);

    s.setLyricsOffsetSec(1.25);
    s.setLyricsOffsetSec(Number.NaN);
    expect(useEmifyStore.getState().lyricsOffsetSec).toBe(1.25);

    s.reorderQueue(Number.NaN, 0);
    s.reorderQueue(0, 1.5);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(initialQueueIds);

    s.setSleepTimer(Number.NaN);
    s.setSleepTimer(-5);
    expect(useEmifyStore.getState().sleepTimerEndsAt).toBeNull();

    const targetId = DEMO_TRACKS[0].id;
    s.setTrackRating(targetId, 3);
    s.setTrackRating(targetId, Number.NaN);
    expect(useEmifyStore.getState().tracks.find((t) => t.id === targetId)?.rating).toBe(3);
  });
});

describe("4. catalogSlice", () => {
  it("updates filters, sorting, searchQuery, and dedupes consecutive tab pushes", () => {
    const s = useEmifyStore.getState();
    s.enterDemoMode();

    s.setSearchQuery("velvet");
    s.setMoodFilter("Energize");
    s.setSelectedGenre("Synthwave");
    s.setSourceFilter("navidrome");
    s.setLibrarySort({ field: "bpm", direction: "desc" });

    expect(useEmifyStore.getState().searchQuery).toBe("velvet");
    expect(useEmifyStore.getState().libraryFilters).toMatchObject({
      mood: "Energize",
      genre: "Synthwave",
      source: "navidrome",
    });
    expect(useEmifyStore.getState().librarySort).toEqual({ field: "bpm", direction: "desc" });

    s.setActiveTab("albums");
    const lenAfterFirst = useEmifyStore.getState().history.length;
    s.setActiveTab("albums");
    expect(useEmifyStore.getState().history.length).toBe(lenAfterFirst);

    s.resetLibraryFilters();
    expect(useEmifyStore.getState().moodFilter).toBe("All");
    expect(useEmifyStore.getState().selectedGenre).toBeNull();
  });

  it("synchronizes toggleStar, setTrackRating, and playlist mutations across catalog and queue", async () => {
    const s = useEmifyStore.getState();
    s.enterDemoMode();

    const targetId = DEMO_TRACKS[0].id;
    const initialStarred = Boolean(useEmifyStore.getState().tracks.find((t) => t.id === targetId)?.starred);
    useEmifyStore.getState().toggleStar(targetId);

    expect(useEmifyStore.getState().tracks.find((t) => t.id === targetId)?.starred).toBe(!initialStarred);
    expect(useEmifyStore.getState().currentTrack?.starred).toBe(!initialStarred);
    expect(useEmifyStore.getState().queue.find((t) => t.id === targetId)?.starred).toBe(!initialStarred);

    useEmifyStore.getState().setTrackRating(targetId, 4);
    expect(useEmifyStore.getState().tracks.find((t) => t.id === targetId)?.rating).toBe(4);
    // Clicking same rating resets to 0
    useEmifyStore.getState().setTrackRating(targetId, 4);
    expect(useEmifyStore.getState().tracks.find((t) => t.id === targetId)?.rating).toBe(0);

    const created = await useEmifyStore.getState().createServerPlaylist("Late Night Mix", [targetId]);
    expect(created).not.toBeNull();
    expect(created!.trackIds).toEqual([targetId]);

    await useEmifyStore.getState().addTracksToPlaylist(created!.id, [DEMO_TRACKS[1].id]);
    const updated = useEmifyStore.getState().playlists.find((p) => p.id === created!.id);
    expect(updated?.songCount).toBe(2);

    useEmifyStore.getState().removeTrackFromPlaylist(created!.id, targetId);
    const afterRemove = useEmifyStore.getState().playlists.find((p) => p.id === created!.id);
    expect(afterRemove?.songCount).toBe(1);
    expect(afterRemove?.trackIds).toEqual([DEMO_TRACKS[1].id]);
  });
});

describe("5. preferencesSlice", () => {
  it("persists and rehydrates UI density, columns, quality, scrobble, and AutoMix duration", () => {
    const s = useEmifyStore.getState();
    s.setDensity("compact");
    s.setStreamingQuality("320");
    s.setStreamFormat("opus");
    s.setScrobbleEnabled(false);
    s.setAutoMixDurationSec(12);
    s.toggleVisibleColumn("bpm");

    const raw = localStorage.getItem(PREFERENCES_STORAGE_KEY);
    expect(raw).toBeTruthy();

    useEmifyStore.setState({
      density: "spacious",
      streamingQuality: "original",
      streamFormat: "raw",
      scrobbleEnabled: true,
      autoMixDurationSec: 7,
    });
    useEmifyStore.getState().hydratePreferences();

    expect(useEmifyStore.getState().density).toBe("compact");
    expect(useEmifyStore.getState().streamingQuality).toBe("320");
    expect(useEmifyStore.getState().streamFormat).toBe("opus");
    expect(useEmifyStore.getState().scrobbleEnabled).toBe(false);
    expect(useEmifyStore.getState().autoMixDurationSec).toBe(12);
    expect(useEmifyStore.getState().visibleColumns).toContain("bpm");
  });

  it("ignores NaN and Infinity in setAutoMixDurationSec and preserves valid finite value", () => {
    const s = useEmifyStore.getState();
    s.setAutoMixDurationSec(9);
    expect(useEmifyStore.getState().autoMixDurationSec).toBe(9);

    s.setAutoMixDurationSec(Number.NaN);
    expect(useEmifyStore.getState().autoMixDurationSec).toBe(9);

    s.setAutoMixDurationSec(Number.POSITIVE_INFINITY);
    expect(useEmifyStore.getState().autoMixDurationSec).toBe(9);

    s.setAutoMixDurationSec(Number.NEGATIVE_INFINITY);
    expect(useEmifyStore.getState().autoMixDurationSec).toBe(9);
  });
});

describe("6. connectJamSlice (Realtime WS, Connect, Cast & Jam)", () => {
  it("connects WebSocket, sends camelCase/snake_case protocol messages, and manages Cast & Jam", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/v1/cast/scan")) {
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/v1/cast/targets/manual")) {
        return jsonResponse({
          targetId: "cast-manual-1",
          name: "Studio Amp",
          protocol: "dlna",
          host: "192.168.1.55",
          port: 1400,
          isManual: true,
          status: "available",
        });
      }
      if (url.includes("/api/v1/cast/targets")) {
        return jsonResponse({
          targets: [
            {
              targetId: "cast-living",
              name: "Living Room TV",
              protocol: "chromecast",
              host: "192.168.1.40",
              port: 8009,
              isManual: false,
              status: "available",
            },
          ],
          diagnostics: {
            multicastAvailable: true,
            dockerBridgeSuspected: false,
            mdnsEnabled: true,
            ssdpEnabled: true,
          },
        });
      }
      if (url.includes("/api/v1/cast/control")) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState((s) => ({
      serverConfig: { ...s.serverConfig, companionUrl: "http://localhost:4534" },
    }));

    useEmifyStore.getState().connectRealtime();
    expect(useEmifyStore.getState().wsStatus).toBe("connecting");
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe("ws://localhost:4534/ws/realtime");
    ws.triggerOpen();
    expect(useEmifyStore.getState().wsStatus).toBe("connected");

    const authHello = JSON.parse(ws.sent[0]) as RealtimeMessage;
    expect(authHello.type).toBe("auth_hello");
    expect("deviceId" in authHello).toBe(true);

    // Transfer playback & send remote command
    useEmifyStore.getState().transferPlayback("dev-linux");
    const transferMsg = JSON.parse(ws.sent[1]) as RealtimeMessage;
    expect(transferMsg).toMatchObject({
      type: "playback_transfer",
      targetDeviceId: "dev-linux",
    });

    useEmifyStore.getState().sendRemoteCommand({
      targetDeviceId: "dev-linux",
      command: "set_volume",
      volume: 65,
    });
    const remoteMsg = JSON.parse(ws.sent[2]) as RealtimeMessage;
    expect(remoteMsg).toMatchObject({
      type: "remote_command",
      targetDeviceId: "dev-linux",
      command: "set_volume",
      volume: 65,
    });

    // Cast targets
    await useEmifyStore.getState().scanCastTargets();
    expect(useEmifyStore.getState().castTargets).toHaveLength(1);
    await useEmifyStore.getState().addManualCastTarget({
      name: "Studio Amp",
      protocol: "dlna",
      host: "192.168.1.55",
      port: 1400,
    });
    expect(useEmifyStore.getState().castTargets).toHaveLength(2);
    await useEmifyStore.getState().castToTarget("cast-living", "load");
    expect(useEmifyStore.getState().activeCastTargetId).toBe("cast-living");

    // Jam session lifecycle (local fallback when /api/v1/jam returns empty, or full state)
    const session = await useEmifyStore.getState().createJamSession(false);
    expect(session).not.toBeNull();
    expect(useEmifyStore.getState().jamRole).toBe("host");

    useEmifyStore.getState().jamAddToQueue(DEMO_TRACKS[0]);
    useEmifyStore.getState().jamAddToQueue(DEMO_TRACKS[1]);
    expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(2);

    const firstItemId = useEmifyStore.getState().jamSession!.queue[0].itemId;
    useEmifyStore.getState().jamVoteTrack(firstItemId);
    expect(useEmifyStore.getState().jamSession?.queue[0].votes).toBe(1);

    useEmifyStore.getState().jamReorderQueue(0, 1);
    expect(useEmifyStore.getState().jamSession?.queue[1].itemId).toBe(firstItemId);

    useEmifyStore.getState().jamUpdatePermissions({ guestCanControlPlayback: true });
    expect(useEmifyStore.getState().jamSession?.permissions.guestCanControlPlayback).toBe(true);

    useEmifyStore.getState().endJamSession();
    expect(useEmifyStore.getState().jamSession).toBeNull();
    expect(useEmifyStore.getState().jamRole).toBe("none");

    useEmifyStore.getState().disconnectRealtime();
    expect(useEmifyStore.getState().wsStatus).toBe("disconnected");
  });
});

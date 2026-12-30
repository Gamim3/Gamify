import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import webPkg from "../../package.json";
import { APP_VERSION, IS_GAMIFY_LITE } from "../lib/appFlavor";
import { RealtimeClient } from "../lib/realtimeClient";
import {
  clearCompanionSession,
  companionAuthHeaders,
  exchangeCompanionSession,
  getCachedCompanionSession,
  isInsecureRemoteCompanionUrl,
} from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import type { RealtimeMessage, ServerConfig } from "../types/music";

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.OPEN;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  triggerOpen() {
    this.onopen?.();
  }
}

describe("v2.7.1 Security Audit (M13 Companion Session Token & Release Sync)", () => {
  const baseConfig: ServerConfig = {
    navidromeUrl: "https://music.example.com",
    companionUrl: "https://companion.example.com",
    username: "alice",
    password: "super-secret-password",
    demoMode: false,
  };

  beforeEach(() => {
    clearCompanionSession();
    localStorage.clear();
    sessionStorage.clear();
    MockWebSocket.instances = [];
  });

  afterEach(() => {
    clearCompanionSession();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("exchanges credentials once, caches session in memory only, and switches companionAuthHeaders to Bearer", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 43200;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "hmac-session-tok-abc123",
          user: "alice",
          expiresAt,
          canMutate: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    // Before exchange, falls back to X-Emify-User / X-Emify-Pass
    expect(companionAuthHeaders(baseConfig)).toEqual({
      "X-Emify-User": "alice",
      "X-Emify-Pass": "super-secret-password",
    });

    // First exchange hits POST /api/v1/auth/session
    const session1 = await exchangeCompanionSession(baseConfig);
    expect(session1).not.toBeNull();
    expect(session1?.token).toBe("hmac-session-tok-abc123");
    expect(session1?.user).toBe("alice");
    expect(session1?.canMutate).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://companion.example.com/api/v1/auth/session");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>)["X-Emify-User"]).toBe("alice");
    expect((init?.headers as Record<string, string>)["X-Emify-Pass"]).toBe("super-secret-password");

    // Second exchange hits in-memory cache without another network request
    const session2 = await exchangeCompanionSession(baseConfig);
    expect(session2?.token).toBe("hmac-session-tok-abc123");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // companionAuthHeaders now sends Authorization: Bearer and omits raw password
    const headers = companionAuthHeaders(baseConfig);
    expect(headers).toEqual({
      Authorization: "Bearer hmac-session-tok-abc123",
    });
    expect(headers["X-Emify-Pass"]).toBeUndefined();
    expect(headers["X-Emify-User"]).toBeUndefined();

    // Never persisted to localStorage or sessionStorage
    expect(JSON.stringify(localStorage)).not.toContain("hmac-session-tok-abc123");
    expect(JSON.stringify(sessionStorage)).not.toContain("hmac-session-tok-abc123");

    // Different credentials or companionUrl do not reuse the cached token
    const otherConfig: ServerConfig = {
      ...baseConfig,
      password: "different-password",
    };
    expect(getCachedCompanionSession(otherConfig)).toBeNull();
    expect(companionAuthHeaders(otherConfig)).toEqual({
      "X-Emify-User": "alice",
      "X-Emify-Pass": "different-password",
    });
  });

  it("evicts expired session tokens and falls back cleanly", async () => {
    const almostExpired = Math.floor(Date.now() / 1000) + 10; // within 60s skew
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "short-lived-token",
          user: "alice",
          expiresAt: almostExpired,
          canMutate: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    await exchangeCompanionSession(baseConfig);
    expect(getCachedCompanionSession(baseConfig)).toBeNull();
    expect(companionAuthHeaders(baseConfig)).toEqual({
      "X-Emify-User": "alice",
      "X-Emify-Pass": "super-secret-password",
    });
  });

  it("clears the in-memory session token on logout", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 43200;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "logout-clear-token",
          user: "alice",
          expiresAt,
          canMutate: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    await exchangeCompanionSession(baseConfig);
    expect(getCachedCompanionSession(baseConfig)?.token).toBe("logout-clear-token");

    useEmifyStore.getState().logout();

    expect(getCachedCompanionSession(baseConfig)).toBeNull();
    expect(companionAuthHeaders(baseConfig)).toEqual({
      "X-Emify-User": "alice",
      "X-Emify-Pass": "super-secret-password",
    });
  });

  it("falls back cleanly to X-Emify-User/X-Emify-Pass when older Companion returns 404 on /api/v1/auth/session", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Not Found", { status: 404 })
    );

    const first = await exchangeCompanionSession(baseConfig);
    expect(first).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Subsequent attempt for the same unsupported server is short-circuited without spamming 404s
    const second = await exchangeCompanionSession(baseConfig);
    expect(second).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    expect(companionAuthHeaders(baseConfig)).toEqual({
      "X-Emify-User": "alice",
      "X-Emify-Pass": "super-secret-password",
    });
  });

  it("sends sessionToken in WS auth_hello when cached and falls back to user/password when unavailable", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    const expiresAt = Math.floor(Date.now() / 1000) + 43200;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "ws-session-token-xyz",
          user: "alice",
          expiresAt,
          canMutate: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    await exchangeCompanionSession(baseConfig);

    const client = new RealtimeClient();
    client.connect({
      companionUrl: baseConfig.companionUrl!,
      deviceId: "dev-web-1",
      deviceName: "Gamify Web",
      platform: "Web",
      user: baseConfig.username,
      password: baseConfig.password,
      autoReconnect: false,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    MockWebSocket.instances[0].triggerOpen();
    const helloWithToken = JSON.parse(MockWebSocket.instances[0].sent[0]) as RealtimeMessage;
    expect(helloWithToken).toEqual({
      type: "auth_hello",
      deviceId: "dev-web-1",
      deviceName: "Gamify Web",
      platform: "Web",
      sessionToken: "ws-session-token-xyz",
    });
    expect("password" in helloWithToken ? helloWithToken.password : undefined).toBeUndefined();
    client.disconnect();

    // After clearing session (simulating unsupported / 404 server), falls back to user/password
    clearCompanionSession();
    client.connect({
      companionUrl: baseConfig.companionUrl!,
      deviceId: "dev-web-1",
      deviceName: "Gamify Web",
      platform: "Web",
      user: baseConfig.username,
      password: baseConfig.password,
      autoReconnect: false,
    });

    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1].triggerOpen();
    const helloFallback = JSON.parse(MockWebSocket.instances[1].sent[0]) as RealtimeMessage;
    expect(helloFallback).toEqual({
      type: "auth_hello",
      deviceId: "dev-web-1",
      deviceName: "Gamify Web",
      platform: "Web",
      user: "alice",
      password: "super-secret-password",
    });
    client.disconnect();
  });

  it("flags plain http:// Companion URLs on non-loopback hosts while allowing HTTPS and loopback", () => {
    expect(isInsecureRemoteCompanionUrl("http://192.168.1.50:4534")).toBe(true);
    expect(isInsecureRemoteCompanionUrl("http://companion.example.com:4534")).toBe(true);

    expect(isInsecureRemoteCompanionUrl("https://companion.example.com")).toBe(false);
    expect(isInsecureRemoteCompanionUrl("http://localhost:4534")).toBe(false);
    expect(isInsecureRemoteCompanionUrl("http://127.0.0.1:4534")).toBe(false);
    expect(isInsecureRemoteCompanionUrl("http://[::1]:4534")).toBe(false);
    expect(isInsecureRemoteCompanionUrl("same-origin")).toBe(false);
    expect(isInsecureRemoteCompanionUrl("")).toBe(false);
  });

  it("synchronizes clean v2.8.2-dev version between appFlavor and @emify/web package.json", () => {
    expect(webPkg.version).toBe("2.8.2-dev");
    if (!IS_GAMIFY_LITE) {
      expect(APP_VERSION).toBe("2.8.2-dev");
    }
  });
});

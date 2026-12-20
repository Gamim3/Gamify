import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../App";
import { ContextMenu } from "../components/ContextMenu";
import { JamGuestView } from "../components/JamGuestView";
import { QrCodeSvg, encodeQrMatrix } from "../components/QrCodeSvg";
import { castManager } from "../lib/castManager";
import { DEMO_TRACKS } from "../lib/demoData";
import {
  RealtimeClient,
  buildRealtimeWsUrl,
  computeJamPlaybackPositionMs,
} from "../lib/realtimeClient";
import { setActiveSubsonicClient } from "../store/clientContext";
import { REMEMBERED_STORAGE_KEY } from "../store/slices/authSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { JamSession, RealtimeMessage } from "../types/music";
import { ConnectJamView } from "../views/ConnectJamView";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  closeCalls = 0;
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

  close(code = 1000, reason = "") {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.closeCalls += 1;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  triggerMessage(msg: RealtimeMessage | string) {
    const data = typeof msg === "string" ? msg : JSON.stringify(msg);
    this.onmessage?.({ data } as MessageEvent);
  }

  triggerError() {
    this.onerror?.(new Event("error"));
  }

  triggerClose(code = 1006, reason = "") {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(body: string, status = 500): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain" },
  });
}

function resetStore(url = "/") {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", url);
  useEmifyStore.getState().logout();
  setActiveSubsonicClient(null);
  useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  castManager.resetDemoState();
  window.history.replaceState(null, "", url);
}

function makeSampleJam(overrides: Partial<JamSession> = {}): JamSession {
  return {
    roomCode: "EMIFY-7K2M",
    hostDeviceId: "host-dev-1",
    hostUser: "alice",
    partyRemoteOnly: false,
    queueLocked: false,
    permissions: {
      guestCanAdd: true,
      guestCanVote: true,
      guestCanReorder: false,
      guestCanControlPlayback: false,
    },
    participants: [
      {
        participantId: "host-1",
        displayName: "alice",
        isGuest: false,
        isHost: true,
        joinedAt: 1_700_000_000_000,
      },
    ],
    queue: [],
    positionMs: 0,
    isPlaying: false,
    anchorServerTsMs: Date.now(),
    ...overrides,
  };
}

describe("M4 Connect, Cast & Jam UI + Protocol Suite", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    resetStore("/");
  });

  afterEach(() => {
    useEmifyStore.getState().disconnectRealtime();
    vi.useRealTimers();
  });

  // ─── Suite 1: RealtimeClient ───────────────────────────────────────────────

  describe("1. RealtimeClient protocol, clock sync, reconnect & handoff", () => {
    it("RC-01: normalizes WS URLs and enforces user vs guest auth_hello exclusivity", () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      expect(buildRealtimeWsUrl("http://localhost:4534/")).toBe(
        "ws://localhost:4534/ws/realtime"
      );
      expect(buildRealtimeWsUrl("https://comp.example.com///")).toBe(
        "wss://comp.example.com/ws/realtime"
      );

      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534/",
        deviceId: "dev-user-1",
        user: "alice",
        password: "secret",
      });
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].url).toBe("ws://localhost:4534/ws/realtime");
      MockWebSocket.instances[0].triggerOpen();
      const userHello = JSON.parse(MockWebSocket.instances[0].sent[0]) as Record<
        string,
        unknown
      >;
      expect(userHello).toMatchObject({
        type: "auth_hello",
        deviceId: "dev-user-1",
        deviceName: "Gamify Web",
        platform: "Web",
        user: "alice",
        password: "secret",
      });
      expect(userHello.guestToken).toBeUndefined();

      client.disconnect();

      client.connect({
        companionUrl: "https://comp.example.com///",
        deviceId: "dev-guest-1",
        roomCode: "emify-1a",
        guestToken: "gtok-1",
      });
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(MockWebSocket.instances[1].url).toBe(
        "wss://comp.example.com/ws/realtime"
      );
      MockWebSocket.instances[1].triggerOpen();
      const guestHello = JSON.parse(MockWebSocket.instances[1].sent[0]) as Record<
        string,
        unknown
      >;
      expect(guestHello).toMatchObject({
        type: "auth_hello",
        deviceId: "dev-guest-1",
        roomCode: "EMIFY-1A",
        guestToken: "gtok-1",
      });
      expect(guestHello.user).toBeUndefined();
      expect(guestHello.password).toBeUndefined();
      client.disconnect();
    });

    it("RC-02: handles auth_ack success vs fatal auth_ack failure without reconnect loop", () => {
      vi.useFakeTimers();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const onStatus = vi.fn();
      const onOffset = vi.fn();
      const onError = vi.fn();

      const okClient = new RealtimeClient();
      okClient.connect(
        {
          companionUrl: "http://localhost:4534",
          deviceId: "d1",
          user: "alice",
          password: "pw",
        },
        {
          onStatusChange: onStatus,
          onClockOffset: onOffset,
          onError,
        }
      );
      const wsOk = MockWebSocket.instances[0];
      wsOk.triggerOpen();
      wsOk.triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: "d1",
        role: "user",
        serverTsMs: Date.now() + 250,
      });
      expect(okClient.getStatus()).toBe("connected");
      expect(okClient.isAuthenticated()).toBe(true);
      expect(onOffset).toHaveBeenCalled();
      okClient.disconnect();

      const failClient = new RealtimeClient();
      failClient.connect(
        {
          companionUrl: "http://localhost:4534",
          deviceId: "d1",
          user: "alice",
          password: "bad",
        },
        { onError }
      );
      const wsFail = MockWebSocket.instances[1];
      wsFail.triggerOpen();
      wsFail.triggerMessage({
        type: "auth_ack",
        ok: false,
        deviceId: "d1",
        role: "none",
        serverTsMs: 0,
        error: "Invalid credentials",
      });

      expect(failClient.getStatus()).toBe("error");
      expect(onError).toHaveBeenCalledWith({
        code: "auth_failed",
        message: "Invalid credentials",
        fatal: true,
      });
      expect(wsFail.readyState).toBe(MockWebSocket.CLOSED);

      vi.advanceTimersByTime(60_000);
      expect(MockWebSocket.instances).toHaveLength(2);
    });

    it("RC-03: computes RTT-compensated clockOffsetMs from heartbeat ping/pong", () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_700_000_000_000);
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534",
        deviceId: "d1",
        user: "alice",
        password: "pw",
        pingIntervalMs: 10_000,
      });

      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();
      ws.triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: "d1",
        role: "user",
        serverTsMs: 1_700_000_000_000,
      });

      vi.advanceTimersByTime(10_000);
      const t0 = Date.now();
      expect(t0).toBe(1_700_000_010_000);
      const pingMsg = JSON.parse(ws.sent[1]) as { type: string; clientTsMs: number };
      expect(pingMsg).toEqual({ type: "ping", clientTsMs: t0 });

      vi.advanceTimersByTime(40);
      ws.triggerMessage({
        type: "pong",
        clientTsMs: t0,
        serverTsMs: t0 + 500 + 20,
      });

      expect(client.getClockOffsetMs()).toBe(500);
      expect(client.getLastRttMs()).toBe(40);
      client.disconnect();
    });

    it("RC-04: applies exponential backoff reconnect and resets delay after auth_ack", () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534",
        deviceId: "d1",
        user: "alice",
        password: "pw",
      });

      // Attempt 1 close -> 1000ms backoff
      MockWebSocket.instances[0].triggerClose(1006);
      vi.advanceTimersByTime(999);
      expect(MockWebSocket.instances).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(2);

      // Attempt 2 close -> 2000ms backoff
      MockWebSocket.instances[1].triggerClose(1006);
      vi.advanceTimersByTime(1999);
      expect(MockWebSocket.instances).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(3);

      // Attempt 3 close -> 4000ms backoff
      MockWebSocket.instances[2].triggerClose(1006);
      vi.advanceTimersByTime(3999);
      expect(MockWebSocket.instances).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(4);

      // Successful auth resets backoff to 1000ms
      const ws4 = MockWebSocket.instances[3];
      ws4.triggerOpen();
      expect(JSON.parse(ws4.sent[0]).type).toBe("auth_hello");
      ws4.triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: "d1",
        role: "user",
        serverTsMs: Date.now(),
      });
      ws4.triggerClose(1006);
      vi.advanceTimersByTime(1000);
      expect(MockWebSocket.instances).toHaveLength(5);

      client.disconnect();
    });

    it("RC-05: survives malformed JSON frames and propagates terminal error frames", () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      const onError = vi.fn();
      const client = new RealtimeClient();
      client.connect(
        {
          companionUrl: "http://localhost:4534",
          deviceId: "d1",
          user: "alice",
          password: "pw",
        },
        { onError }
      );
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();
      ws.triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: "d1",
        role: "user",
        serverTsMs: Date.now(),
      });

      expect(() => ws.triggerMessage("{bad-json")).not.toThrow();
      expect(client.getStatus()).toBe("connected");

      ws.triggerMessage({
        type: "error",
        code: "kicked",
        message: "Removed by host",
      });
      expect(onError).toHaveBeenCalledWith({
        code: "kicked",
        message: "Removed by host",
        fatal: true,
      });
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    });

    it("RC-06: dispatches playback_transfer and all remote_command actions including play/pause", () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState((s) => ({
        serverConfig: { ...s.serverConfig, companionUrl: "http://localhost:4534" },
      }));

      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();
      const localId = useEmifyStore.getState().localDeviceId;

      ws.triggerMessage({
        type: "playback_transfer",
        fromDeviceId: "dev-linux",
        targetDeviceId: localId,
        trackId: DEMO_TRACKS[1].id,
        positionMs: 42_500,
        isPlaying: true,
        queueTrackIds: [DEMO_TRACKS[1].id, DEMO_TRACKS[2].id],
      });

      expect(useEmifyStore.getState().currentTrack?.id).toBe(DEMO_TRACKS[1].id);
      expect(useEmifyStore.getState().currentTime).toBeCloseTo(42.5, 1);

      ws.triggerMessage({
        type: "remote_command",
        targetDeviceId: localId,
        command: "pause",
      });
      expect(useEmifyStore.getState().isPlaying).toBe(false);

      ws.triggerMessage({
        type: "remote_command",
        targetDeviceId: localId,
        command: "play",
      });
      expect(useEmifyStore.getState().isPlaying).toBe(true);

      ws.triggerMessage({
        type: "remote_command",
        targetDeviceId: localId,
        command: "seek",
        positionMs: 15_000,
      });
      expect(useEmifyStore.getState().currentTime).toBeCloseTo(15, 1);

      ws.triggerMessage({
        type: "remote_command",
        targetDeviceId: localId,
        command: "set_volume",
        volume: 55,
      });
      expect(useEmifyStore.getState().volume).toBeCloseTo(0.55, 2);
    });

    it("RC-07: disconnect() cancels pending reconnect and heartbeat timers cleanly", () => {
      vi.useFakeTimers();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534",
        deviceId: "d1",
        user: "alice",
        password: "pw",
      });
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();
      ws.triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: "d1",
        role: "user",
        serverTsMs: Date.now(),
      });
      ws.triggerClose(1006);

      client.disconnect();
      expect(client.getStatus()).toBe("disconnected");
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);

      vi.advanceTimersByTime(120_000);
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    it("RC-08: reconnectForRoom() rebinds WS roomCode without stale socket clobbering", () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534",
        deviceId: "d1",
        user: "alice",
        password: "pw",
      });
      const ws1 = MockWebSocket.instances[0];
      ws1.triggerOpen();

      client.reconnectForRoom("emify-9999");
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(ws1.readyState).toBe(MockWebSocket.CLOSED);

      const ws2 = MockWebSocket.instances[1];
      ws2.triggerOpen();
      const hello2 = JSON.parse(ws2.sent[0]) as { roomCode?: string };
      expect(hello2.roomCode).toBe("EMIFY-9999");
      client.disconnect();
    });

    it("RC-09: publishPlaybackState normalizes u8/u64 fields and throttles rapid calls", () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_700_000_000_000);
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const client = new RealtimeClient();
      client.connect({
        companionUrl: "http://localhost:4534",
        deviceId: "d1",
        user: "alice",
        password: "pw",
      });
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      const snap = {
        sourceDeviceId: "d1",
        activeDeviceId: "d1",
        trackId: "trk-1",
        title: "Track 1",
        artist: "Artist",
        album: "Album",
        durationSec: 214.6,
        positionMs: 12345.7,
        isPlaying: true,
        unitVolume: 0.654,
        shuffle: false,
        repeatMode: "off" as const,
        queueTrackIds: ["trk-1"],
      };

      expect(client.publishPlaybackState(snap, false)).toBe(true);
      expect(client.publishPlaybackState(snap, false)).toBe(false);
      expect(client.publishPlaybackState(snap, true)).toBe(true);

      const sent = JSON.parse(ws.sent[1]) as {
        positionMs: number;
        volume: number;
        durationSec: number;
      };
      expect(sent.positionMs).toBe(12346);
      expect(sent.volume).toBe(65);
      expect(sent.durationSec).toBe(215);
      client.disconnect();
    });
  });

  // ─── Suite 2: CastManager ──────────────────────────────────────────────────

  describe("2. CastManager discovery, validation, controls & Demo Mode", () => {
    it("CM-01: scans targets with auth headers and parses diagnostics", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/cast/scan")) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({
          targets: [
            {
              targetId: "cc-1",
              name: "Living Room Speaker",
              protocol: "chromecast",
              host: "192.168.1.40",
              port: 8009,
              isManual: false,
              status: "available",
            },
            {
              targetId: "dlna-1",
              name: "Studio Amp",
              protocol: "dlna",
              host: "192.168.1.55",
              port: 1400,
              isManual: false,
              status: "available",
            },
          ],
          diagnostics: {
            multicastAvailable: false,
            dockerBridgeSuspected: true,
            mdnsEnabled: true,
            ssdpEnabled: true,
            message: "Use network_mode: host",
          },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const res = await castManager.scanTargets("http://localhost:4534", {
        navidromeUrl: "https://nd.local",
        username: "alice",
        password: "pw",
        companionUrl: "http://localhost:4534",
        demoMode: false,
      });

      expect(res.targets).toHaveLength(2);
      expect(res.diagnostics?.dockerBridgeSuspected).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
      expect(headers["X-Emify-User"]).toBe("alice");
      expect(headers["X-Emify-Pass"]).toBe("pw");
    });

    it("CM-02: validates manual target host & port client-side with zero fetch calls", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const invalidCases = [
        { protocol: "dlna" as const, host: "", port: 1400 },
        { protocol: "dlna" as const, host: "http://192.168.1.10", port: 1400 },
        { protocol: "dlna" as const, host: "192.168.1.10/bad", port: 1400 },
        { protocol: "dlna" as const, host: "192.168.1.10", port: 0 },
        { protocol: "dlna" as const, host: "192.168.1.10", port: 70000 },
      ];

      for (const bad of invalidCases) {
        await expect(
          castManager.addManualTarget(
            "http://localhost:4534",
            {
              navidromeUrl: "https://nd.local",
              username: "alice",
              password: "pw",
              demoMode: false,
            },
            bad
          )
        ).rejects.toThrow();
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("CM-03: registers manual Cast target and surfaces HTTP 400 without faking store state", async () => {
      let rejectNext = false;
      const fetchMock = vi.fn(async () => {
        if (rejectNext) {
          return jsonResponse({ error: "Invalid target host" }, 400);
        }
        return jsonResponse(
          {
            targetId: "dlna-manual-1",
            name: "Studio Amp",
            protocol: "dlna",
            host: "192.168.1.55",
            port: 8200,
            isManual: true,
            status: "available",
          },
          201
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
      });

      const created = await useEmifyStore.getState().addManualCastTarget({
        name: "Studio Amp",
        protocol: "dlna",
        host: "192.168.1.55",
        port: 8200,
      });
      expect(created?.targetId).toBe("dlna-manual-1");
      expect(useEmifyStore.getState().castTargets).toHaveLength(1);

      rejectNext = true;
      const failed = await useEmifyStore.getState().addManualCastTarget({
        name: "Bad",
        protocol: "dlna",
        host: "192.168.1.99",
        port: 8200,
      });
      expect(failed).toBeNull();
      expect(useEmifyStore.getState().castError).toBe("Invalid target host");
      expect(useEmifyStore.getState().castTargets).toHaveLength(1);
    });

    it("CM-04: drives Cast lifecycle (load, pause, seek, set_volume u8, stop)", async () => {
      const bodies: Array<Record<string, unknown>> = [];
      let statusOut = "playing";
      const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        bodies.push(body);
        if (body.action === "pause") statusOut = "paused";
        else if (body.action === "stop") statusOut = "available";
        else if (body.action === "load" || body.action === "play") statusOut = "playing";
        return jsonResponse({
          ok: true,
          target: {
            targetId: "cc-1",
            name: "Speaker",
            protocol: "chromecast",
            host: "192.168.1.40",
            port: 8009,
            isManual: false,
            status: statusOut,
          },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        castTargets: [
          {
            targetId: "cc-1",
            name: "Speaker",
            protocol: "chromecast",
            host: "192.168.1.40",
            port: 8009,
            isManual: false,
            status: "available",
          },
        ],
      });

      await useEmifyStore.getState().castControl("cc-1", "load");
      expect(useEmifyStore.getState().activeCastTargetId).toBe("cc-1");
      expect(useEmifyStore.getState().castTargets[0].status).toBe("playing");

      await useEmifyStore.getState().castControl("cc-1", "pause");
      expect(useEmifyStore.getState().castTargets[0].status).toBe("paused");

      await useEmifyStore
        .getState()
        .castControl("cc-1", "seek", { positionMs: 30_000 });
      expect(useEmifyStore.getState().castTargets[0].status).toBe("paused");

      await useEmifyStore
        .getState()
        .castControl("cc-1", "set_volume", { volume: 0.65 });
      expect(bodies[3].volume).toBe(65);

      await useEmifyStore.getState().castControl("cc-1", "stop");
      expect(useEmifyStore.getState().activeCastTargetId).toBeNull();
      expect(useEmifyStore.getState().castTargets[0].status).toBe("available");
    });

    it("CM-05: propagates 502 plain-text Cast control errors into castError and target error status", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => textResponse("DLNA SOAP Play failed", 502))
      );

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        castTargets: [
          {
            targetId: "dlna-1",
            name: "Amp",
            protocol: "dlna",
            host: "192.168.1.55",
            port: 1400,
            isManual: false,
            status: "available",
          },
        ],
      });

      await useEmifyStore.getState().castControl("dlna-1", "load");
      expect(useEmifyStore.getState().castError).toBe("DLNA SOAP Play failed");
      expect(useEmifyStore.getState().castTargets[0].status).toBe("error");
      expect(useEmifyStore.getState().castTargets[0].errorMessage).toBe(
        "DLNA SOAP Play failed"
      );
    });

    it("CM-06: runs simulated Demo Mode Cast flow with zero fetch calls", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      useEmifyStore.getState().enterDemoMode();
      await useEmifyStore.getState().scanCastTargets();
      expect(useEmifyStore.getState().castTargets.length).toBeGreaterThanOrEqual(2);

      const added = await useEmifyStore.getState().addManualCastTarget({
        name: "Demo DLNA",
        protocol: "dlna",
        host: "192.168.1.77",
        port: 1400,
      });
      expect(added?.isManual).toBe(true);

      await useEmifyStore.getState().castControl(added!.targetId, "load");
      expect(useEmifyStore.getState().activeCastTargetId).toBe(added!.targetId);
      await useEmifyStore.getState().castControl(added!.targetId, "stop");
      expect(useEmifyStore.getState().activeCastTargetId).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── Suite 3: QrCodeSvg ────────────────────────────────────────────────────

  describe("3. QrCodeSvg ISO 18004 encoder & SVG renderer", () => {
    it("QR-01: renders crisp SVG with quiet zone and valid 7x7 finder patterns", () => {
      const url = "http://localhost:5173/jam/EMIFY-1A2B?token=tok123";
      const matrix = encodeQrMatrix(url);
      expect(matrix.size).toBe(17 + 4 * matrix.version);
      // Verify top-left finder center (3,3) is dark and separator (7,0..7) is light
      expect(matrix.modules[3 * matrix.size + 3]).toBe(1);
      expect(matrix.modules[7 * matrix.size + 0]).toBe(0);

      const { container } = render(
        createElement(QrCodeSvg, { value: url, size: 180 })
      );
      const svg = screen.getByRole("img", { name: "Jam invite QR code" });
      const total = matrix.size + 8;
      expect(svg.getAttribute("viewBox")).toBe(`0 0 ${total} ${total}`);
      expect(container.querySelectorAll("svg rect").length).toBeGreaterThan(0);
      expect(container.querySelector("svg path")?.getAttribute("d")?.length).toBeGreaterThan(20);
    });

    it("QR-02: produces 100% deterministic SVG serialization", () => {
      const a = render(createElement(QrCodeSvg, { value: "EMIFY-9999" }));
      const htmlA = a.container.innerHTML;
      a.unmount();

      const b = render(createElement(QrCodeSvg, { value: "EMIFY-9999" }));
      const htmlB = b.container.innerHTML;
      expect(htmlA).toBe(htmlB);
    });

    it("QR-03: produces distinct SVG module paths for distinct payloads", () => {
      const a = render(
        createElement(QrCodeSvg, { value: "https://emify.app/jam/ROOM-A?token=111" })
      );
      const pathA = a.container.querySelector("svg path")?.getAttribute("d");
      a.unmount();

      const b = render(
        createElement(QrCodeSvg, { value: "https://emify.app/jam/ROOM-B?token=222" })
      );
      const pathB = b.container.querySelector("svg path")?.getAttribute("d");
      expect(pathA).not.toBe(pathB);
    });

    it("QR-04: scales cleanly for long invite URLs with query parameters", () => {
      const longUrl =
        "https://music.example.com/jam/EMIFY-7K2M?token=abcdef0123456789abcdef0123456789&companion=https%3A%2F%2Fcompanion.example.com%3A4534";
      const matrix = encodeQrMatrix(longUrl);
      expect(matrix.version).toBeGreaterThanOrEqual(5);
      expect(matrix.size).toBeGreaterThanOrEqual(37);

      const { container } = render(createElement(QrCodeSvg, { value: longUrl }));
      expect(container.querySelector("svg path")?.getAttribute("d")?.length).toBeGreaterThan(50);
    });

    it("QR-05: handles empty and oversized payloads gracefully without throwing", () => {
      render(createElement(QrCodeSvg, { value: "" }));
      expect(screen.getByText(/QR payload unavailable/i)).toBeInTheDocument();

      render(createElement(QrCodeSvg, { value: "x".repeat(400) }));
      expect(screen.getAllByText(/QR payload unavailable/i)).toHaveLength(2);
    });
  });

  // ─── Suite 4: ConnectJamView ───────────────────────────────────────────────

  describe("4. ConnectJamView UI & interactions", () => {
    it("CJ-01: lists Connect devices and transfers playback over WebSocket", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState((s) => ({
        serverConfig: { ...s.serverConfig, companionUrl: "http://localhost:4534" },
        devices: [
          {
            deviceId: "web-1",
            name: "Desktop Browser",
            platform: "Web",
            isActive: true,
            volume: 80,
          },
          {
            deviceId: "linux-2",
            name: "Linux Player",
            platform: "Linux",
            isActive: false,
            volume: 65,
          },
        ],
      }));
      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      render(createElement(ConnectJamView));
      expect(screen.getByText("Desktop Browser")).toBeInTheDocument();
      expect(screen.getByText(/Web.*Playing here/i)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /Linux Player/i }));
      const sent = ws.sent.map((raw) => JSON.parse(raw) as RealtimeMessage);
      expect(sent.some((m) => m.type === "playback_transfer" && m.targetDeviceId === "linux-2")).toBe(
        true
      );
      expect(screen.getByText(/Linux.*Playing here/i)).toBeInTheDocument();
    });

    it("CJ-02: sends remote transport and integer volume commands to active remote device", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState((s) => ({
        serverConfig: { ...s.serverConfig, companionUrl: "http://localhost:4534" },
        devices: [
          {
            deviceId: "linux-2",
            name: "Linux Player",
            platform: "Linux",
            isActive: true,
            volume: 70,
          },
        ],
      }));
      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      render(createElement(ConnectJamView));
      await user.click(screen.getByRole("button", { name: "Remote previous track" }));
      await user.click(screen.getByRole("button", { name: "Remote play or pause" }));
      await user.click(screen.getByRole("button", { name: "Remote next track" }));

      const slider = screen.getByRole("slider", { name: "Remote device volume" });
      fireEvent.change(slider, { target: { value: "40" } });

      const cmds = ws.sent
        .map((r) => JSON.parse(r) as RealtimeMessage)
        .filter((m): m is Extract<RealtimeMessage, { type: "remote_command" }> => m.type === "remote_command");
      expect(cmds.map((c) => c.command)).toEqual(["prev", "toggle", "next", "set_volume"]);
      expect(cmds[3].volume).toBe(40);
    });

    it("CJ-03: renders Standalone / Disconnected Companion banner gracefully", () => {
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "",
          demoMode: false,
        },
        companionConnected: false,
        wsStatus: "disconnected",
      });

      render(createElement(ConnectJamView));
      expect(screen.getByText(/Standalone Mode/i)).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Configure Gamify Link/i })
      ).toBeInTheDocument();
    });

    it("CJ-04: scans Cast targets, displays multicast diagnostics, and runs Cast controls", async () => {
      const user = userEvent.setup();
      let currentStatus = "available";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/api/v1/cast/scan")) {
            return jsonResponse({
              targets: [
                {
                  targetId: "cc-1",
                  name: "Living Room Speaker",
                  protocol: "chromecast",
                  host: "192.168.1.40",
                  port: 8009,
                  isManual: false,
                  status: "available",
                },
              ],
              diagnostics: {
                multicastAvailable: false,
                dockerBridgeSuspected: true,
                mdnsEnabled: true,
                ssdpEnabled: true,
                message: "Use network_mode: host or manual IP",
              },
            });
          }
          if (url.includes("/api/v1/cast/control")) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
            currentStatus =
              body.action === "pause"
                ? "paused"
                : body.action === "stop"
                  ? "available"
                  : "playing";
            return jsonResponse({
              ok: true,
              target: {
                targetId: "cc-1",
                name: "Living Room Speaker",
                protocol: "chromecast",
                host: "192.168.1.40",
                port: 8009,
                isManual: false,
                status: currentStatus,
              },
            });
          }
          return jsonResponse({});
        })
      );

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        wsStatus: "connected",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
      });

      render(createElement(ConnectJamView));
      await user.click(screen.getByRole("button", { name: /Scan Cast Devices/i }));
      const matches = await screen.findAllByText("Living Room Speaker");
      expect(matches.length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText(/network_mode: host/i).length).toBeGreaterThanOrEqual(1);

      await user.click(screen.getByRole("button", { name: /^Cast$/i }));
      expect(await screen.findByText("playing")).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: /Pause Living Room Speaker/i })
      );
      expect(await screen.findByText("paused")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /Stop/i }));
      expect(await screen.findByText("available")).toBeInTheDocument();
    });

    it("CJ-05: validates manual Cast form client-side and submits valid manual target", async () => {
      const user = userEvent.setup();
      const fetchMock = vi.fn(async () =>
        jsonResponse(
          {
            targetId: "dlna-bedroom",
            name: "Bedroom DLNA",
            protocol: "dlna",
            host: "127.0.0.1",
            port: 8200,
            isManual: true,
            status: "available",
          },
          201
        )
      );
      vi.stubGlobal("fetch", fetchMock);

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        wsStatus: "connected",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
      });

      render(createElement(ConnectJamView));
      expect(
        screen.queryByRole("button", { name: /Add Manual Target/i })
      ).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /Advanced/i }));
      await user.click(screen.getByRole("button", { name: /Add Manual Target/i }));
      expect(screen.getByRole("alert")).toHaveTextContent(/IP address or hostname/i);
      expect(fetchMock).not.toHaveBeenCalled();

      await user.type(screen.getByLabelText(/Target name/i), "Bedroom DLNA");
      await user.selectOptions(screen.getByLabelText(/Protocol/i), "dlna");
      await user.type(screen.getByLabelText(/Host \/ IP/i), "127.0.0.1");
      await user.clear(screen.getByLabelText(/Port/i));
      await user.type(screen.getByLabelText(/Port/i), "8200");
      await user.click(screen.getByRole("button", { name: /Add Manual Target/i }));

      expect(await screen.findByText("Bedroom DLNA")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("CJ-06: starts Synced Jam, renders QrCodeSvg, and copies guest link with token", async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse(
            {
              session: makeSampleJam({ roomCode: "EMIFY-7K2M", partyRemoteOnly: false }),
              hostToken: "htok-1",
              guestToken: "gtok-99",
              invitePath: "/jam/EMIFY-7K2M?token=gtok-99",
              qrPayload: "/jam/EMIFY-7K2M?token=gtok-99",
            },
            201
          )
        )
      );

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
      });

      render(createElement(ConnectJamView));
      await user.click(screen.getByRole("button", { name: /Start Synced Jam/i }));

      expect(await screen.findByText(/Synced Jam Live/i)).toBeInTheDocument();
      expect(screen.getByText("EMIFY-7K2M")).toBeInTheDocument();
      const qr = screen.getByRole("img", {
        name: /Invite QR code for Jam room EMIFY-7K2M/i,
      });
      expect(qr.querySelectorAll("rect, path").length).toBeGreaterThan(0);

      await user.click(screen.getByRole("button", { name: /Copy Guest Link/i }));
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("/jam/EMIFY-7K2M?token=gtok-99")
      );
    });

    it("CJ-07: handles Party Remote host controls (Lock Queue, permissions, Kick, Rotate Invite)", async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/invite")) {
            return jsonResponse({
              roomCode: "EMIFY-PR01",
              guestToken: "gtok-rotated",
              invitePath: "/jam/EMIFY-PR01?token=gtok-rotated",
              qrPayload: "/jam/EMIFY-PR01?token=gtok-rotated",
            });
          }
          return jsonResponse(
            {
              session: makeSampleJam({
                roomCode: "EMIFY-PR01",
                partyRemoteOnly: true,
                participants: [
                  {
                    participantId: "host-1",
                    displayName: "alice",
                    isGuest: false,
                    isHost: true,
                    joinedAt: 1000,
                  },
                  {
                    participantId: "g-1",
                    displayName: "Sam",
                    isGuest: true,
                    isHost: false,
                    joinedAt: 2000,
                  },
                ],
              }),
              hostToken: "htok-pr",
              guestToken: "gtok-init",
              invitePath: "/jam/EMIFY-PR01?token=gtok-init",
              qrPayload: "/jam/EMIFY-PR01?token=gtok-init",
            },
            201
          );
        })
      );

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
      });
      useEmifyStore.getState().connectRealtime();
      MockWebSocket.instances[0].triggerOpen();

      render(createElement(ConnectJamView));
      await user.click(screen.getByRole("button", { name: /Start Party Remote/i }));
      expect(await screen.findByText(/Party Remote Active/i)).toBeInTheDocument();

      // Reconnect WS opened after createJamSession
      const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      ws.triggerOpen();

      await user.click(screen.getByRole("button", { name: /Lock Queue/i }));
      await user.click(screen.getByRole("button", { name: /Guests can reorder/i }));
      await user.click(screen.getByRole("button", { name: /Kick Sam/i }));
      expect(screen.queryByText("Sam")).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /Rotate Invite/i }));
      await waitFor(() => {
        expect(useEmifyStore.getState().jamGuestToken).toBe("gtok-rotated");
      });

      const jamCmds = ws.sent
        .map((r) => JSON.parse(r) as RealtimeMessage)
        .filter((m): m is Extract<RealtimeMessage, { type: "jam_command" }> => m.type === "jam_command");
      expect(jamCmds.map((c) => c.action)).toEqual([
        "lock_queue",
        "set_permissions",
        "kick",
      ]);
      expect(jamCmds[2].participantId).toBe("g-1");
    });

    it("CJ-08: votes, reorders, removes queue items and ends Jam cleanly", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState((s) => ({
        serverConfig: { ...s.serverConfig, companionUrl: "http://localhost:4534" },
      }));
      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      useEmifyStore.setState({
        jamRole: "host",
        jamRoomCode: "EMIFY-Q1",
        jamSession: makeSampleJam({
          roomCode: "EMIFY-Q1",
          queue: [
            {
              itemId: "item-1",
              trackId: "trk-1",
              title: "First Track",
              artist: "Artist A",
              album: "Album A",
              durationSec: 200,
              addedBy: "alice",
              votes: 0,
              voterIds: [],
            },
            {
              itemId: "item-2",
              trackId: "trk-2",
              title: "Second Track",
              artist: "Artist B",
              album: "Album B",
              durationSec: 180,
              addedBy: "Sam",
              votes: 0,
              voterIds: [],
            },
          ],
        }),
      });

      render(createElement(ConnectJamView));
      await user.click(screen.getByRole("button", { name: "Vote for First Track" }));
      await user.click(screen.getByRole("button", { name: "Move down First Track" }));
      await user.click(screen.getByRole("button", { name: "Remove Second Track" }));
      await user.click(screen.getByRole("button", { name: /End Jam/i }));

      const cmds = ws.sent
        .map((r) => JSON.parse(r) as RealtimeMessage)
        .filter((m): m is Extract<RealtimeMessage, { type: "jam_command" }> => m.type === "jam_command");
      expect(cmds.map((c) => c.action)).toEqual(["vote", "reorder", "remove", "end"]);
      expect(useEmifyStore.getState().jamSession).toBeNull();
      expect(screen.getByRole("button", { name: /Start Synced Jam/i })).toBeInTheDocument();
    });

    it("CJ-09: resolves relative Companion Jam coverUrl paths via resolveJamMediaUrl", () => {
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        jamRole: "host",
        jamRoomCode: "EMIFY-IMG1",
        jamHostToken: "htok-img",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://127.0.0.1:4534",
          demoMode: false,
        },
        jamSession: makeSampleJam({
          roomCode: "EMIFY-IMG1",
          queue: [
            {
              itemId: "item-img-1",
              trackId: "trk-1",
              title: "Cover Track",
              artist: "Artist A",
              album: "Album A",
              durationSec: 200,
              coverUrl: "/api/v1/jam/EMIFY-IMG1/media/trk-1?kind=cover",
              addedBy: "alice",
              votes: 0,
              voterIds: [],
            },
          ],
        }),
      });

      render(createElement(ConnectJamView));
      const img = screen.getByRole("img", { name: "Cover Track" }) as HTMLImageElement;
      expect(img.getAttribute("src")).toBe(
        "http://127.0.0.1:4534/api/v1/jam/EMIFY-IMG1/media/trk-1?kind=cover&token=htok-img"
      );
    });

    it("CJ-10: createJamSession() invokes connectRealtime() when WS was disconnected", async () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse(
            {
              session: makeSampleJam({ roomCode: "EMIFY-DISC1" }),
              hostToken: "htok-disc",
              guestToken: "gtok-disc",
              invitePath: "/jam/EMIFY-DISC1?token=gtok-disc",
            },
            201
          )
        )
      );

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        wsStatus: "disconnected",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://127.0.0.1:4534",
          demoMode: false,
        },
      });

      const connectSpy = vi.spyOn(useEmifyStore.getState(), "connectRealtime");
      const created = await useEmifyStore.getState().createJamSession(false);
      expect(created?.roomCode).toBe("EMIFY-DISC1");
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(MockWebSocket.instances).toHaveLength(1);

      MockWebSocket.instances[0].triggerOpen();
      const hello = JSON.parse(MockWebSocket.instances[0].sent[0]) as {
        type: string;
        roomCode?: string;
      };
      expect(hello.type).toBe("auth_hello");
      expect(hello.roomCode).toBe("EMIFY-DISC1");
    });

    it("CJ-11: jamAddToQueue refuses phantom tracks when WS disconnected and rolls back on Jam command errors", () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        wsStatus: "disconnected",
        jamRole: "host",
        jamRoomCode: "EMIFY-ERR1",
        serverConfig: {
          navidromeUrl: "https://nd.local",
          username: "alice",
          password: "pw",
          companionUrl: "http://127.0.0.1:4534",
          demoMode: false,
        },
        jamSession: makeSampleJam({ roomCode: "EMIFY-ERR1", queue: [] }),
      });

      // 1) Disconnected in live mode -> no phantom track left in queue, jamError populated
      useEmifyStore.getState().jamAddToQueue(DEMO_TRACKS[0]);
      expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(0);
      expect(useEmifyStore.getState().jamError).toMatch(/not active/i);

      // 2) Connected WS -> optimistic add rolls back and sets jamError on error codes
      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();
      useEmifyStore.getState().clearJamError();

      const errCases = [
        { code: "track_not_found", message: "Track could not be verified in the host library" },
        { code: "rate_limited", message: "Too many Jam commands" },
        { code: "forbidden", message: "Queue is locked" },
        { code: "queue_full", message: "Jam queue is full" },
      ] as const;

      for (const errCase of errCases) {
        useEmifyStore.getState().jamAddToQueue(DEMO_TRACKS[0]);
        expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(1);

        useEmifyStore.getState().handleRealtimeMessage({
          type: "error",
          code: errCase.code,
          message: errCase.message,
        });
        expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(0);
        expect(useEmifyStore.getState().jamError).toBe(errCase.message);
      }
    });
  });

  // ─── Suite 5: JamGuestView ─────────────────────────────────────────────────

  describe("5. JamGuestView guest invite, Synced vs Party Remote & error recovery", () => {
    it("JG-01: /jam/:code bypasses LoginPage, preserves ?companion=, defaults blank name to Guest", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      let joinBody: Record<string, unknown> | null = null;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/api/v1/jam/EMIFY-4B9Z/join")) {
            joinBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            return jsonResponse({
              session: makeSampleJam({ roomCode: "EMIFY-4B9Z" }),
              participantId: "guest-1",
              participantToken: "ptok-1",
              isGuest: true,
            });
          }
          if (url.endsWith("/api/v1/jam/EMIFY-4B9Z")) {
            return jsonResponse({
              roomCode: "EMIFY-4B9Z",
              hostUser: "alice",
              partyRemoteOnly: false,
              queueLocked: false,
              participantCount: 1,
              isPlaying: false,
              permissions: {
                guestCanAdd: true,
                guestCanVote: true,
                guestCanReorder: false,
                guestCanControlPlayback: false,
              },
              expiresInSecs: 3600,
            });
          }
          return jsonResponse({});
        })
      );

      resetStore(
        "/jam/EMIFY-4B9Z?token=gtok-1&companion=http%3A%2F%2Flocalhost%3A4534"
      );

      render(createElement(App));
      await waitFor(() => {
        expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
      });

      expect(screen.queryByLabelText(/Navidrome Server URL/i)).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Gamify Jam Guest" })).toBeInTheDocument();
      expect(useEmifyStore.getState().serverConfig.companionUrl).toBe(
        "http://localhost:4534"
      );

      await user.click(screen.getByRole("button", { name: /Join Jam Session/i }));

      await waitFor(() => {
        expect(useEmifyStore.getState().jamSession?.roomCode).toBe("EMIFY-4B9Z");
      });
      expect(joinBody).toMatchObject({
        guestToken: "gtok-1",
        displayName: "Guest",
      });
      expect(MockWebSocket.instances).toHaveLength(1);
      MockWebSocket.instances[0].triggerOpen();
      expect(JSON.parse(MockWebSocket.instances[0].sent[0])).toMatchObject({
        type: "auth_hello",
        roomCode: "EMIFY-4B9Z",
        guestToken: "ptok-1",
      });
    });

    it("JG-02: displays 404 room error without faking session and returns to LoginPage on Sign in", async () => {
      const user = userEvent.setup();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input).includes("/join")) {
            return jsonResponse({ error: "Jam room not found" }, 404);
          }
          return jsonResponse({ error: "Jam room not found" }, 404);
        })
      );

      resetStore("/jam/INVALID99?token=bad&companion=http%3A%2F%2Flocalhost%3A4534");
      render(createElement(App));

      await waitFor(() => {
        expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
      });

      await user.click(screen.getByRole("button", { name: /Join Jam Session/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/not found/i);
      expect(useEmifyStore.getState().jamSession).toBeNull();

      await user.click(screen.getByRole("button", { name: /Sign in to Gamify/i }));
      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(await screen.findByLabelText(/Username/i)).toBeInTheDocument();
    });

    it("JG-03: searches Companion guest catalog with participantToken and adds track", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      const searchUrls: string[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/search")) {
            searchUrls.push(url);
            return jsonResponse({
              roomCode: "EMIFY-4B9Z",
              tracks: [
                {
                  trackId: "trk-neon",
                  title: "Neon Overdrive",
                  artist: "Kaelen Voss",
                  album: "Nocturne",
                  durationSec: 210,
                },
              ],
            });
          }
          return jsonResponse({});
        })
      );

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-4B9Z",
        jamRoomCode: "EMIFY-4B9Z",
        jamRole: "guest",
        jamParticipantId: "guest-1",
        jamParticipantToken: "ptok-1",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: makeSampleJam({ roomCode: "EMIFY-4B9Z" }),
      });
      useEmifyStore.getState().connectRealtime();
      const ws = MockWebSocket.instances[0];
      ws.triggerOpen();

      render(createElement(JamGuestView));
      await user.type(screen.getByPlaceholderText(/Search tracks/i), "Neon");

      await waitFor(() => {
        expect(
          searchUrls.some((u) => u.includes("q=Neon") && u.includes("token=ptok-1"))
        ).toBe(true);
      });
      await screen.findByText("Neon Overdrive");

      await user.click(screen.getByRole("button", { name: /^Add$/i }));
      const cmds = ws.sent
        .map((r) => JSON.parse(r) as RealtimeMessage)
        .filter((m): m is Extract<RealtimeMessage, { type: "jam_command" }> => m.type === "jam_command");
      expect(cmds[0]).toMatchObject({
        type: "jam_command",
        roomCode: "EMIFY-4B9Z",
        action: "add",
        trackId: "trk-neon",
      });
    });

    it("JG-04: syncs guest <audio> stream URL and NTP drift-corrected playback position", async () => {
      const now = 1_700_000_010_000;
      vi.spyOn(Date, "now").mockReturnValue(now);

      const session = makeSampleJam({
        roomCode: "EMIFY-4B9Z",
        partyRemoteOnly: false,
        currentTrack: {
          trackId: "trk-1",
          title: "Neon Overdrive",
          artist: "Kaelen Voss",
          album: "Nocturne",
          durationSec: 240,
          streamUrl: "/api/v1/jam/EMIFY-4B9Z/media/trk-1?kind=stream",
        },
        positionMs: 10_000,
        isPlaying: true,
        anchorServerTsMs: now - 3_000,
      });

      // Verify pure NTP helper directly: 10_000 + (now + 200 - (now - 3_000)) = 13_200ms
      expect(computeJamPlaybackPositionMs(session, 200, now)).toBe(13_200);

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-4B9Z",
        jamRoomCode: "EMIFY-4B9Z",
        jamRole: "guest",
        clockOffsetMs: 200,
        jamParticipantToken: "ptok-1",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: session,
      });

      const { container } = render(createElement(JamGuestView));
      const audioEl = container.querySelector("audio") as HTMLAudioElement | null;
      expect(audioEl).not.toBeNull();
      expect(audioEl?.getAttribute("src")).toBe(
        "http://localhost:4534/api/v1/jam/EMIFY-4B9Z/media/trk-1?kind=stream&token=ptok-1"
      );
      expect(audioEl?.currentTime).toBeCloseTo(13.2, 1);

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "jam_state_sync",
          serverTsMs: now + 200,
          session: {
            ...session,
            positionMs: 25_000,
            anchorServerTsMs: now + 200,
          },
        });
      });

      await waitFor(() => {
        expect(audioEl?.currentTime).toBeCloseTo(25, 1);
      });
    });

    it("JG-05: Party Remote suppresses guest <audio> element and playback controls", () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play");

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-PR",
        jamRoomCode: "EMIFY-PR",
        jamRole: "guest",
        jamParticipantToken: "ptok-pr",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: makeSampleJam({
          roomCode: "EMIFY-PR",
          partyRemoteOnly: true,
          currentTrack: {
            trackId: "trk-1",
            title: "Host Track",
            artist: "Artist",
            album: "Album",
            durationSec: 180,
          },
          isPlaying: true,
        }),
      });

      const { container } = render(createElement(JamGuestView));
      expect(screen.getByText(/Party Remote — Audio plays on Host Speaker/i)).toBeInTheDocument();
      expect(container.querySelector("audio")).toBeNull();
      expect(playSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /^Play$|^Pause$/i })).not.toBeInTheDocument();
    });

    it("JG-06: enforces guest permissions across lock, add, vote, reorder, and playback", async () => {
      const session = makeSampleJam({
        roomCode: "EMIFY-PERM",
        partyRemoteOnly: false,
        queueLocked: true,
        permissions: {
          guestCanAdd: false,
          guestCanVote: false,
          guestCanReorder: false,
          guestCanControlPlayback: false,
        },
        queue: [
          {
            itemId: "q-1",
            trackId: "t-1",
            title: "Song One",
            artist: "Artist",
            album: "Album",
            durationSec: 180,
            addedBy: "alice",
            votes: 1,
            voterIds: ["host-1"],
          },
          {
            itemId: "q-2",
            trackId: "t-2",
            title: "Song Two",
            artist: "Artist",
            album: "Album",
            durationSec: 180,
            addedBy: "alice",
            votes: 0,
            voterIds: [],
          },
        ],
      });

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-PERM",
        jamRoomCode: "EMIFY-PERM",
        jamRole: "guest",
        jamSession: session,
      });

      render(createElement(JamGuestView));
      expect(screen.getByText(/Queue is locked by the host/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Vote for Song One" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Move down Song One" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "jam_state_sync",
          serverTsMs: Date.now(),
          session: {
            ...session,
            queueLocked: false,
            permissions: {
              guestCanAdd: true,
              guestCanVote: true,
              guestCanReorder: true,
              guestCanControlPlayback: true,
            },
          },
        });
      });

      await waitFor(() => {
        expect(screen.getByPlaceholderText(/Search tracks/i)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Vote for Song One" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Move down Song One" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
      });
    });

    it("JG-07: reflects live jam_state_sync updates and terminal kicked / jam_ended states", async () => {
      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-LIVE",
        jamRoomCode: "EMIFY-LIVE",
        jamRole: "guest",
        jamSession: makeSampleJam({ roomCode: "EMIFY-LIVE" }),
      });

      render(createElement(JamGuestView));

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "jam_state_sync",
          serverTsMs: Date.now(),
          session: makeSampleJam({
            roomCode: "EMIFY-LIVE",
            queue: [
              {
                itemId: "item-gh",
                trackId: "trk-gh",
                title: "Glass Horizon",
                artist: "Mira Solis",
                album: "Refraction",
                durationSec: 220,
                addedBy: "alice",
                votes: 2,
                voterIds: ["host-1", "u-2"],
              },
            ],
          }),
        });
      });

      expect(await screen.findByText("Glass Horizon")).toBeInTheDocument();
      expect(screen.getByText("2")).toBeInTheDocument();

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "error",
          code: "kicked",
          message: "Removed by host",
        });
      });
      expect(await screen.findByText("Removed by host")).toBeInTheDocument();
      expect(useEmifyStore.getState().jamSession).toBeNull();

      act(() => {
        useEmifyStore.setState({
          jamEndedReason: null,
          jamError: null,
          jamSession: makeSampleJam({ roomCode: "EMIFY-LIVE" }),
        });
        useEmifyStore.getState().handleRealtimeMessage({
          type: "error",
          code: "jam_ended",
          message: "Host ended the Jam session",
        });
      });
      expect(await screen.findByText("Jam session ended")).toBeInTheDocument();
    });

    it("JG-08: Sign in to Emify / Leave Jam uses exitGuestJam(), resets store, closes WS & preserves remembered creds", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

      const rememberedPayload = JSON.stringify({
        navidromeUrl: "https://nd.local",
        username: "alice",
        password: "secret",
        companionUrl: "http://localhost:4534",
      });
      localStorage.setItem(REMEMBERED_STORAGE_KEY, rememberedPayload);

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-EXIT",
        jamRoomCode: "EMIFY-EXIT",
        jamRole: "guest",
        jamParticipantToken: "ptok-exit",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: makeSampleJam({ roomCode: "EMIFY-EXIT" }),
      });
      useEmifyStore.getState().connectRealtime();
      MockWebSocket.instances[0].triggerOpen();

      render(createElement(App));
      await user.click(screen.getByRole("button", { name: /Leave Jam/i }));

      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().jamSession).toBeNull();
      expect(useEmifyStore.getState().wsStatus).toBe("disconnected");
      expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED);
      expect(localStorage.getItem(REMEMBERED_STORAGE_KEY)).toBe(rememberedPayload);
      expect(await screen.findByLabelText(/Username/i)).toBeInTheDocument();
    });
  });

  // ─── Suite 6: Shell & Store Integration ────────────────────────────────────

  describe("6. Session-switch cleanup & ContextMenu Jam integration", () => {
    it("clears prior sleep timer, realtime WS, and Jam state when login() switches sessions", async () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/rest/ping.view")) {
            return jsonResponse({
              "subsonic-response": {
                status: "ok",
                version: "1.16.1",
                serverVersion: "0.54.0",
              },
            });
          }
          if (url.includes("/rest/getAlbumList2.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", albumList2: { album: [] } },
            });
          }
          if (url.includes("/rest/getSongsByGenre.view") || url.includes("/rest/search3.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", searchResult3: { song: [] } },
            });
          }
          if (url.includes("/rest/getRandomSongs.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", randomSongs: { song: [] } },
            });
          }
          if (url.includes("/rest/getPlaylists.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", playlists: { playlist: [] } },
            });
          }
          if (url.includes("/rest/getArtists.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", artists: { index: [] } },
            });
          }
          return jsonResponse({ "subsonic-response": { status: "ok" } });
        })
      );

      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.getState().setSleepTimer(15);
      await useEmifyStore.getState().createJamSession(false);
      expect(useEmifyStore.getState().jamSession).not.toBeNull();
      expect(useEmifyStore.getState().sleepTimerEndsAt).not.toBeNull();

      const ok = await useEmifyStore.getState().login({
        navidromeUrl: "https://music.example.com",
        username: "alice",
        password: "secret",
        companionUrl: "",
        demoMode: false,
      });

      expect(ok).toBe(true);
      expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
      expect(useEmifyStore.getState().jamSession).toBeNull();
      expect(useEmifyStore.getState().jamRole).toBe("none");
      expect(useEmifyStore.getState().sleepTimerEndsAt).toBeNull();
    });

    it("adds tracks to Jam queue from ContextMenu when an active Jam allows adding", async () => {
      const user = userEvent.setup();
      useEmifyStore.getState().enterDemoMode();
      await useEmifyStore.getState().createJamSession(false);

      const onClose = vi.fn();
      render(
        createElement(ContextMenu, {
          state: { x: 20, y: 20, tracks: [DEMO_TRACKS[0]] },
          onClose,
        })
      );

      const item = screen.getByRole("menuitem", { name: /Add to Jam Queue/i });
      await user.click(item);
      expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(1);
      expect(useEmifyStore.getState().jamSession?.queue[0].title).toBe(
        DEMO_TRACKS[0].title
      );
      expect(onClose).toHaveBeenCalled();
    });
  });

  // ─── Suite 7: Tier 5 Adversarial Jam & Realtime Hardening ──────────────────

  describe("7. Tier 5 Adversarial Jam & Realtime Hardening", () => {
    it("T5-CJ-01: Search effect does not re-fire on jam_state_sync and preserves active rate_limited jamError", async () => {
      const user = userEvent.setup();
      let searchCallCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/api/v1/jam/EMIFY-STORM/search")) {
            searchCallCount += 1;
            return jsonResponse({
              roomCode: "EMIFY-STORM",
              tracks: [
                {
                  trackId: "trk-v1",
                  title: "Violet Pulse",
                  artist: "Kavinsky",
                  album: "OutRun",
                  durationSec: 195,
                },
              ],
            });
          }
          return jsonResponse({ error: "not found" }, 404);
        })
      );

      const session = makeSampleJam({ roomCode: "EMIFY-STORM" });
      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-STORM",
        jamRoomCode: "EMIFY-STORM",
        jamRole: "guest",
        jamParticipantToken: "ptok-storm",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: session,
      });

      render(createElement(JamGuestView));
      const searchInput = screen.getByPlaceholderText(/Search tracks/i);
      await user.type(searchInput, "Violet");

      await waitFor(() => {
        expect(screen.getByText("Violet Pulse")).toBeInTheDocument();
      });
      const countAfterSearch = searchCallCount;
      expect(countAfterSearch).toBeGreaterThanOrEqual(1);

      // Emit 5 consecutive jam_state_sync frames -> must NOT re-trigger search
      for (let i = 0; i < 5; i++) {
        act(() => {
          useEmifyStore.getState().handleRealtimeMessage({
            type: "jam_state_sync",
            serverTsMs: Date.now() + i,
            session: makeSampleJam({
              roomCode: "EMIFY-STORM",
              positionMs: i * 1000,
            }),
          });
        });
      }
      expect(searchCallCount).toBe(countAfterSearch);

      // Emit WS rate_limited error -> subsequent jam_state_sync must NOT wipe jamError
      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "error",
          code: "rate_limited",
          message: "Too many Jam commands; slow down",
        });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Too many Jam commands; slow down"
      );

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "jam_state_sync",
          serverTsMs: Date.now() + 100,
          session: makeSampleJam({ roomCode: "EMIFY-STORM", positionMs: 9000 }),
        });
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Too many Jam commands; slow down"
      );
      expect(searchCallCount).toBe(countAfterSearch);
    });

    it("T5-CJ-02: pendingJamAddItemIds isolation prevents unrelated vote rate_limited error from rolling back queued track", async () => {
      vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
      const session = makeSampleJam({
        roomCode: "EMIFY-ISO",
        queue: [
          {
            itemId: "existing-1",
            trackId: "trk-0",
            title: "Existing Track",
            artist: "Artist",
            album: "Album",
            durationSec: 200,
            addedBy: "alice",
            votes: 0,
            voterIds: [],
          },
        ],
      });

      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-ISO",
        jamRoomCode: "EMIFY-ISO",
        jamRole: "guest",
        jamParticipantToken: "ptok-iso",
        serverConfig: {
          navidromeUrl: "",
          username: "",
          password: "",
          companionUrl: "http://localhost:4534",
          demoMode: false,
        },
        jamSession: session,
      });

      useEmifyStore.getState().connectRealtime();
      MockWebSocket.instances[0].triggerOpen();
      MockWebSocket.instances[0].triggerMessage({
        type: "auth_ack",
        ok: true,
        deviceId: useEmifyStore.getState().localDeviceId,
        role: "jam_guest",
        serverTsMs: Date.now(),
      });

      // 1. Optimistic jamAddToQueue("trk-1")
      useEmifyStore.getState().jamAddToQueue({
        ...DEMO_TRACKS[0],
        id: "trk-1",
        title: "Optimistic Song",
      });
      expect(useEmifyStore.getState().jamSession?.queue).toHaveLength(2);

      // 2. Trigger jamVoteTrack -> receives WS rate_limited error
      useEmifyStore.getState().jamVoteTrack("existing-1");
      useEmifyStore.getState().handleRealtimeMessage({
        type: "error",
        code: "rate_limited",
        message: "Too many Jam commands; slow down",
      });

      // Optimistic trk-1 must remain in queue (NOT popped by unrelated vote error)
      const q = useEmifyStore.getState().jamSession?.queue ?? [];
      expect(q.some((item) => item.trackId === "trk-1")).toBe(true);
      expect(useEmifyStore.getState().jamError).toBe("Too many Jam commands; slow down");
    });

    it("T5-CJ-03: surfaces auth_failed wsError in JamGuestView instead of leaving guest stuck on Reconnecting", async () => {
      useEmifyStore.setState({
        sessionStatus: "guest_jam",
        guestJamCode: "EMIFY-AUTH",
        jamRoomCode: "EMIFY-AUTH",
        jamRole: "guest",
        wsStatus: "connecting",
        jamSession: makeSampleJam({ roomCode: "EMIFY-AUTH" }),
      });

      render(createElement(JamGuestView));
      expect(screen.getByText(/Reconnecting…/i)).toBeInTheDocument();

      act(() => {
        useEmifyStore.getState().handleRealtimeMessage({
          type: "error",
          code: "auth_failed",
          message: "Invite expired",
        });
      });

      expect(await screen.findByRole("alert")).toHaveTextContent("Invite expired");
      expect(screen.queryByText(/Reconnecting…/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Session Error/i)).toBeInTheDocument();
    });

    it("T5-CJ-04: RealtimeClient recovers clockOffsetMs after initial rtt === 0 pong sample", () => {
      vi.useFakeTimers();
      try {
        vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
        vi.setSystemTime(1_700_000_000_000);

        let latestOffset = 0;
        const client = new RealtimeClient();
        client.connect(
          {
            companionUrl: "http://localhost:4534",
            deviceId: "dev-ntp",
            deviceName: "NTP",
            platform: "Web",
            user: "alice",
            password: "secret",
          },
          {
            onClockOffset: (offsetMs) => {
              latestOffset = offsetMs;
            },
          }
        );

        const ws = MockWebSocket.instances[0];
        ws.triggerOpen();
        ws.triggerMessage({
          type: "auth_ack",
          ok: true,
          deviceId: "dev-ntp",
          role: "user",
          serverTsMs: 1_700_000_000_000,
        });

        // First pong has rtt === 0
        ws.triggerMessage({
          type: "pong",
          clientTsMs: 1_700_000_000_000,
          serverTsMs: 1_700_000_000_000,
        });
        expect(latestOffset).toBe(0);

        // Subsequent pong has rtt = 1ms (<= max(0, 1) * 1.25 = 1.25ms) and +250ms server skew
        vi.setSystemTime(1_700_000_005_001);
        ws.triggerMessage({
          type: "pong",
          clientTsMs: 1_700_000_005_000,
          serverTsMs: 1_700_000_005_251,
        });
        expect(latestOffset).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("T5-CJ-05: hydrateSession falls through to enterGuestJam on /jam/:code when remembered login fails", async () => {
      localStorage.setItem(
        REMEMBERED_STORAGE_KEY,
        JSON.stringify({
          navidromeUrl: "http://127.0.0.1:59999",
          username: "alice",
          password: "secret",
          companionUrl: "http://127.0.0.1:4534",
        })
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("Network unreachable");
        })
      );

      window.history.pushState({}, "", "/jam/EMIFY-ABCD?token=xyz");
      await useEmifyStore.getState().hydrateSession();

      const st = useEmifyStore.getState();
      expect(st.sessionStatus).toBe("guest_jam");
      expect(st.guestJamCode).toBe("EMIFY-ABCD");
      expect(st.guestJamToken).toBe("xyz");
    });
  });
});

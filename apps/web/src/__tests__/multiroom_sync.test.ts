import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioOutputPickerButton } from "../components/AudioOutputPopover";
import { PlayerBar } from "../components/PlayerBar";
import { audioEngine } from "../lib/audioEngine";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import { realtimeClient } from "../lib/realtimeClient";
import { SENDSPIN_PLUGIN_ID } from "../plugins/sendspinPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import type { RealtimeMessage, Track } from "../types/music";

const sampleTracks: Track[] = [
  {
    id: "trk-1",
    title: "Neon Pulse",
    artist: "Synth Wave",
    album: "Night Drive",
    durationSecs: 210,
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
  },
  {
    id: "trk-2",
    title: "Midnight Echo",
    artist: "Synth Wave",
    album: "Night Drive",
    durationSecs: 195,
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
  },
];

describe("v2.7.0-dev-4.4: 2-Tab AudioOutputPopover, Always-Independent Connect & Throttled WS Broadcasts", () => {
  beforeEach(() => {
    localStorage.clear();
    gamifyPluginRegistry.setPluginEnabled(SENDSPIN_PLUGIN_ID, false);
    useEmifyStore.getState().disconnectRealtime();
    useEmifyStore.setState({
      wsStatus: "connected",
      localDeviceId: "dev-local",
      localDeviceName: "My Laptop",
      connectIndependentMode: false,
      companionConnected: true,
      serverConfig: {
        navidromeUrl: "https://navidrome.example.com",
        username: "alice",
        password: "secret",
        companionUrl: "https://companion.example.com",
        demoMode: false,
      },
      devices: [
        {
          deviceId: "dev-local",
          name: "My Laptop",
          platform: "Linux",
          isActive: false,
          volume: 80,
          capabilities: ["playback", "volume", "queue"],
        },
        {
          deviceId: "dev-kitchen",
          name: "Kitchen Speaker",
          platform: "Android",
          isActive: true,
          volume: 70,
          capabilities: ["playback", "volume", "queue"],
        },
      ],
      remotePlaybackState: {
        sourceDeviceId: "dev-kitchen",
        activeDeviceId: "dev-kitchen",
        trackId: "trk-1",
        positionMs: 68_726,
        isPlaying: true,
        volume: 70,
        shuffle: false,
        repeatMode: "off",
        queueTrackIds: ["trk-1", "trk-2"],
        serverTsMs: Date.now(),
      },
      remoteDeviceSessions: {},
      ignoredRemoteSessionKeys: {},
      tracks: sampleTracks,
      currentTrack: sampleTracks[0],
      currentTime: 30,
      isPlaying: false,
      volume: 0.8,
      queue: sampleTracks,
      queueIndex: 0,
      clockOffsetMs: 0,
    });
  });

  afterEach(() => {
    useEmifyStore.getState().disconnectRealtime();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("AudioOutputPopover 2-Tab UI & SendSpin Gating", () => {
    it("renders only 2 clean tabs (Devices and Outputs & Cast), hides Multi-Room tab, and gates SendSpin when disabled", () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const transferSpy = vi.fn();
      useEmifyStore.setState({ transferPlayback: transferSpy });

      render(createElement(AudioOutputPickerButton));
      fireEvent.click(
        screen.getByRole("button", { name: /Audio output and connected devices/i })
      );

      // Exactly 2 tabs: Devices and Outputs & Cast (no Multi-Room tab)
      const tabs = screen.getAllByRole("tab");
      expect(tabs).toHaveLength(2);
      expect(screen.getByTestId("output-tab-devices")).toBeTruthy();
      expect(screen.getByTestId("output-tab-outputs")).toBeTruthy();
      expect(screen.queryByTestId("output-tab-multiroom")).toBeNull();
      expect(screen.queryByTestId("multiroom-groups-section")).toBeNull();

      // Default tab when Connect is online: Devices
      expect(screen.getByTestId("output-panel-devices")).toBeTruthy();
      expect(
        screen.getByTestId("output-tab-devices").getAttribute("aria-selected")
      ).toBe("true");

      // Remote device (dev-kitchen) is active -> Play on This Device button transfers playback cleanly
      const playHereBtn = screen.getByTestId("play-here-button");
      expect(playHereBtn).toBeTruthy();
      fireEvent.click(playHereBtn);
      expect(transferSpy).toHaveBeenCalledWith("dev-local");

      // Re-open and switch to Outputs & Cast tab -> Cast section visible, SendSpin gated when disabled
      fireEvent.click(
        screen.getByRole("button", { name: /Audio output and connected devices/i })
      );
      fireEvent.click(screen.getByTestId("output-tab-outputs"));
      expect(screen.getByTestId("output-panel-outputs")).toBeTruthy();
      expect(screen.getByTestId("cast-speakers-section")).toBeTruthy();
      expect(screen.queryByTestId("sendspin-speakers-section")).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("hides Play on This Device button when local device is already active", () => {
      useEmifyStore.setState({
        devices: [
          {
            deviceId: "dev-local",
            name: "My Laptop",
            platform: "Linux",
            isActive: true,
            volume: 80,
            capabilities: ["playback", "volume", "queue"],
          },
          {
            deviceId: "dev-kitchen",
            name: "Kitchen Speaker",
            platform: "Android",
            isActive: false,
            volume: 70,
            capabilities: ["playback", "volume", "queue"],
          },
        ],
        remotePlaybackState: {
          sourceDeviceId: "dev-local",
          activeDeviceId: "dev-local",
          trackId: "trk-1",
          positionMs: 10_000,
          isPlaying: true,
          volume: 80,
          shuffle: false,
          repeatMode: "off",
          queueTrackIds: ["trk-1"],
          serverTsMs: Date.now(),
        },
      });

      render(createElement(AudioOutputPickerButton));
      fireEvent.click(
        screen.getByRole("button", { name: /Audio output and connected devices/i })
      );

      expect(screen.getByTestId("output-panel-devices")).toBeTruthy();
      expect(screen.queryByTestId("play-here-button")).toBeNull();
    });
  });

  describe("Always-Independent Connect, Listening On Banner & Copy Queue Here / Ignore", () => {
    it("defaults connectIndependentMode to true and never auto-pauses on remote playback_transfer", () => {
      localStorage.clear();
      expect(useEmifyStore.getInitialState().connectIndependentMode).toBe(true);

      const pauseSpy = vi
        .spyOn(audioEngine, "pause")
        .mockImplementation(() => {});

      useEmifyStore.setState({
        wsStatus: "connected",
        connectIndependentMode: true,
        localDeviceId: "dev-local",
        currentTrack: sampleTracks[0],
        currentTime: 10,
        isPlaying: true,
      });

      useEmifyStore.getState().handleRealtimeMessage({
        type: "playback_transfer",
        fromDeviceId: "dev-kitchen",
        targetDeviceId: "dev-bedroom",
        trackId: "trk-1",
        positionMs: 12_000,
        isPlaying: true,
        queueTrackIds: ["trk-1"],
      } as unknown as RealtimeMessage);

      expect(pauseSpy).not.toHaveBeenCalled();
      expect(useEmifyStore.getState().isPlaying).toBe(true);
    });

    it("prioritizes first-playing remote device in Listening On banner and supports Copy Queue Here (without hijacking) + Ignore", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const sendSpy = vi.spyOn(realtimeClient, "send").mockReturnValue(true);
      const playTrackSpy = vi.fn();

      useEmifyStore.setState({
        wsStatus: "connected",
        connectIndependentMode: true,
        localDeviceId: "dev-local",
        localDeviceName: "My Laptop",
        currentTrack: sampleTracks[0],
        isPlaying: false,
        playTrack: playTrackSpy,
        devices: [
          {
            deviceId: "dev-local",
            name: "My Laptop",
            platform: "Linux",
            isActive: false,
            volume: 80,
          },
          {
            deviceId: "dev-kitchen",
            name: "Kitchen Speaker",
            platform: "Android",
            isActive: false,
            volume: 70,
          },
          {
            deviceId: "dev-office",
            name: "Office Desktop",
            platform: "Windows",
            isActive: false,
            volume: 65,
          },
        ],
        remoteDeviceSessions: {},
        ignoredRemoteSessionKeys: {},
      });

      const handleMsg = useEmifyStore.getState().handleRealtimeMessage;

      // Device A (Kitchen Speaker) starts playing first at t=0
      handleMsg({
        type: "playback_state",
        sourceDeviceId: "dev-kitchen",
        activeDeviceId: "dev-kitchen",
        trackId: "trk-2",
        title: "Midnight Echo",
        artist: "Synth Wave",
        album: "Night Drive",
        durationSec: 195,
        positionMs: 25_000,
        isPlaying: true,
        volume: 70,
        shuffle: false,
        repeatMode: "off",
        queueTrackIds: ["trk-1", "trk-2"],
        serverTsMs: Date.now(),
      } as RealtimeMessage);

      // Device B (Office Desktop) starts playing later at t=+5s
      vi.advanceTimersByTime(5_000);
      handleMsg({
        type: "playback_state",
        sourceDeviceId: "dev-office",
        activeDeviceId: "dev-office",
        trackId: "trk-1",
        title: "Neon Pulse",
        artist: "Synth Wave",
        album: "Night Drive",
        durationSec: 210,
        positionMs: 10_000,
        isPlaying: true,
        volume: 65,
        shuffle: false,
        repeatMode: "off",
        queueTrackIds: ["trk-1"],
        serverTsMs: Date.now(),
      } as RealtimeMessage);

      // Device B heartbeats again at t=+7s -> banner MUST stay on Kitchen Speaker (first-playing!)
      vi.advanceTimersByTime(2_000);
      handleMsg({
        type: "playback_state",
        sourceDeviceId: "dev-office",
        activeDeviceId: "dev-office",
        trackId: "trk-1",
        positionMs: 12_000,
        isPlaying: true,
        volume: 65,
        shuffle: false,
        repeatMode: "off",
        queueTrackIds: ["trk-1"],
        serverTsMs: Date.now(),
      } as RealtimeMessage);

      vi.useRealTimers();
      render(createElement(PlayerBar));

      const banner = screen.getByTestId("listening-on-banner");
      expect(banner.textContent).toContain("Listening on");
      expect(banner.textContent).toContain("Kitchen Speaker");
      expect(banner.textContent).not.toContain("Play Here");

      // Click "Copy Queue Here" -> clones Kitchen Speaker's queue/track/pos locally WITHOUT sending playback_transfer!
      fireEvent.click(screen.getByTestId("copy-queue-here-button"));
      await waitFor(() => {
        expect(playTrackSpy).toHaveBeenCalledWith(
          sampleTracks[1],
          sampleTracks,
          1,
          false,
          false,
          expect.any(Number)
        );
      });
      const transferCalls = sendSpy.mock.calls
        .map((c) => c[0] as unknown as Record<string, unknown>)
        .filter((m) => m.type === "playback_transfer");
      expect(transferCalls).toHaveLength(0);

      // Click Ignore (×) on Kitchen Speaker -> dismisses Kitchen Speaker and cleanly falls back to Office Desktop
      fireEvent.click(screen.getByTestId("ignore-remote-banner-button"));
      expect(screen.getByTestId("listening-on-banner").textContent).toContain(
        "Office Desktop"
      );

      // Click Ignore (×) on Office Desktop -> banner disappears cleanly
      fireEvent.click(screen.getByTestId("ignore-remote-banner-button"));
      expect(screen.queryByTestId("listening-on-banner")).toBeNull();
    });
  });

  describe("WebSocket Rate-Limit Protection: Throttled broadcastPlaybackState", () => {
    it("throttles rapid identical playback_state broadcasts to >=1500ms while immediately flushing trackId or isPlaying changes", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const sendSpy = vi.spyOn(realtimeClient, "send").mockReturnValue(true);

      useEmifyStore.setState({
        wsStatus: "connected",
        connectIndependentMode: true,
        localDeviceId: "dev-local",
        currentTrack: sampleTracks[0],
        currentTime: 10,
        isPlaying: true,
      });

      const broadcast = () => useEmifyStore.getState().broadcastPlaybackState();

      // 1. First broadcast goes through immediately
      broadcast();
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // 2. Rapid bursts within 1500ms with same trackId + isPlaying are throttled (prevents "Too many WebSocket messages")
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(100);
        useEmifyStore.setState({ currentTime: 10 + (i + 1) * 0.1 });
        broadcast();
      }
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // 3. Once >= 1500ms has elapsed, the next broadcast goes through
      vi.advanceTimersByTime(500);
      broadcast();
      expect(sendSpy).toHaveBeenCalledTimes(2);

      // 4. Changing isPlaying flushes immediately even inside the 1500ms window
      vi.advanceTimersByTime(200);
      useEmifyStore.setState({ isPlaying: false });
      broadcast();
      expect(sendSpy).toHaveBeenCalledTimes(3);

      // 5. Changing trackId flushes immediately even inside the 1500ms window
      vi.advanceTimersByTime(200);
      useEmifyStore.setState({ currentTrack: sampleTracks[1] });
      broadcast();
      expect(sendSpy).toHaveBeenCalledTimes(4);
    });
  });
});

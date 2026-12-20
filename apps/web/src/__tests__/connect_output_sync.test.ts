import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeDefaultDeviceName,
  resolveLocalDeviceName,
  saveCustomDeviceName,
} from "../lib/deviceIdentity";
import { realtimeClient } from "../lib/realtimeClient";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function sampleTrack(id = "trk-1"): Track {
  return {
    id,
    title: "Midnight Groove",
    artist: "Synth Master",
    album: "Neon Nights",
    durationSecs: 210,
    starred: false,
    palette: ["#1e1b4b", "#312e81", "#0f172a"],
    source: "navidrome",
    streamUrl: `https://navidrome.local/rest/stream?id=${id}`,
  };
}

describe("Gamify v2.0.0 Unified Connect Output, Device Identity & Independent Mode", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useEmifyStore.setState({
      wsStatus: "connected",
      localDeviceId: "dev-local",
      localDeviceName: "Desktop · arch-pc",
      connectIndependentMode: false,
      jamSession: null,
      tracks: [sampleTrack("trk-1"), sampleTrack("trk-2")],
      queue: [sampleTrack("trk-1"), sampleTrack("trk-2")],
      currentTrack: sampleTrack("trk-1"),
      isPlaying: false,
      currentTime: 30,
      duration: 210,
      devices: [
        {
          deviceId: "dev-local",
          id: "dev-local",
          name: "Desktop · arch-pc",
          platform: "Linux",
          isActive: false,
          active: false,
          volume: 80,
          lastSeen: Date.now(),
          capabilities: [],
        },
        {
          deviceId: "dev-phone",
          id: "dev-phone",
          name: "Mobile · Pixel 9",
          platform: "Android",
          isActive: true,
          active: true,
          volume: 75,
          lastSeen: Date.now(),
          capabilities: [],
        },
      ],
      remotePlaybackState: {
        sourceDeviceId: "dev-phone",
        activeDeviceId: "dev-phone",
        trackId: "trk-2",
        title: "Midnight Groove",
        artist: "Synth Master",
        album: "Neon Nights",
        durationSec: 210,
        positionMs: 45_000,
        isPlaying: true,
        volume: 75,
        shuffle: false,
        repeatMode: "off",
        queueTrackIds: ["trk-1", "trk-2"],
        serverTsMs: Date.now(),
      },
    });
  });

  it("computes instance name and persists custom device renames", () => {
    const def = computeDefaultDeviceName();
    expect(def.length).toBeGreaterThan(2);

    saveCustomDeviceName("Living Room PC");
    expect(resolveLocalDeviceName()).toBe("Living Room PC");

    useEmifyStore.getState().setLocalDeviceName("Studio Rig");
    expect(useEmifyStore.getState().localDeviceName).toBe("Studio Rig");
    expect(
      useEmifyStore.getState().devices.find((d) => d.deviceId === "dev-local")?.name
    ).toBe("Studio Rig");
  });

  it("routes PlayerBar controls to the active remote device when synced", () => {
    const sendSpy = vi.spyOn(realtimeClient, "send").mockImplementation(() => true);

    const store = useEmifyStore.getState();
    store.togglePlay();
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "remote_command",
        targetDeviceId: "dev-phone",
        command: "toggle",
      })
    );

    store.nextTrack();
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "remote_command",
        targetDeviceId: "dev-phone",
        command: "next",
      })
    );

    store.seek(90);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "remote_command",
        targetDeviceId: "dev-phone",
        command: "seek",
        positionMs: 90_000,
      })
    );

    store.setVolume(0.5);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "remote_command",
        targetDeviceId: "dev-phone",
        command: "set_volume",
        volume: 50,
      })
    );

    store.playTrack(sampleTrack("trk-2"));
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "remote_command",
        targetDeviceId: "dev-phone",
        command: "play_track",
        trackId: "trk-2",
      })
    );

    sendSpy.mockRestore();
  });

  it("allows simultaneous multi-device playback when Independent Mode is enabled", () => {
    const sendSpy = vi.spyOn(realtimeClient, "send").mockImplementation(() => true);

    useEmifyStore.getState().setConnectIndependentMode(true);
    expect(useEmifyStore.getState().connectIndependentMode).toBe(true);
    expect(useEmifyStore.getState().remotePlaybackState).toBeNull();

    // Incoming remote transfer/commands must be ignored in Independent Mode
    useEmifyStore.getState().handleRealtimeMessage({
      type: "remote_command",
      targetDeviceId: "dev-local",
      command: "pause",
    });
    useEmifyStore.getState().handleRealtimeMessage({
      type: "playback_state",
      sourceDeviceId: "dev-phone",
      activeDeviceId: "dev-phone",
      trackId: "trk-2",
      title: "Other Song",
      artist: "Other",
      album: "Other",
      durationSec: 180,
      positionMs: 1000,
      isPlaying: true,
      volume: 80,
      shuffle: false,
      repeatMode: "off",
      queueTrackIds: [],
      serverTsMs: Date.now(),
    });
    expect(useEmifyStore.getState().remotePlaybackState).toBeNull();

    // Local togglePlay should NOT send a remote_command to dev-phone
    useEmifyStore.getState().togglePlay();
    expect(sendSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "remote_command", targetDeviceId: "dev-phone" })
    );

    sendSpy.mockRestore();
  });

  it("never hijacks local playback for offline/stale remote devices and recovers unloaded resume tracks", () => {
    const sendSpy = vi.spyOn(realtimeClient, "send").mockImplementation(() => true);

    // Remote device disappears from device_list -> remotePlaybackState clears immediately
    useEmifyStore.getState().handleRealtimeMessage({
      type: "device_list",
      devices: [
        {
          deviceId: "dev-local",
          name: "Mobile · Pixel 9",
          platform: "Android",
          isActive: false,
          volume: 80,
          lastSeen: Date.now(),
          capabilities: [],
        },
      ],
    });
    expect(useEmifyStore.getState().remotePlaybackState).toBeNull();

    // Pressing play on a restored track whose deck isn't loaded yet must start local playback, never remote_command
    useEmifyStore.setState({ isPlaying: false, currentTime: 42 });
    useEmifyStore.getState().togglePlay();
    expect(sendSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "remote_command" })
    );
    expect(useEmifyStore.getState().currentTrack?.id).toBe("trk-1");

    sendSpy.mockRestore();
  });
});

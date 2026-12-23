import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  Cast,
  Check,
  Globe,
  Headphones,
  Laptop,
  Lock,
  Monitor,
  Pencil,
  Radio,
  RefreshCw,
  Smartphone,
  Speaker,
  Square,
  Unplug,
  Wifi,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { audioEngine, DualDeckAudioEngine } from "../lib/audioEngine";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import {
  autoSwitchDspForOutput,
  buildOutputDspProfileFromEq,
  getOutputDspProfilesVersion,
  loadOutputDspProfiles,
  normalizeOutputProfileKey,
  removeOutputDspProfile,
  resolveActiveOutputDescriptor,
  saveOutputDspProfile,
  setActiveBoundOutputKey,
  subscribeOutputDspProfiles,
} from "../store/slices/audioSlice";
import {
  fetchSendSpinDevices,
  pairSendSpinDevice,
  routeStreamToSendSpin,
  SENDSPIN_PLUGIN_ID,
  type SendSpinDevice,
} from "../plugins/sendspinPlugin";
import { companionAuthHeaders } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { CastProtocol, DevicePlatform } from "../types/music";

type PopoverTab = "devices" | "outputs";

function DevicePlatformIcon({
  platform,
  className = "h-3.5 w-3.5",
}: {
  platform?: DevicePlatform;
  className?: string;
}) {
  if (platform === "Android") return <Smartphone className={className} />;
  if (platform === "Windows") return <Monitor className={className} />;
  if (platform === "Linux") return <Laptop className={className} />;
  if (platform === "Chromecast" || platform === "DLNA")
    return <Wifi className={className} />;
  return <Globe className={className} />;
}

function castProtocolMeta(protocol: CastProtocol): {
  label: string;
  badgeClass: string;
} {
  if (protocol === "chromecast") {
    return {
      label: "Cast",
      badgeClass: "border-sky-400/35 bg-sky-500/15 text-sky-300",
    };
  }
  if (protocol === "sonos") {
    return {
      label: "Sonos",
      badgeClass: "border-amber-400/35 bg-amber-500/15 text-amber-300",
    };
  }
  if (protocol === "airplay") {
    return {
      label: "AirPlay",
      badgeClass: "border-fuchsia-400/35 bg-fuchsia-500/15 text-fuchsia-300",
    };
  }
  return {
    label: "DLNA",
    badgeClass: "border-emerald-400/35 bg-emerald-500/15 text-emerald-300",
  };
}

export function AudioOutputPickerButton() {
  const sinkIdSupported = DualDeckAudioEngine.isOutputDeviceSelectionSupported();
  const audioOutputDeviceId = useEmifyStore((s) => s.audioOutputDeviceId);
  const setAudioOutputDeviceId = useEmifyStore((s) => s.setAudioOutputDeviceId);

  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const localDeviceName = useEmifyStore((s) => s.localDeviceName);
  const setLocalDeviceName = useEmifyStore((s) => s.setLocalDeviceName);
  const connectIndependentMode = useEmifyStore((s) => s.connectIndependentMode);
  const setConnectIndependentMode = useEmifyStore(
    (s) => s.setConnectIndependentMode
  );
  const connectDevices = useEmifyStore((s) => s.devices);
  const remotePlaybackState = useEmifyStore((s) => s.remotePlaybackState);
  const transferPlayback = useEmifyStore((s) => s.transferPlayback);
  const castTargets = useEmifyStore((s) => s.castTargets);
  const activeCastTargetId = useEmifyStore((s) => s.activeCastTargetId);
  const castScanning = useEmifyStore((s) => s.castScanning);
  const scanCastTargets = useEmifyStore((s) => s.scanCastTargets);
  const castToTarget = useEmifyStore((s) => s.castToTarget);
  const castControl = useEmifyStore((s) => s.castControl);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const eqSettings = useEmifyStore((s) => s.eqSettings);
  const updateEqSettings = useEmifyStore((s) => s.updateEqSettings);

  const outputProfilesVersion = useSyncExternalStore(
    subscribeOutputDspProfiles,
    getOutputDspProfilesVersion,
    getOutputDspProfilesVersion
  );
  const outputDspProfiles =
    !IS_GAMIFY_LITE && outputProfilesVersion >= 0 ? loadOutputDspProfiles() : {};

  const pluginVersion = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion(),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const sendSpinEnabled =
    pluginVersion >= 0 &&
    gamifyPluginRegistry.isPluginEnabled(SENDSPIN_PLUGIN_ID);
  const companionBase =
    serverConfig.companionUrl?.trim().replace(/\/+$/, "") || "";

  const resolveDefaultTab = (): PopoverTab =>
    wsStatus === "connected" || connectDevices.length > 0
      ? "devices"
      : "outputs";

  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<PopoverTab>(resolveDefaultTab);
  const [loading, setLoading] = useState(false);
  const [devices, setDevices] = useState<
    Array<{ deviceId: string; label: string }>
  >([]);
  const [sendSpinDevices, setSendSpinDevices] = useState<SendSpinDevice[]>([]);
  const [sendSpinLoading, setSendSpinLoading] = useState(false);
  const [sendSpinBusyId, setSendSpinBusyId] = useState<string | null>(null);
  const [activeSendSpinId, setActiveSendSpinId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(localDeviceName);
  const [coords, setCoords] = useState<{ bottom: number; right: number }>({
    bottom: 88,
    right: 16,
  });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraftName(localDeviceName);
  }, [localDeviceName]);

  const loadDevices = async (requestPermission = false) => {
    if (!sinkIdSupported) return;
    setLoading(true);
    try {
      const list = await DualDeckAudioEngine.listAudioOutputDevices(
        requestPermission
      );
      setDevices(list);
    } finally {
      setLoading(false);
    }
  };

  const loadSendSpinDevices = async () => {
    if (!sendSpinEnabled || !companionConnected || !companionBase) return;
    setSendSpinLoading(true);
    try {
      const res = await fetchSendSpinDevices(
        companionBase,
        companionAuthHeaders(serverConfig)
      );
      setSendSpinDevices(res.enabled ? res.devices : []);
    } finally {
      setSendSpinLoading(false);
    }
  };

  useEffect(() => {
    if (!open || !sendSpinEnabled || !companionConnected || !companionBase)
      return;
    void loadSendSpinDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sendSpinEnabled, companionConnected, companionBase]);

  const handlePairSendSpin = async (device: SendSpinDevice) => {
    if (!sendSpinEnabled || !companionConnected || !companionBase) return;
    setSendSpinBusyId(device.id);
    try {
      const res = await pairSendSpinDevice(
        companionBase,
        companionAuthHeaders(serverConfig),
        { deviceId: device.id, deviceName: device.name }
      );
      if (res.ok) {
        notify(`Paired with ${device.name}`, { tone: "success" });
        setSendSpinDevices((prev) =>
          prev.map((d) => (d.id === device.id ? { ...d, paired: true } : d))
        );
      } else {
        notify(res.error || `Failed to pair ${device.name}`, {
          tone: "warning",
        });
      }
    } finally {
      setSendSpinBusyId(null);
    }
  };

  const handleSelectSendSpin = async (device: SendSpinDevice) => {
    if (!sendSpinEnabled || !companionConnected || !companionBase) return;
    if (!currentTrack?.streamUrl) {
      notify("No streamable track URL to route to SendSpin.", {
        tone: "warning",
      });
      return;
    }
    setSendSpinBusyId(device.id);
    try {
      const res = await routeStreamToSendSpin(
        companionBase,
        companionAuthHeaders(serverConfig),
        {
          deviceId: device.id,
          trackId: currentTrack.id,
          trackUrl: currentTrack.streamUrl,
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album,
          positionMs: Math.max(0, Math.round(currentTime * 1000)),
          state: isPlaying ? "playing" : "paused",
        }
      );
      if (res.ok) {
        setActiveSendSpinId(device.id);
        notify(`Routing audio to ${device.name}`, { tone: "success" });
      } else {
        notify(res.error || `Could not route to ${device.name}`, {
          tone: "warning",
        });
      }
    } finally {
      setSendSpinBusyId(null);
    }
  };

  const updatePosition = () => {
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) return;
    setCoords({
      bottom: Math.max(12, window.innerHeight - rect.top + 10),
      right: Math.max(12, window.innerWidth - rect.right),
    });
  };

  useEffect(() => {
    if (!open) return;
    updatePosition();
    if (sinkIdSupported) {
      void loadDevices(false);
    }
    const onDeviceChange = () => void loadDevices(false);
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        btnRef.current &&
        !btnRef.current.contains(target)
      ) {
        setOpen(false);
        setEditingName(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setEditingName(false);
      }
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      navigator.mediaDevices?.removeEventListener?.(
        "devicechange",
        onDeviceChange
      );
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, sinkIdSupported]);

  const activeConnectDevice = connectDevices.find(
    (d) => d.isActive ?? d.active
  );
  const activeConnectId = activeConnectDevice
    ? (activeConnectDevice.deviceId ?? activeConnectDevice.id)
    : remotePlaybackState?.activeDeviceId;
  const isPlayingRemotely =
    wsStatus === "connected" &&
    !connectIndependentMode &&
    Boolean(activeConnectId && activeConnectId !== localDeviceId);

  const otherDevices = connectDevices.filter(
    (d) => (d.deviceId ?? d.id) !== localDeviceId
  );
  const localEntry = connectDevices.find(
    (d) => (d.deviceId ?? d.id) === localDeviceId
  );

  const isCustomDevice = Boolean(
    audioOutputDeviceId && audioOutputDeviceId !== "default"
  );
  const needsUnlock =
    sinkIdSupported &&
    devices.length <= 1 &&
    (devices.length === 0 ||
      devices[0].label === "System Default Output" ||
      !devices[0].deviceId);

  const resolveLocalSpeakerProfileKey = (deviceId: string, label: string): string => {
    const cleanLabel = label.replace(/\s*\(Default\)\s*$/i, "").trim();
    const nativeDacActive =
      Boolean(audioEngine.getDspSnapshot().nativeOutputDeviceName) ||
      (audioEngine.isNativeAudioAvailable() && audioEngine.isNativeAudioEnabled());
    if (nativeDacActive && cleanLabel && cleanLabel !== "System Default Output") {
      const dacKey = normalizeOutputProfileKey("dac", cleanLabel);
      const sinkKey = normalizeOutputProfileKey("sink", deviceId || "default");
      if (outputDspProfiles[dacKey] || !outputDspProfiles[sinkKey]) {
        return dacKey;
      }
      return sinkKey;
    }
    const sinkKey = normalizeOutputProfileKey("sink", deviceId || "default");
    if (!outputDspProfiles[sinkKey] && cleanLabel && cleanLabel !== "System Default Output") {
      const dacKey = normalizeOutputProfileKey("dac", cleanLabel);
      if (outputDspProfiles[dacKey]) return dacKey;
    }
    return sinkKey;
  };

  const handleSelectLocalSpeaker = async (deviceId: string, label: string) => {
    setAudioOutputDeviceId(deviceId);
    const res = await audioEngine.setAudioOutputDevice(deviceId);
    if (res.ok) {
      if (!IS_GAMIFY_LITE) {
        const key = resolveLocalSpeakerProfileKey(deviceId, label);
        const switched = autoSwitchDspForOutput(key, eqSettings, updateEqSettings);
        if (switched) {
          notify(`Audio output: ${label} · Auto-applied DSP "${switched.preset}"`, {
            tone: "success",
          });
          setOpen(false);
          return;
        }
      }
      notify(`Audio output: ${label}`, { tone: "success" });
      setOpen(false);
    } else {
      notify(`Could not switch output: ${res.error || "Unsupported device"}`, {
        tone: "warning",
      });
    }
  };

  const activeSinkLabel =
    devices.find((d) => d.deviceId === audioOutputDeviceId)?.label ||
    (isCustomDevice ? audioOutputDeviceId : "System Default Output");
  const activeCastTarget = castTargets.find((t) => t.targetId === activeCastTargetId);
  const activeOutputDescriptor = resolveActiveOutputDescriptor({
    sinkId: audioOutputDeviceId || "default",
    sinkLabel: activeSinkLabel,
    nativeOutputDeviceName: audioEngine.getDspSnapshot().nativeOutputDeviceName,
    activeCastTargetId,
    activeCastTargetName: activeCastTarget?.name ?? null,
  });
  const activeOutputBoundProfile = outputDspProfiles[activeOutputDescriptor.key] ?? null;

  const handleToggleBindCurrentOutput = () => {
    if (IS_GAMIFY_LITE) return;
    if (activeOutputBoundProfile) {
      removeOutputDspProfile(activeOutputDescriptor.key);
      notify(`Unbound DSP profile from ${activeOutputDescriptor.label}`, { tone: "default" });
    } else {
      const profile = buildOutputDspProfileFromEq(
        activeOutputDescriptor.key,
        activeOutputDescriptor.label,
        eqSettings
      );
      saveOutputDspProfile(activeOutputDescriptor.key, profile);
      setActiveBoundOutputKey(activeOutputDescriptor.key);
      notify(`Bound "${profile.preset}" DSP to ${activeOutputDescriptor.label}`, {
        tone: "success",
      });
    }
  };

  const handleSelectConnectDevice = (targetId: string, name: string) => {
    transferPlayback(targetId);
    notify(
      targetId === localDeviceId
        ? `Playing on this device (${name})`
        : `Transferred playback to ${name}`,
      { tone: "success" }
    );
    setOpen(false);
  };

  const handleSaveName = () => {
    setLocalDeviceName(draftName);
    setEditingName(false);
    notify(`Device renamed to "${draftName.trim() || localDeviceName}"`, {
      tone: "success",
    });
  };

  const tabItems: Array<{
    id: PopoverTab;
    label: string;
    testId: string;
    badge?: string;
  }> = [
    {
      id: "devices",
      label: "Devices",
      testId: "output-tab-devices",
      badge:
        wsStatus === "connected" && connectDevices.length > 1
          ? String(connectDevices.length)
          : undefined,
    },
    {
      id: "outputs",
      label: "Outputs & Cast",
      testId: "output-tab-outputs",
      badge:
        castTargets.length > 0 ? String(castTargets.length) : undefined,
    },
  ];

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Output & Connected Devices"
            style={{ bottom: `${coords.bottom}px`, right: `${coords.right}px` }}
            className="fixed z-[9999] flex w-[min(22rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-2xl border border-white/[0.14] bg-[#101118]/97 shadow-2xl shadow-black/90 backdrop-blur-2xl"
          >
            {/* Segmented 2-Tab Header */}
            <div className="border-b border-white/[0.08] p-2">
              <div
                role="tablist"
                aria-label="Audio output sections"
                className="grid grid-cols-2 gap-1 rounded-xl bg-white/[0.04] p-1"
              >
                {tabItems.map((tab) => {
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      data-testid={tab.testId}
                      aria-selected={isActive}
                      onClick={() => setActiveTab(tab.id)}
                      className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold transition ${
                        isActive
                          ? "bg-violet-500/25 text-white shadow-sm ring-1 ring-violet-400/35"
                          : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                      }`}
                    >
                      <span className="truncate">{tab.label}</span>
                      {tab.badge && (
                        <span
                          className={`rounded-full px-1 text-[9px] font-bold tabular-nums ${
                            isActive
                              ? "bg-violet-400/30 text-violet-100"
                              : "bg-white/[0.08] text-zinc-300"
                          }`}
                        >
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Active Tab Body */}
            <div className="max-h-[min(68dvh,420px)] overflow-y-auto p-3">
              {/* TAB 1: DEVICES */}
              {activeTab === "devices" && (
                <div
                  role="tabpanel"
                  aria-label="Devices"
                  data-testid="output-panel-devices"
                >
                  <div className="mb-2 flex items-center justify-between px-1">
                    <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                      <Speaker className="h-3.5 w-3.5" />
                      Gamify Connect
                    </div>
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${
                        connectIndependentMode
                          ? "bg-amber-500/20 text-amber-300"
                          : wsStatus === "connected"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-white/[0.06] text-zinc-400"
                      }`}
                    >
                      {connectIndependentMode
                        ? "Independent"
                        : wsStatus === "connected"
                          ? `${connectDevices.length || 1} Online`
                          : "Local Only"}
                    </span>
                  </div>

                  {/* Transfer playback back to this device when synced & playing remotely */}
                  {isPlayingRemotely && (
                    <button
                      type="button"
                      data-testid="play-here-button"
                      onClick={() =>
                        handleSelectConnectDevice(localDeviceId, localDeviceName)
                      }
                      className="mb-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 active:scale-[0.99]"
                    >
                      <Speaker className="h-3.5 w-3.5" />
                      <span>Play on This Device</span>
                    </button>
                  )}

                  <div className="space-y-1">
                    {/* This Device Row (with inline rename) */}
                    <div
                      className={`rounded-xl border px-2.5 py-2 transition ${
                        !isPlayingRemotely
                          ? "border-emerald-400/30 bg-emerald-500/15 text-white"
                          : "border-white/[0.06] bg-white/[0.03] text-zinc-200 hover:bg-white/[0.07]"
                      }`}
                    >
                      {editingName ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            handleSaveName();
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            type="text"
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            placeholder="Device name..."
                            maxLength={48}
                            autoFocus
                            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/40 px-2 py-1 text-xs text-white outline-none focus:border-violet-400"
                          />
                          <button
                            type="submit"
                            className="rounded-lg bg-violet-500 px-2 py-1 text-[10px] font-semibold text-white hover:bg-violet-400"
                          >
                            Save
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (isPlayingRemotely) {
                                handleSelectConnectDevice(
                                  localDeviceId,
                                  localDeviceName
                                );
                              }
                            }}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <DevicePlatformIcon
                              platform={localEntry?.platform}
                              className={`h-4 w-4 shrink-0 ${
                                !isPlayingRemotely
                                  ? "text-emerald-300"
                                  : "text-zinc-400"
                              }`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold">
                                {localDeviceName}
                              </div>
                              <div className="text-[10px] text-zinc-400">
                                {connectIndependentMode
                                  ? "This device · Playing independently"
                                  : !isPlayingRemotely
                                    ? "This device · Active"
                                    : "This device · Click to play here"}
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDraftName(localDeviceName);
                              setEditingName(true);
                            }}
                            title="Rename this device"
                            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Other Online Devices on Same Account */}
                    {wsStatus === "connected" &&
                      otherDevices.map((dev) => {
                        const devId = dev.deviceId ?? dev.id ?? "";
                        const isDevActive =
                          !connectIndependentMode && activeConnectId === devId;
                        return (
                          <button
                            key={devId}
                            type="button"
                            onClick={() =>
                              handleSelectConnectDevice(devId, dev.name)
                            }
                            className={`flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left text-xs transition ${
                              isDevActive
                                ? "border-emerald-400/35 bg-emerald-500/15 font-semibold text-white"
                                : "border-transparent text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <DevicePlatformIcon
                                platform={dev.platform}
                                className={`h-4 w-4 shrink-0 ${
                                  isDevActive
                                    ? "text-emerald-300"
                                    : "text-zinc-400"
                                }`}
                              />
                              <div className="min-w-0">
                                <div className="truncate">{dev.name}</div>
                                <div className="text-[10px] font-normal text-zinc-400">
                                  {dev.platform}
                                  {isDevActive
                                    ? " · Listening now"
                                    : " · Switch output"}
                                </div>
                              </div>
                            </div>
                            {isDevActive && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                            )}
                          </button>
                        );
                      })}
                  </div>

                  {/* Independent Multi-Device Playback Toggle */}
                  <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-2.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Unplug
                        className={`h-3.5 w-3.5 shrink-0 ${
                          connectIndependentMode
                            ? "text-amber-300"
                            : "text-zinc-400"
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-zinc-200">
                          Independent Playback
                        </div>
                        <div className="text-[9.5px] leading-tight text-zinc-400">
                          Listen on multiple devices (same account)
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="Independent playback mode"
                      aria-checked={connectIndependentMode}
                      onClick={() => {
                        const next = !connectIndependentMode;
                        setConnectIndependentMode(next);
                        notify(
                          next
                            ? "Independent mode ON — this device won't pause or sync with other devices"
                            : "Connect sync restored — devices stay in sync",
                          { tone: "default" }
                        );
                      }}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
                        connectIndependentMode ? "bg-amber-500" : "bg-zinc-700"
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                          connectIndependentMode
                            ? "translate-x-4.5"
                            : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 2: OUTPUTS & CAST */}
              {activeTab === "outputs" && (
                <div
                  role="tabpanel"
                  aria-label="Outputs & Cast"
                  data-testid="output-panel-outputs"
                  className="space-y-3"
                >
                  {/* Speakers & DACs (This Device) */}
                  {sinkIdSupported && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between px-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-violet-300">
                          <Headphones className="h-3.5 w-3.5" />
                          Speakers &amp; DACs (This Device)
                        </div>
                        <button
                          type="button"
                          onClick={() => void loadDevices(true)}
                          disabled={loading}
                          title="Detect all speakers & DACs"
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold text-zinc-300 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
                          />
                          {needsUnlock ? "Detect All" : "Refresh"}
                        </button>
                      </div>

                      <div className="max-h-40 space-y-0.5 overflow-y-auto">
                        <button
                          type="button"
                          onClick={() =>
                            void handleSelectLocalSpeaker(
                              "",
                              "System Default Output"
                            )
                          }
                          className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition ${
                            !isCustomDevice
                              ? "bg-violet-500/20 font-semibold text-white"
                              : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                          }`}
                        >
                          <span className="truncate">
                            System Default Output
                          </span>
                          {!isCustomDevice && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                          )}
                        </button>

                        {devices
                          .filter((d) => d.deviceId && d.deviceId !== "default")
                          .map((d) => {
                            const active = audioOutputDeviceId === d.deviceId;
                            const bound =
                              !IS_GAMIFY_LITE &&
                              Boolean(outputDspProfiles[resolveLocalSpeakerProfileKey(d.deviceId, d.label)]);
                            return (
                              <button
                                key={d.deviceId}
                                type="button"
                                onClick={() =>
                                  void handleSelectLocalSpeaker(
                                    d.deviceId,
                                    d.label
                                  )
                                }
                                className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition ${
                                  active
                                    ? "bg-violet-500/20 font-semibold text-white"
                                    : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                                }`}
                              >
                                <span className="truncate" title={d.label}>
                                  {d.label}
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  {bound && (
                                    <span className="rounded bg-violet-500/20 px-1 py-0.5 text-[9px] font-bold text-violet-200">
                                      DSP
                                    </span>
                                  )}
                                  {active && (
                                    <Check className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                                  )}
                                </span>
                              </button>
                            );
                          })}
                      </div>

                      {needsUnlock && (
                        <button
                          type="button"
                          onClick={() => void loadDevices(true)}
                          className="mt-2 w-full rounded-xl border border-violet-400/30 bg-violet-500/15 px-3 py-1.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25"
                        >
                          Unlock Speaker / DAC List
                        </button>
                      )}

                      {!IS_GAMIFY_LITE && (
                        <div
                          data-testid="output-dsp-bind-row"
                          className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-2"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-[11px] font-semibold text-zinc-200">
                              Bind Preset to Current Output
                            </div>
                            <div className="truncate text-[9.5px] text-zinc-400">
                              {activeOutputDescriptor.label}
                              {activeOutputBoundProfile
                                ? ` · ${activeOutputBoundProfile.preset}`
                                : " · Auto-switch off"}
                            </div>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(activeOutputBoundProfile)}
                            aria-label="Bind preset to current output"
                            data-testid="output-dsp-bind-toggle"
                            onClick={handleToggleBindCurrentOutput}
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
                              activeOutputBoundProfile ? "bg-violet-500" : "bg-zinc-700"
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                                activeOutputBoundProfile ? "translate-x-4.5" : "translate-x-0.5"
                              }`}
                            />
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Chromecast / DLNA / Sonos / AirPlay */}
                  <div
                    data-testid="cast-speakers-section"
                    className={
                      sinkIdSupported
                        ? "border-t border-white/[0.08] pt-2.5"
                        : ""
                    }
                  >
                    <div className="mb-1.5 flex items-center justify-between px-1">
                      <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-amber-300">
                        <Cast className="h-3.5 w-3.5" />
                        Cast &amp; Network Speakers
                      </div>
                      <button
                        type="button"
                        onClick={() => void scanCastTargets()}
                        disabled={castScanning}
                        title="Scan for Chromecast, DLNA, Sonos & AirPlay speakers"
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold text-zinc-300 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${castScanning ? "animate-spin" : ""}`}
                        />
                        <span>Scan</span>
                      </button>
                    </div>

                    {castTargets.length === 0 ? (
                      <div className="rounded-xl bg-white/[0.03] px-2.5 py-2 text-[11px] text-zinc-400">
                        Chromecast, DLNA, Sonos &amp; AirPlay devices appear
                        here after scanning.
                      </div>
                    ) : (
                      <div className="max-h-40 space-y-1 overflow-y-auto">
                        {castTargets.map((target) => {
                          const proto = castProtocolMeta(target.protocol);
                          const isActive =
                            activeCastTargetId === target.targetId ||
                            target.status === "playing" ||
                            target.status === "paused";
                          const locked = Boolean(target.pairingRequired);
                          return (
                            <div
                              key={target.targetId}
                              className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                                isActive
                                  ? "border-violet-400/35 bg-violet-500/15 text-white"
                                  : "border-white/[0.06] bg-white/[0.03] text-zinc-200"
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-semibold">
                                    {target.name}
                                  </span>
                                  <span
                                    className={`shrink-0 rounded border px-1 py-0.5 text-[8.5px] font-semibold uppercase ${proto.badgeClass}`}
                                  >
                                    {proto.label}
                                  </span>
                                </div>
                                {target.roomName &&
                                  target.roomName !== target.name && (
                                    <div className="truncate text-[10px] text-zinc-400">
                                      Room: {target.roomName}
                                    </div>
                                  )}
                              </div>
                              {locked ? (
                                <span
                                  title="AirPlay 2 pairing required"
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/15 px-1.5 py-1 text-[10px] font-semibold text-amber-200"
                                >
                                  <Lock className="h-2.5 w-2.5" />
                                  Locked
                                </span>
                              ) : isActive ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    void castControl(target.targetId, "stop");
                                    if (!IS_GAMIFY_LITE) {
                                      const localDesc = resolveActiveOutputDescriptor({
                                        sinkId: audioOutputDeviceId || "default",
                                        sinkLabel: activeSinkLabel,
                                        nativeOutputDeviceName:
                                          audioEngine.getDspSnapshot().nativeOutputDeviceName,
                                      });
                                      autoSwitchDspForOutput(
                                        localDesc.key,
                                        eqSettings,
                                        updateEqSettings
                                      );
                                    }
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/20 px-2 py-1 text-[10px] font-semibold text-rose-200 transition hover:bg-rose-500/30"
                                >
                                  <Square className="h-2.5 w-2.5" />
                                  Stop
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    void castToTarget(target.targetId, "play");
                                    if (!IS_GAMIFY_LITE) {
                                      const castKey = normalizeOutputProfileKey("cast", target.targetId);
                                      autoSwitchDspForOutput(castKey, eqSettings, updateEqSettings);
                                    }
                                  }}
                                  className="shrink-0 rounded-lg bg-white/[0.08] px-2 py-1 text-[10px] font-semibold text-zinc-200 transition hover:bg-white/[0.14] hover:text-white"
                                >
                                  Cast
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Opt-in SendSpin Speakers (zero UI/network when disabled) */}
                  {sendSpinEnabled && companionConnected && companionBase && (
                    <div
                      data-testid="sendspin-speakers-section"
                      className="border-t border-white/[0.08] pt-2.5"
                    >
                      <div className="mb-1.5 flex items-center justify-between px-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-sky-300">
                          <Radio className="h-3.5 w-3.5" />
                          SendSpin Speakers
                        </div>
                        <button
                          type="button"
                          onClick={() => void loadSendSpinDevices()}
                          disabled={sendSpinLoading}
                          title="Refresh SendSpin speakers"
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold text-zinc-300 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${sendSpinLoading ? "animate-spin" : ""}`}
                          />
                          <span>Refresh</span>
                        </button>
                      </div>

                      {sendSpinLoading && sendSpinDevices.length === 0 ? (
                        <div className="rounded-xl bg-white/[0.03] px-2.5 py-2 text-[11px] text-zinc-400">
                          Scanning for SendSpin speakers…
                        </div>
                      ) : sendSpinDevices.length === 0 ? (
                        <div className="rounded-xl bg-white/[0.03] px-2.5 py-2 text-[11px] text-zinc-400">
                          No SendSpin speakers discovered on Companion.
                        </div>
                      ) : (
                        <div className="max-h-40 space-y-1 overflow-y-auto">
                          {sendSpinDevices.map((dev) => {
                            const isActive =
                              activeSendSpinId === dev.id ||
                              dev.active === true;
                            const isBusy = sendSpinBusyId === dev.id;
                            return (
                              <div
                                key={dev.id}
                                className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                                  isActive
                                    ? "border-sky-400/35 bg-sky-500/15 text-white"
                                    : "border-white/[0.06] bg-white/[0.03] text-zinc-200"
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-semibold">
                                    {dev.name}
                                  </div>
                                  <div className="text-[10px] text-zinc-400">
                                    {dev.paired ? "Paired" : "Not paired"}
                                    {(dev.codec ?? dev.codecSupport?.[0])
                                      ? ` · ${(dev.codec ?? dev.codecSupport?.[0])!.toUpperCase()}`
                                      : ""}
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  {!dev.paired && (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handlePairSendSpin(dev)}
                                      className="rounded-lg border border-sky-400/30 bg-sky-500/15 px-2 py-1 text-[10px] font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
                                    >
                                      Pair
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleSelectSendSpin(dev)
                                    }
                                    className={`rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:opacity-50 ${
                                      isActive
                                        ? "bg-sky-500 text-white"
                                        : "bg-white/[0.08] text-zinc-200 hover:bg-white/[0.14]"
                                    }`}
                                  >
                                    {isActive ? "Active" : "Select"}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          updatePosition();
          setOpen((v) => {
            const next = !v;
            if (next) {
              setActiveTab(resolveDefaultTab());
            }
            return next;
          });
        }}
        aria-label="Audio output and connected devices"
        aria-expanded={open}
        title={
          isPlayingRemotely
            ? `Listening on ${activeConnectDevice?.name || "another device"}`
            : "Switch connected device or speaker / DAC"
        }
        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors duration-75 active:scale-90 ${
          isPlayingRemotely
            ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/50"
            : open || isCustomDevice
              ? "bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/40"
              : "text-zinc-400 hover:bg-white/[0.08] hover:text-white"
        }`}
      >
        <Speaker className="h-3.5 w-3.5" />
      </button>
      {popover}
    </>
  );
}

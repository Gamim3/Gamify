import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  Cast,
  Check,
  Copy,
  ExternalLink,
  Laptop,
  Lock,
  RefreshCw,
  Smartphone,
  Speaker,
  Tv,
  Users,
  X,
} from "lucide-react";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { CastProtocol } from "../types/music";
import { QrCodeSvg } from "./QrCodeSvg";

function castProtocolMeta(protocol: CastProtocol): { label: string; badgeClass: string } {
  switch (protocol) {
    case "sonos":
      return {
        label: "Sonos",
        badgeClass: "border-amber-400/35 bg-amber-500/15 text-amber-200",
      };
    case "airplay":
      return {
        label: "AirPlay",
        badgeClass: "border-sky-400/35 bg-sky-500/15 text-sky-200",
      };
    case "dlna":
      return {
        label: "DLNA",
        badgeClass: "border-emerald-400/30 bg-emerald-500/15 text-emerald-200",
      };
    default:
      return {
        label: "Chromecast",
        badgeClass: "border-violet-400/35 bg-violet-500/15 text-violet-200",
      };
  }
}

/**
 * Floating Connect & Jamify quick popover anchored above the Player Bar.
 * Lets users switch Emify Connect devices, start/copy a Jamify session, or scan QR
 * without leaving the page they are browsing.
 */
export function ConnectJamPopover({
  open,
  onClose,
  placement = "bottom-right",
}: {
  open: boolean;
  onClose: () => void;
  placement?: "bottom-right" | "top-center";
}) {
  const devices = useEmifyStore((s) => s.devices);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const castTargets = useEmifyStore((s) => s.castTargets);
  const castScanning = useEmifyStore((s) => s.castScanning);
  const scanCastTargets = useEmifyStore((s) => s.scanCastTargets);
  const activeCastTargetId = useEmifyStore((s) => s.activeCastTargetId);
  const castControl = useEmifyStore((s) => s.castControl);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamInvitePath = useEmifyStore((s) => s.jamInvitePath);
  const transferPlayback = useEmifyStore((s) => s.transferPlayback);
  const createJamSession = useEmifyStore((s) => s.createJamSession);
  const endJamSession = useEmifyStore((s) => s.endJamSession);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);

  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open && castTargets.length === 0 && !castScanning) {
      void scanCastTargets();
    }
  }, [open, castTargets.length, castScanning, scanCastTargets]);

  if (!open) return null;

  const inviteUrl =
    jamInvitePath && typeof window !== "undefined"
      ? `${window.location.origin}${jamInvitePath}`
      : "";

  const handleCopy = async () => {
    if (!inviteUrl) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(inviteUrl);
      } else {
        const ta = document.createElement("textarea");
        ta.value = inviteUrl;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopied(true);
      notify("Copied Jamify guest link", { tone: "success" });
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const isTopCenter = placement === "top-center";

  const panel = (
    <div
      onClick={onClose}
      className={`fixed inset-0 z-[9995] flex backdrop-blur-sm transition-opacity ${
        isTopCenter
          ? "items-start justify-center bg-black/55 px-3 pt-[max(3.5rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-4 sm:pt-20"
          : "items-end justify-end bg-black/40 p-3 pb-[max(5rem,env(safe-area-inset-bottom))] pr-[max(0.75rem,env(safe-area-inset-right))] md:p-4 md:pb-20"
      }`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`relative w-full max-w-md overflow-hidden border text-xs shadow-2xl shadow-black/85 ${
          isTopCenter
            ? "rounded-3xl border-white/[0.12] bg-[#0c0d16]/88 backdrop-blur-3xl"
            : "rounded-2xl border-white/15 bg-[#141520]/95 backdrop-blur-2xl"
        }`}
      >
        {/* Subtle atmospheric album-art glow clipped cleanly so it never creates scrollbars */}
        {isTopCenter && currentTrack?.coverArtUrl && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit]"
          >
            <img
              src={currentTrack.coverArtUrl}
              alt=""
              className="h-full w-full scale-125 object-cover opacity-[0.16] blur-3xl saturate-150"
            />
          </div>
        )}

        <div
          className={`max-h-[85dvh] space-y-4 overflow-x-hidden overflow-y-auto [scrollbar-width:thin] ${
            isTopCenter ? "p-4 sm:p-5" : "p-4"
          }`}
        >

        <div className="flex items-center justify-between border-b border-white/[0.08] pb-2.5">
          <div className="flex items-center gap-2 font-bold text-white">
            <Cast className="h-4 w-4 text-violet-400" />
            <span>{isTopCenter ? "Cast & Link" : "Link & Listening Rooms"}</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                onClose();
                useEmifyStore.getState().setNowPlayingOpen(false);
                setActiveTab("connect");
              }}
              title="Open full Link & Listening Rooms page"
              className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              Full View <ExternalLink className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close cast menu"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-white/[0.06] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Now Playing context pill when opened from Fullscreen */}
        {isTopCenter && currentTrack && (
          <div className="flex items-center gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.04] p-2.5">
            {currentTrack.coverArtUrl && (
              <img
                src={currentTrack.coverArtUrl}
                alt={currentTrack.title}
                className="h-10 w-10 shrink-0 rounded-xl object-cover shadow-md"
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-white">{currentTrack.title}</div>
              <div className="truncate text-[11px] text-zinc-400">
                {currentTrack.artist} · {currentTrack.album}
              </div>
            </div>
          </div>
        )}

        {/* Jamify Quick Block */}
        <div className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            <Users className="h-3.5 w-3.5 text-violet-400" />
            Jamify Session
          </div>
          {jamSession ? (
            <div className="space-y-3 rounded-xl border border-violet-500/30 bg-violet-500/[0.09] p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-mono text-sm font-bold text-white">{jamSession.roomCode}</div>
                  <div className="text-[11px] text-zinc-400">
                    {jamSession.partyRemoteOnly ? "Party Remote" : "Synced Listening"} ·{" "}
                    {jamSession.participants.length} listening
                  </div>
                </div>
                {inviteUrl && <QrCodeSvg value={inviteUrl} size={64} />}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-white/15 px-3 py-1.5 font-semibold text-white hover:bg-white/20"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? "Copied" : "Copy Guest Link"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    endJamSession();
                    notify("Ended Jamify session");
                  }}
                  className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-1.5 font-semibold text-amber-200 hover:bg-amber-500/20"
                >
                  End
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void createJamSession(false)}
                className="rounded-xl bg-violet-600 px-3 py-2.5 text-left font-semibold text-white transition hover:bg-violet-500"
              >
                <div>Start Synced Jamify</div>
                <div className="mt-0.5 text-[10px] font-normal text-white/75">Listen together</div>
              </button>
              <button
                type="button"
                onClick={() => void createJamSession(true)}
                className="rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2.5 text-left font-semibold text-zinc-100 transition hover:bg-white/[0.1]"
              >
                <div>Party Remote</div>
                <div className="mt-0.5 text-[10px] font-normal text-zinc-400">Host speaker queue</div>
              </button>
            </div>
          )}
        </div>

        {/* Emify Connect Devices */}
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Switch Device ({devices.length})
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {devices.map((dev) => {
              const id = dev.deviceId ?? dev.id ?? "";
              const active = Boolean(dev.isActive ?? dev.active);
              const Icon =
                dev.platform === "Android"
                  ? Smartphone
                  : dev.platform === "Chromecast" || dev.platform === "DLNA"
                    ? Speaker
                    : Laptop;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    transferPlayback(id);
                    notify(`Switched playback to ${dev.name}`);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition ${
                    active
                      ? "bg-violet-500/20 text-white ring-1 ring-violet-500/40"
                      : "bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon className={`h-4 w-4 shrink-0 ${active ? "text-violet-300" : "text-zinc-400"}`} />
                    <span className="truncate font-medium">
                      {dev.name} {id === localDeviceId ? "(This device)" : ""}
                    </span>
                  </span>
                  {active && <span className="text-[10px] font-semibold text-violet-300">Active</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* TV & Cast Speakers (Chromecast / Google TV / DLNA / Sonos / AirPlay) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              <Tv className="h-3.5 w-3.5 text-violet-400" />
              TV &amp; Speakers ({castTargets.length})
            </div>
            <button
              type="button"
              onClick={() => void scanCastTargets()}
              disabled={castScanning}
              className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${castScanning ? "animate-spin" : ""}`} />
              {castScanning ? "Scanning…" : "Scan"}
            </button>
          </div>
          {castTargets.length > 0 ? (
            <div className="max-h-44 space-y-1.5 overflow-x-hidden overflow-y-auto">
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
                    className={`rounded-lg border px-2.5 py-2 transition ${
                      isActive
                        ? "border-violet-400/40 bg-violet-500/15 text-white"
                        : "border-white/[0.06] bg-white/[0.03] text-zinc-200"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <Speaker className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                          <span className="truncate font-medium text-white">{target.name}</span>
                          <span
                            className={`shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${proto.badgeClass}`}
                          >
                            {proto.label}
                          </span>
                        </div>
                        {target.roomName && target.roomName !== target.name && (
                          <div className="mt-0.5 truncate text-[10px] text-zinc-400">
                            Room: {target.roomName}
                          </div>
                        )}
                      </div>
                      {locked ? (
                        <span
                          title="AirPlay 2 HAP/FairPlay pairing required — use system AirPlay output"
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                        >
                          <Lock className="h-2.5 w-2.5" />
                          Locked
                        </span>
                      ) : target.status === "playing" ? (
                        <button
                          type="button"
                          onClick={() => void castControl(target.targetId, "pause")}
                          className="shrink-0 rounded-md bg-white/15 px-2 py-1 text-[10px] font-semibold text-white hover:bg-white/25"
                        >
                          Pause
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void castControl(target.targetId, "play")}
                          className="shrink-0 rounded-md bg-violet-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-violet-500"
                        >
                          Cast
                        </button>
                      )}
                    </div>
                    {locked && (
                      <div className="mt-1 text-[10px] leading-snug text-amber-200/80">
                        FairPlay / HomeKit pairing required — use system AirPlay output or an open AirPlay receiver.
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.025] px-3 py-2 text-[11px] text-zinc-400">
              <span className="min-w-0">
                {castScanning
                  ? "Searching local network for Chromecast, Google TV, DLNA & Sonos…"
                  : "No TVs or speakers found yet."}
              </span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  useEmifyStore.getState().setNowPlayingOpen(false);
                  setActiveTab("connect");
                }}
                className="shrink-0 rounded-lg border border-white/10 bg-white/[0.06] px-2 py-1 text-[10px] font-semibold text-zinc-200 hover:bg-white/[0.12] hover:text-white"
              >
                Add by IP
              </button>
            </div>
          )}
        </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(panel, document.body) : panel;
}

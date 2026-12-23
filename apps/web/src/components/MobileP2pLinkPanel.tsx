import {
  ArrowRightLeft,
  Check,
  Copy,
  Link2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Smartphone,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MobileP2pLinkSession,
  isWebRtcSupported,
  type P2pHandoffTrackRef,
  type P2pLinkMessage,
  type P2pLinkStatus,
} from "../lib/p2pMobileLink";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

interface RemoteNowPlaying {
  title: string;
  artist: string;
  album?: string;
  positionSec: number;
  durationSec?: number;
  isPlaying: boolean;
}

function statusBadgeMeta(status: P2pLinkStatus): { label: string; className: string } {
  switch (status) {
    case "connected":
      return {
        label: "Connected",
        className: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
      };
    case "awaiting_answer":
      return {
        label: "Awaiting Answer",
        className: "border-amber-500/30 bg-amber-500/15 text-amber-300",
      };
    case "creating_offer":
    case "creating_answer":
    case "connecting":
      return {
        label: "Connecting",
        className: "border-violet-400/30 bg-violet-500/15 text-violet-200",
      };
    case "error":
      return {
        label: "Error",
        className: "border-rose-500/30 bg-rose-500/15 text-rose-300",
      };
    case "disconnected":
      return {
        label: "Disconnected",
        className: "border-white/10 bg-white/[0.04] text-zinc-400",
      };
    default:
      return {
        label: "Ready",
        className: "border-white/10 bg-white/[0.04] text-zinc-400",
      };
  }
}

function trackToHandoffRef(track: Track): P2pHandoffTrackRef {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationSecs: track.durationSecs,
    coverArtUrl: track.coverArtUrl,
  };
}

export function MobileP2pLinkPanel() {
  const username = useEmifyStore((s) => s.serverConfig.username);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const volume = useEmifyStore((s) => s.volume);
  const queue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);

  const [mode, setMode] = useState<"host" | "join">("host");
  const [status, setStatus] = useState<P2pLinkStatus>("idle");
  const [peerName, setPeerName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [generatedOffer, setGeneratedOffer] = useState("");
  const [answerInput, setAnswerInput] = useState("");
  const [offerInput, setOfferInput] = useState("");
  const [generatedAnswer, setGeneratedAnswer] = useState("");
  const [copiedField, setCopiedField] = useState<"offer" | "answer" | null>(null);
  const [remoteState, setRemoteState] = useState<RemoteNowPlaying | null>(null);

  const webRtcAvailable = useMemo(() => isWebRtcSupported(), []);
  const sessionRef = useRef<MobileP2pLinkSession | null>(null);

  const localDeviceLabel = useMemo(() => {
    const base = username?.trim() ? `${username.trim()}'s Gamify` : "Gamify Web";
    return base;
  }, [username]);

  const handleIncomingMessage = useCallback((msg: P2pLinkMessage) => {
    const store = useEmifyStore.getState();
    switch (msg.type) {
      case "hello": {
        setPeerName(msg.deviceName);
        break;
      }
      case "command": {
        if (msg.action === "play") {
          if (!store.isPlaying) store.togglePlay();
        } else if (msg.action === "pause") {
          if (store.isPlaying) store.togglePlay();
        } else if (msg.action === "next") {
          store.nextTrack();
        } else if (msg.action === "prev") {
          store.prevTrack();
        } else if (msg.action === "seek" && typeof msg.value === "number") {
          store.seek(Math.max(0, msg.value));
        } else if (msg.action === "volume" && typeof msg.value === "number") {
          const normalized = msg.value > 1 ? msg.value / 100 : msg.value;
          store.setVolume(Math.max(0, Math.min(1, normalized)));
        }
        break;
      }
      case "state_sync": {
        setRemoteState({
          title: msg.title,
          artist: msg.artist,
          album: msg.album,
          positionSec: msg.positionSec,
          durationSec: msg.durationSec,
          isPlaying: msg.isPlaying,
        });
        break;
      }
      case "queue_handoff": {
        if (msg.tracks.length === 0) break;
        const catalogById = new Map(store.tracks.map((t) => [t.id, t]));
        const resolvedQueue: Track[] = msg.tracks.map((ref) => {
          const existing = catalogById.get(ref.id);
          if (existing) return existing;
          return {
            id: ref.id,
            title: ref.title,
            artist: ref.artist,
            album: ref.album ?? "",
            durationSecs: ref.durationSecs ?? 0,
            coverArtUrl: ref.coverArtUrl ?? "",
            palette: ["#7c3aed", "#38bdf8", "#a78bfa"],
            source: "navidrome",
          };
        });
        const safeIndex = Math.max(
          0,
          Math.min(resolvedQueue.length - 1, msg.activeIndex)
        );
        const targetTrack = resolvedQueue[safeIndex];
        if (targetTrack) {
          store.playTrack(
            targetTrack,
            resolvedQueue,
            safeIndex,
            false,
            false,
            msg.positionSec
          );
          notify(`Received P2P queue handoff (${resolvedQueue.length} tracks)`, {
            tone: "success",
          });
        }
        break;
      }
      default:
        break;
    }
  }, []);

  const ensureSession = useCallback((): MobileP2pLinkSession => {
    if (!sessionRef.current) {
      sessionRef.current = new MobileP2pLinkSession({
        deviceName: localDeviceLabel,
        onStatusChange: (next) => setStatus(next),
        onPeerInfo: (name) => setPeerName(name),
        onMessage: handleIncomingMessage,
        onError: (msg) => setError(msg),
      });
    }
    return sessionRef.current;
  }, [localDeviceLabel, handleIncomingMessage]);

  useEffect(() => {
    return () => {
      sessionRef.current?.disconnect();
      sessionRef.current = null;
    };
  }, []);

  // Sync local playback state to connected peer whenever track or play state changes
  useEffect(() => {
    if (status !== "connected" || !currentTrack) return;
    sessionRef.current?.sendStateSync({
      trackId: currentTrack.id,
      title: currentTrack.title,
      artist: currentTrack.artist,
      album: currentTrack.album,
      positionSec: Math.max(0, Math.round(currentTime)),
      durationSec: currentTrack.durationSecs,
      isPlaying,
      volume,
    });
  }, [status, currentTrack?.id, currentTrack?.title, currentTrack?.artist, isPlaying]);

  const handleCopy = async (value: string, field: "offer" | "answer") => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1800);
    } catch {
      notify("Clipboard unavailable — select and copy the code manually");
    }
  };

  const handleGenerateOffer = async () => {
    setError(null);
    setGeneratedAnswer("");
    try {
      const session = ensureSession();
      const offerCode = await session.createOfferCode();
      setGeneratedOffer(offerCode);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate pairing code");
    }
  };

  const handleCompleteHostPairing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!answerInput.trim()) return;
    setError(null);
    try {
      const session = ensureSession();
      await session.acceptAnswerCode(answerInput.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid answer pairing code");
    }
  };

  const handleJoinAcceptOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!offerInput.trim()) return;
    setError(null);
    try {
      const session = ensureSession();
      const answerCode = await session.acceptOfferAndCreateAnswer(offerInput.trim());
      setGeneratedAnswer(answerCode);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid offer pairing code");
    }
  };

  const handleDisconnect = () => {
    sessionRef.current?.disconnect();
    setGeneratedOffer("");
    setAnswerInput("");
    setOfferInput("");
    setGeneratedAnswer("");
    setPeerName(null);
    setRemoteState(null);
    setError(null);
    setStatus("idle");
  };

  const handleSendCommand = (action: "play" | "pause" | "next" | "prev") => {
    const ok = sessionRef.current?.sendCommand(action);
    if (!ok) {
      setError("Pair with a device first to send remote P2P commands");
    }
  };

  const handleQueueHandoff = () => {
    const activeQueue = queue.length > 0 ? queue : currentTrack ? [currentTrack] : [];
    if (activeQueue.length === 0) {
      notify("No active queue to hand off");
      return;
    }
    const safeIdx = Math.max(0, Math.min(activeQueue.length - 1, queueIndex));
    const ok = sessionRef.current?.sendQueueHandoff({
      tracks: activeQueue.slice(0, 100).map(trackToHandoffRef),
      activeIndex: safeIdx,
      positionSec: Math.max(0, Math.round(currentTime)),
      isPlaying,
    });
    if (ok) {
      notify(
        `Handed off ${Math.min(activeQueue.length, 100)} tracks to ${peerName ?? "paired peer"}`,
        { tone: "success" }
      );
    } else {
      setError("Connect to a peer before handing off your queue");
    }
  };

  const badge = statusBadgeMeta(status);
  const isConnected = status === "connected";

  return (
    <section
      aria-label="Direct P2P Link (Serverless)"
      className="glass-panel rounded-2xl border border-white/[0.08] p-4 sm:p-5"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25">
            <Link2 className="h-4 w-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-white">
                Direct P2P Link (Serverless)
              </h2>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
              >
                {badge.label}
              </span>
              <span className="rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium text-zinc-400">
                Zero Server · WebRTC
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">
              {isConnected
                ? `Paired directly with ${peerName ?? "Peer Device"} via WebRTC DataChannel`
                : "Pair mobile & desktop directly with copy-paste codes — no Companion server required"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {!isConnected && (
            <div className="inline-flex rounded-lg border border-white/10 bg-black/25 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setMode("host");
                  setError(null);
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  mode === "host"
                    ? "bg-violet-600 text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Host
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("join");
                  setError(null);
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  mode === "join"
                    ? "bg-violet-600 text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Join
              </button>
            </div>
          )}

          {(status !== "idle" || generatedOffer || generatedAnswer) && (
            <button
              type="button"
              onClick={handleDisconnect}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-rose-500/15 hover:text-rose-200"
            >
              <Unlink className="h-3 w-3" />
              {isConnected ? "Disconnect" : "Reset"}
            </button>
          )}
        </div>
      </div>

      {!webRtcAvailable && (
        <div className="mt-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2 text-[11px] text-zinc-400">
          WebRTC is not available in this runtime environment. Open Gamify in a modern browser to pair devices directly.
        </div>
      )}

      {error && (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-[11px] font-semibold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Connected Remote Control & Handoff Deck */}
      {isConnected ? (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-300">
                <Smartphone className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                  Paired with {peerName ?? "Peer Device"}
                </div>
                <div className="truncate text-xs font-semibold text-white">
                  {remoteState
                    ? `${remoteState.title} — ${remoteState.artist}`
                    : "Ready for remote commands & queue handoff"}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-label="P2P previous track"
                onClick={() => handleSendCommand("prev")}
                className="rounded-full bg-white/10 p-2 text-zinc-200 transition hover:bg-white/20"
              >
                <SkipBack className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="P2P play"
                onClick={() => handleSendCommand("play")}
                className="rounded-full bg-white p-2 text-black transition hover:bg-zinc-200"
              >
                <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
              </button>
              <button
                type="button"
                aria-label="P2P pause"
                onClick={() => handleSendCommand("pause")}
                className="rounded-full bg-white/15 p-2 text-white transition hover:bg-white/25"
              >
                <Pause className="h-3.5 w-3.5 fill-current" />
              </button>
              <button
                type="button"
                aria-label="P2P next track"
                onClick={() => handleSendCommand("next")}
                className="rounded-full bg-white/10 p-2 text-zinc-200 transition hover:bg-white/20"
              >
                <SkipForward className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={handleQueueHandoff}
                className="ml-1 inline-flex h-8 items-center gap-1.5 rounded-full bg-violet-600 px-3.5 text-xs font-semibold text-white transition hover:bg-violet-500"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" />
                Handoff Queue
              </button>
            </div>
          </div>
        </div>
      ) : mode === "host" ? (
        /* Host Flow */
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              1. Generate Pairing Code (Host)
            </div>
            <p className="text-[11px] text-zinc-400">
              Create a compact WebRTC offer code and send it to your phone or second browser.
            </p>
            <button
              type="button"
              onClick={() => void handleGenerateOffer()}
              disabled={!webRtcAvailable || status === "creating_offer"}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-white px-4 text-xs font-semibold text-black transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Link2 className="h-3.5 w-3.5" />
              {status === "creating_offer" ? "Generating…" : "Generate Pairing Code"}
            </button>

            {generatedOffer && (
              <div className="space-y-2 pt-1">
                <textarea
                  readOnly
                  rows={2}
                  value={generatedOffer}
                  aria-label="Generated Host offer code"
                  className="w-full resize-none rounded-lg border border-white/10 bg-black/30 p-2 font-mono text-[10px] text-zinc-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy(generatedOffer, "offer")}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.12]"
                >
                  {copiedField === "offer" ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      Copied Offer Code
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3 text-sky-300" />
                      Copy Offer Code
                    </>
                  )}
                </button>
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => void handleCompleteHostPairing(e)}
            className="flex flex-col justify-between space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-3.5"
          >
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                2. Paste Peer Answer Code
              </div>
              <textarea
                rows={3}
                value={answerInput}
                onChange={(e) => setAnswerInput(e.target.value)}
                placeholder="GP2P1:..."
                aria-label="Peer answer pairing code"
                className="w-full resize-none rounded-lg border border-white/10 bg-black/30 p-2 font-mono text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
              />
            </div>
            <button
              type="submit"
              disabled={!webRtcAvailable || !generatedOffer || !answerInput.trim()}
              className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-full bg-violet-600 px-4 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Complete P2P Pairing
            </button>
          </form>
        </div>
      ) : (
        /* Join Flow */
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <form
            onSubmit={(e) => void handleJoinAcceptOffer(e)}
            className="flex flex-col justify-between space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-3.5"
          >
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                1. Paste Host Offer Code
              </div>
              <textarea
                rows={3}
                value={offerInput}
                onChange={(e) => setOfferInput(e.target.value)}
                placeholder="GP2P1:..."
                aria-label="Host offer pairing code"
                className="w-full resize-none rounded-lg border border-white/10 bg-black/30 p-2 font-mono text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
              />
            </div>
            <button
              type="submit"
              disabled={!webRtcAvailable || !offerInput.trim() || status === "creating_answer"}
              className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-full bg-violet-600 px-4 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {status === "creating_answer" ? "Generating Answer…" : "Accept Offer & Generate Answer"}
            </button>
          </form>

          <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              2. Share Answer Code Back to Host
            </div>
            {generatedAnswer ? (
              <div className="space-y-2">
                <textarea
                  readOnly
                  rows={3}
                  value={generatedAnswer}
                  aria-label="Generated Join answer code"
                  className="w-full resize-none rounded-lg border border-white/10 bg-black/30 p-2 font-mono text-[10px] text-zinc-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy(generatedAnswer, "answer")}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.12]"
                >
                  {copiedField === "answer" ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      Copied Answer Code
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3 text-sky-300" />
                      Copy Answer Code
                    </>
                  )}
                </button>
              </div>
            ) : (
              <p className="text-[11px] text-zinc-400">
                Paste the Host&apos;s offer code on the left to generate your one-tap Answer code.
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

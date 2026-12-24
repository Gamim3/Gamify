import type { Track } from "../types/music";

export interface BackdropAutoMixStatus {
  progressPct: number;
  myxerLabel?: string | null;
  outgoingBpm?: number | null;
  incomingBpm?: number | null;
}

interface CassetteDeckProps {
  deck: "A" | "B";
  track: Track | null;
  isActive: boolean;
  isSpinning: boolean;
  isMixing: boolean;
  accentColor: string;
  align: "left" | "right";
}

function CassetteShell({
  deck,
  track,
  isActive,
  isSpinning,
  isMixing,
  accentColor,
  align,
}: CassetteDeckProps) {
  const bpm = typeof track?.bpm === "number" && track.bpm > 40 ? track.bpm : 118;
  const spinDurationSec = Math.max(1.2, Math.min(4.8, 260 / bpm));
  const title = track?.title || (deck === "A" ? "Deck A Ready" : "Next Up");
  const artist = track?.artist || "Cued in Queue";

  return (
    <div
      data-testid={`myxer-cassette-${deck.toLowerCase()}`}
      className={`relative flex w-full max-w-[330px] flex-col justify-between overflow-hidden rounded-[22px] border p-3.5 shadow-2xl transition-all duration-700 sm:max-w-[380px] sm:p-4 lg:max-w-[440px] ${
        isActive || isMixing
          ? "scale-100 border-white/25 bg-[#121320]/85 opacity-100"
          : "scale-[0.94] border-white/10 bg-[#0d0e17]/70 opacity-60"
      } ${
        align === "left"
          ? "md:-rotate-[4deg]"
          : "md:rotate-[4deg]"
      }`}
      style={{
        aspectRatio: "1.58 / 1",
        boxShadow:
          isActive || isMixing
            ? `0 22px 60px -12px rgba(0,0,0,0.75), 0 0 42px -8px ${accentColor}55`
            : "0 18px 42px -12px rgba(0,0,0,0.65)",
      }}
    >
      {/* Corner cassette housing screws */}
      <span className="pointer-events-none absolute left-2.5 top-2.5 h-2 w-2 rounded-full border border-white/20 bg-black/50" />
      <span className="pointer-events-none absolute right-2.5 top-2.5 h-2 w-2 rounded-full border border-white/20 bg-black/50" />
      <span className="pointer-events-none absolute bottom-2.5 left-2.5 h-2 w-2 rounded-full border border-white/20 bg-black/50" />
      <span className="pointer-events-none absolute bottom-2.5 right-2.5 h-2 w-2 rounded-full border border-white/20 bg-black/50" />

      {/* Top cassette label strip with real album artwork */}
      <div className="relative flex flex-1 flex-col justify-between overflow-hidden rounded-xl border border-white/15 bg-black/50 p-2.5 sm:p-3">
        {track?.coverArtUrl && (
          <>
            <img
              src={track.coverArtUrl}
              alt=""
              loading="lazy"
              decoding="async"
              className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-55 saturate-125"
            />
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/55 via-black/35 to-black/75" />
          </>
        )}

        {/* Header row: Deck badge + BPM */}
        <div className="relative z-10 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span
              className="inline-flex h-5 items-center rounded-md px-1.5 font-mono text-[10px] font-black tracking-wider text-white shadow-sm"
              style={{
                backgroundColor: isActive || isMixing ? accentColor : "rgba(255,255,255,0.16)",
              }}
            >
              DECK {deck}
            </span>
            {isMixing ? (
              <span className="rounded-full bg-white/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-white">
                Mixing
              </span>
            ) : isActive ? (
              <span className="rounded-full bg-emerald-400/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-emerald-200">
                On Air
              </span>
            ) : (
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-zinc-300">
                Cued
              </span>
            )}
          </div>
          {track?.bpm ? (
            <span className="rounded bg-black/45 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-zinc-200">
              {Math.round(track.bpm)} BPM
            </span>
          ) : null}
        </div>

        {/* Center tape window with dual toothed spinning reels */}
        <div className="relative z-10 mx-auto my-1.5 flex w-[84%] items-center justify-between rounded-full border border-white/20 bg-black/75 px-3 py-1.5 shadow-inner sm:px-4 sm:py-2">
          {/* Left Reel */}
          <div
            className={`relative flex h-9 w-9 items-center justify-center rounded-full border-2 border-zinc-300/70 bg-zinc-900 sm:h-11 sm:w-11 ${
              isSpinning ? "gamify-cassette-spin" : ""
            }`}
            style={
              isSpinning ? { animationDuration: `${spinDurationSec.toFixed(2)}s` } : undefined
            }
          >
            <div className="h-3.5 w-3.5 rounded-full border border-white/40 bg-black/80" />
            <span className="absolute top-0.5 h-2 w-0.5 rounded-full bg-white/75" />
            <span className="absolute bottom-0.5 h-2 w-0.5 rounded-full bg-white/75" />
            <span className="absolute left-0.5 h-0.5 w-2 rounded-full bg-white/75" />
            <span className="absolute right-0.5 h-0.5 w-2 rounded-full bg-white/75" />
          </div>

          {/* Center clear tape window with moving tape sheen */}
          <div className="mx-2 flex h-5 flex-1 items-center justify-center overflow-hidden rounded-md border border-white/10 bg-zinc-950/90 px-1.5">
            <div
              className="h-1 w-full rounded-full opacity-75"
              style={{
                background: `linear-gradient(90deg, transparent 0%, ${accentColor} 50%, transparent 100%)`,
              }}
            />
          </div>

          {/* Right Reel */}
          <div
            className={`relative flex h-9 w-9 items-center justify-center rounded-full border-2 border-zinc-300/70 bg-zinc-900 sm:h-11 sm:w-11 ${
              isSpinning ? "gamify-cassette-spin" : ""
            }`}
            style={
              isSpinning ? { animationDuration: `${spinDurationSec.toFixed(2)}s` } : undefined
            }
          >
            <div className="h-3.5 w-3.5 rounded-full border border-white/40 bg-black/80" />
            <span className="absolute top-0.5 h-2 w-0.5 rounded-full bg-white/75" />
            <span className="absolute bottom-0.5 h-2 w-0.5 rounded-full bg-white/75" />
            <span className="absolute left-0.5 h-0.5 w-2 rounded-full bg-white/75" />
            <span className="absolute right-0.5 h-0.5 w-2 rounded-full bg-white/75" />
          </div>
        </div>

        {/* Footer row: Track title & artist */}
        <div className="relative z-10 min-w-0">
          <div className="truncate text-xs font-bold text-white drop-shadow sm:text-sm">
            {title}
          </div>
          <div className="truncate text-[10px] font-medium text-zinc-200/85 sm:text-[11px]">
            {artist}
          </div>
        </div>
      </div>

      {/* Bottom cassette trapezoid bridge */}
      <div className="mx-auto mt-2 flex h-3.5 w-[64%] items-center justify-center gap-4 rounded-t-lg border-x border-t border-white/15 bg-black/45">
        <span className="h-1.5 w-1.5 rounded-full bg-white/25" />
        <span className="h-1 w-8 rounded-full bg-white/15" />
        <span className="h-1.5 w-1.5 rounded-full bg-white/25" />
      </div>
    </div>
  );
}

export function MyxerCassetteBackdrop({
  currentTrack,
  nextTrack,
  activeDeck,
  isPlaying,
  isTransitioning,
  autoMixStatus,
  accentA,
  accentB,
  opacity,
  paused,
}: {
  currentTrack: Track;
  nextTrack: Track | null;
  activeDeck: "A" | "B";
  isPlaying: boolean;
  isTransitioning: boolean;
  autoMixStatus: BackdropAutoMixStatus | null;
  accentA: string;
  accentB: string;
  opacity: number;
  paused: boolean;
}) {
  const isMixing = Boolean(isTransitioning || autoMixStatus);
  const deckATrack = activeDeck === "A" ? currentTrack : nextTrack;
  const deckBTrack = activeDeck === "B" ? currentTrack : nextTrack;

  const progressPct = autoMixStatus
    ? Math.max(0, Math.min(100, autoMixStatus.progressPct))
    : isTransitioning
      ? 50
      : activeDeck === "A"
        ? 0
        : 100;

  // Crossfader thumb position: 0% = full Deck A (left), 100% = full Deck B (right)
  const crossfaderPct = isMixing
    ? activeDeck === "A"
      ? progressPct
      : 100 - progressPct
    : activeDeck === "A"
      ? 12
      : 88;

  const spinA = !paused && isPlaying && (activeDeck === "A" || isMixing);
  const spinB = !paused && isPlaying && (activeDeck === "B" || isMixing);

  return (
    <div
      data-testid="fullscreen-myxer-backdrop"
      style={{ opacity }}
      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center overflow-hidden px-4 py-12 sm:px-8"
    >
      {/* Subtle dual-deck ambient glow behind left & right cassettes */}
      <div
        className="absolute -left-[10%] top-[15%] h-[58vh] w-[50vw] rounded-full opacity-35 blur-[120px] transition-colors duration-1000"
        style={{ background: `radial-gradient(circle, ${accentA}, transparent 70%)` }}
      />
      <div
        className="absolute -right-[10%] bottom-[15%] h-[58vh] w-[50vw] rounded-full opacity-35 blur-[120px] transition-colors duration-1000"
        style={{ background: `radial-gradient(circle, ${accentB}, transparent 70%)` }}
      />

      {/* Responsive Deck A (left) + Tape Bridge + Deck B (right) — stacked compactly on portrait phones */}
      <div className="relative z-10 flex w-full max-w-6xl flex-col items-center justify-center gap-4 md:flex-row md:justify-between md:gap-8">
        <CassetteShell
          deck="A"
          track={deckATrack}
          isActive={activeDeck === "A"}
          isSpinning={spinA}
          isMixing={isMixing}
          accentColor={accentA}
          align="left"
        />

        {/* Animated glowing audio/tape bridge connecting Deck A and Deck B */}
        <div className="relative flex items-center justify-center md:w-28 lg:w-40">
          <div
            className={`h-1 w-24 rounded-full transition-all duration-500 md:h-1.5 md:w-full ${
              isMixing ? "gamify-tape-bridge-active opacity-100" : "opacity-30"
            }`}
            style={{
              background: `linear-gradient(90deg, ${accentA}, #ffffff, ${accentB})`,
              boxShadow: isMixing ? `0 0 22px ${accentA}, 0 0 22px ${accentB}` : undefined,
            }}
          />
          {isMixing && (
            <span className="absolute rounded-full border border-white/25 bg-black/75 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-white shadow-lg">
              {autoMixStatus ? `MIX ${Math.round(progressPct)}%` : "MIXING"}
            </span>
          )}
        </div>

        <CassetteShell
          deck="B"
          track={deckBTrack}
          isActive={activeDeck === "B"}
          isSpinning={spinB}
          isMixing={isMixing}
          accentColor={accentB}
          align="right"
        />
      </div>

      {/* Sleek bottom crossfader indicator */}
      <div className="relative z-10 mt-6 flex w-full max-w-xs items-center gap-3 rounded-full border border-white/15 bg-black/50 px-3.5 py-2 backdrop-blur-md sm:mt-8 sm:max-w-sm">
        <span
          className={`font-mono text-[10px] font-bold ${
            activeDeck === "A" || isMixing ? "text-white" : "text-zinc-500"
          }`}
        >
          A
        </span>
        <div className="relative h-1.5 flex-1 rounded-full bg-white/15">
          <div
            className="absolute top-1/2 h-3.5 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/40 bg-white shadow-lg transition-all duration-300"
            style={{ left: `${crossfaderPct}%` }}
          />
        </div>
        <span
          className={`font-mono text-[10px] font-bold ${
            activeDeck === "B" || isMixing ? "text-white" : "text-zinc-500"
          }`}
        >
          B
        </span>
      </div>
    </div>
  );
}

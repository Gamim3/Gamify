/**
 * Animated 3-bar playing equalizer indicator (inspired by Apple Music & Plexamp).
 */
export function PlayingEqBars({ playing = true }: { playing?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-3.5 w-3.5 items-end justify-center gap-[2px]"
    >
      <span
        className={`w-[2.5px] rounded-full bg-violet-400 ${
          playing ? "animate-[eqBar1_0.85s_ease-in-out_infinite]" : "h-1.5 opacity-60"
        }`}
      />
      <span
        className={`w-[2.5px] rounded-full bg-violet-300 ${
          playing ? "animate-[eqBar2_0.65s_ease-in-out_infinite]" : "h-2.5 opacity-60"
        }`}
      />
      <span
        className={`w-[2.5px] rounded-full bg-violet-400 ${
          playing ? "animate-[eqBar3_0.95s_ease-in-out_infinite]" : "h-1 opacity-60"
        }`}
      />
    </span>
  );
}

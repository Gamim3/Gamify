import { useEmifyStore } from "../store/useEmifyStore";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";

/**
 * Dynamic ambient backdrop for the main workspace.
 * Mirrors the active track's cover-art color profile across the center canvas so
 * the left sidebar, center view, right queue pane, and player bar stay cohesive.
 * Theme-aware via `.emify-ambient-*` classes in index.css (Dark Glass, OLED Pure-Black, Clean Light).
 */
export function AmbientMesh() {
  const coverArtUrl = useEmifyStore((s) => s.currentTrack?.coverArtUrl ?? null);

  if (IS_GAMIFY_LITE) {
    return (
      <div
        aria-hidden="true"
        className="emify-ambient-root pointer-events-none fixed inset-0 -z-10 bg-[#0b0c12]"
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className="emify-ambient-root pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-[#0a0b10]"
    >
      {coverArtUrl ? (
        <>
          <img
            src={coverArtUrl}
            alt=""
            loading="lazy"
            decoding="async"
            className="emify-ambient-img h-full w-full scale-125 object-cover opacity-[0.16] blur-[120px] saturate-150 transition-all duration-700"
          />
          <div className="emify-ambient-scrim absolute inset-0 bg-gradient-to-b from-[#0a0b10]/25 via-[#0a0b10]/40 to-[#0a0b10]/65" />
        </>
      ) : (
        <>
          <div
            className="emify-ambient-orb absolute -left-[14%] -top-[20%] h-[58vh] w-[58vw] rounded-full opacity-[0.13] blur-[155px]"
            style={{ background: "radial-gradient(circle, var(--gamify-accent, #6d28d9), transparent 70%)" }}
          />
          <div
            className="emify-ambient-orb absolute -bottom-[24%] -right-[12%] h-[56vh] w-[56vw] rounded-full opacity-[0.11] blur-[155px]"
            style={{ background: "radial-gradient(circle, var(--gamify-accent, #4338ca), transparent 70%)" }}
          />
        </>
      )}
    </div>
  );
}

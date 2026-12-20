import type { ReactNode } from "react";
import { Search, X } from "lucide-react";

export const SUBPAGE_LETTERS = ["All", "#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];

export interface SubpageToolbarProps {
  /** Page heading (e.g. "Tracks", "Albums", "Artists", "Playlists"). */
  title: string;
  /** Compact count badge next to title (e.g. "7,738 tracks", "500+", "42"). */
  countLabel?: string;
  /** Optional subtle metadata line under the title (e.g. Offline/Local storage sizes). */
  subtitle?: ReactNode;
  /** Compact right-aligned header actions (View switcher, New Playlist, Add Local Music, Refresh). */
  headerActions?: ReactNode;
  /** Search input value & setter. */
  searchValue: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel?: string;
  /** Unified filter/sort selects & toggle pills rendered in Row 2. */
  filters?: ReactNode;
  /** Optional extra row (e.g. Source filter pills or expandable advanced filters panel). */
  extraRow?: ReactNode;
  /** Optional A–Z bookshelf filter bar (single horizontal scrollable line, never awkwardly wrapping). */
  letterValue?: string;
  onLetterChange?: (letter: string) => void;
  letterAriaLabel?: string;
}

/**
 * Shared responsive header & filter bar used across Tracks, Albums, Artists, and Playlists (v2.5.0).
 * Keeps controls uniform (`h-8`), prevents horizontal overflow/cutoff on narrow windows,
 * and avoids multi-row vertical bloat on wide viewports.
 */
export function SubpageToolbar({
  title,
  countLabel,
  subtitle,
  headerActions,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  searchAriaLabel,
  filters,
  extraRow,
  letterValue,
  onLetterChange,
  letterAriaLabel = "Filter by starting letter",
}: SubpageToolbarProps) {
  return (
    <div className="space-y-2">
      {/* Row 1: Title + Count + Compact Header Actions (View Switcher / Primary CTA) */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-2">
            <h1 className="text-lg font-bold tracking-tight text-white sm:text-xl">{title}</h1>
            {countLabel && (
              <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[11px] font-medium text-zinc-400">
                {countLabel}
              </span>
            )}
          </div>
          {subtitle && <div className="mt-0.5 text-[11px] text-zinc-400">{subtitle}</div>}
        </div>
        {headerActions && (
          <div className="flex flex-wrap items-center gap-1.5">{headerActions}</div>
        )}
      </div>

      {/* Row 2: Unified Search + Filter/Sort Controls (direct flex siblings so search & filters share the same line with zero dead space) */}
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="relative min-w-[125px] flex-1 basis-[140px] sm:max-w-[195px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel ?? searchPlaceholder}
            className="h-8 w-full min-w-0 rounded-lg border border-white/[0.09] bg-white/[0.04] pl-8 pr-7 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-500/60"
          />
          {searchValue && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 transition hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {filters}
      </div>

      {extraRow}

      {/* Row 3: Compact single-line A–Z Bookshelf Strip (scrollable on narrow screens, fits cleanly on wide screens) */}
      {letterValue !== undefined && onLetterChange && (
        <div
          role="group"
          aria-label={letterAriaLabel}
          className="flex flex-nowrap items-center gap-0.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {SUBPAGE_LETTERS.map((l) => {
            const active = letterValue === l;
            return (
              <button
                key={l}
                type="button"
                data-touch-target="inline"
                onClick={() => onLetterChange(l)}
                className={`h-6 shrink-0 rounded-md px-1.5 text-[11px] font-medium transition ${
                  l === "All" ? "px-2" : "min-w-[24px]"
                } ${
                  active
                    ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-400/45"
                    : "text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200"
                }`}
              >
                {l}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Shared compact select styling matching SubpageToolbar's unified h-8 design. */
export const SUBPAGE_SELECT_CLASS =
  "h-8 max-w-[132px] shrink-0 truncate rounded-lg border border-white/[0.09] bg-[#151622] px-2 text-xs text-zinc-200 outline-none transition hover:border-white/[0.16] focus:border-violet-500/60";

/** Shared compact toggle/action button styling matching SubpageToolbar's unified h-8 design. */
export const SUBPAGE_BTN_CLASS =
  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.09] bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.09] hover:text-white";

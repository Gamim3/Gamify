import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Search, SlidersHorizontal, X } from "lucide-react";

export const SUBPAGE_LETTERS = ["All", "#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];

export interface SubpageUnderlineTab {
  id: string;
  label: string;
  count?: number | string;
  icon?: ReactNode;
  testId?: string;
}

export interface SubpageToolbarProps {
  /** Optional uppercase editorial eyebrow above the title (e.g. "LIBRARY · ALBUMS"). */
  eyebrow?: string;
  /** Page heading (e.g. "Tracks", "Albums", "Artists", "Playlists"). */
  title: string;
  /** Compact count badge next to title (e.g. "7,738 tracks", "1,420", "42"). */
  countLabel?: string;
  /** Optional inline editorial stats strip under the title. */
  statsStrip?: ReactNode;
  /** Optional subtle metadata line under the title (e.g. Local Only / Live search badges). */
  subtitle?: ReactNode;
  /** Optional primary editorial action row (e.g. Play, Shuffle, Endless Queue, New Playlist). */
  primaryActions?: ReactNode;
  /** Compact right-aligned header actions (View switcher, Refresh, Overflow tools). */
  headerActions?: ReactNode;
  /** Optional editorial underline tab bar (e.g. Source tabs, Favorites tabs, Collection tabs). */
  underlineTabs?: SubpageUnderlineTab[];
  activeTabId?: string;
  onTabChange?: (tabId: string) => void;
  tabsAriaLabel?: string;
  /** Search input value & setter. */
  searchValue: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel?: string;
  /** Primary filter/sort selects & toggle pills rendered beside the search input. */
  filters?: ReactNode;
  /**
   * Secondary filters (e.g. Genre, Era, Collection) shown inline on `@2xl+` containers
   * and folded into a compact `Filters ⌄` popover on narrower split-pane windows.
   */
  secondaryFilters?: ReactNode;
  /** Active count badge shown on the collapsed `Filters ⌄` trigger when > 0. */
  activeSecondaryFilterCount?: number;
  /** Optional extra row (e.g. active filter chips or status line). */
  extraRow?: ReactNode;
  /** Optional A–Z bookshelf filter bar (single horizontal scrollable line, never awkwardly wrapping). */
  letterValue?: string;
  onLetterChange?: (letter: string) => void;
  letterAriaLabel?: string;
  /** Optional trailing status indicator rendered at the end of the A–Z strip (e.g. loading letter). */
  letterTrailing?: ReactNode;
}

/**
 * Shared cover-free editorial browse header & filter bar used across
 * Tracks, Favorites, Albums, Artists, and Playlists (v2.7.1).
 * Uses `@container` queries so open Left + Right sidebars collapse secondary labels
 * and filters cleanly without ugly 2-row wrapping.
 */
export function SubpageToolbar({
  eyebrow,
  title,
  countLabel,
  statsStrip,
  subtitle,
  primaryActions,
  headerActions,
  underlineTabs,
  activeTabId,
  onTabChange,
  tabsAriaLabel = "Section tabs",
  searchValue,
  onSearchChange,
  searchPlaceholder,
  searchAriaLabel,
  filters,
  secondaryFilters,
  activeSecondaryFilterCount = 0,
  extraRow,
  letterValue,
  onLetterChange,
  letterAriaLabel = "Filter by starting letter",
  letterTrailing,
}: SubpageToolbarProps) {
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const secondaryWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!secondaryOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (secondaryWrapRef.current && !secondaryWrapRef.current.contains(e.target as Node)) {
        setSecondaryOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSecondaryOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [secondaryOpen]);

  return (
    <header
      data-testid="editorial-browse-header"
      className="@container space-y-3 rounded-2xl border border-white/[0.07] bg-white/[0.02] p-4 sm:px-5"
    >
      {/* Row 1: Editorial Eyebrow + Bold Title + Inline Stats + Right Header Actions */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          {eyebrow && (
            <div className="text-[10px] font-semibold uppercase tracking-[0.12em] text-zinc-400">
              {eyebrow}
            </div>
          )}
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h1 className="text-xl font-black tracking-tight text-white @xl:text-2xl">{title}</h1>
            {countLabel && (
              <span className="rounded-full border border-white/[0.08] bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-300">
                {countLabel}
              </span>
            )}
          </div>
          {statsStrip && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
              {statsStrip}
            </div>
          )}
          {subtitle && <div className="text-[11px] text-zinc-400">{subtitle}</div>}
        </div>
        {headerActions && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">{headerActions}</div>
        )}
      </div>

      {/* Optional Primary Action Row (Play, Shuffle, Endless Queue, New Playlist, etc.) */}
      {primaryActions && (
        <div className="flex flex-wrap items-center gap-1.5">{primaryActions}</div>
      )}

      {/* Optional Editorial Underline Tab Bar */}
      {underlineTabs && underlineTabs.length > 0 && onTabChange && (
        <div
          role="tablist"
          aria-label={tabsAriaLabel}
          className="flex flex-nowrap items-center gap-4 overflow-x-auto border-b border-white/[0.07] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {underlineTabs.map((tab) => {
            const active = activeTabId === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={tab.testId}
                onClick={() => onTabChange(tab.id)}
                className={`relative -mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 pb-2 pt-0.5 text-xs font-semibold transition ${
                  active
                    ? "border-violet-400 text-white"
                    : "border-transparent text-zinc-400 hover:border-white/20 hover:text-zinc-200"
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.count !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${
                      active ? "bg-violet-500/25 text-violet-200" : "bg-white/[0.06] text-zinc-400"
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Row 2: Unified Search + Primary Filters + Container-Adaptive Secondary Filters */}
      <div className="flex flex-wrap items-center gap-1.5 @xl:flex-nowrap">
        <div className="relative min-w-[130px] flex-1 basis-[150px] @xl:max-w-[240px]">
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

        {secondaryFilters && (
          <>
            {/* Wide container (@2xl+): show secondary filters inline on the same row */}
            <div className="hidden items-center gap-1.5 @2xl:flex">{secondaryFilters}</div>

            {/* Narrower split-pane container (< @2xl): collapse into compact Filters ⌄ popover */}
            <div ref={secondaryWrapRef} className="relative shrink-0 @2xl:hidden">
              <button
                type="button"
                aria-expanded={secondaryOpen}
                aria-label="More filters"
                onClick={() => setSecondaryOpen((v) => !v)}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-xs font-medium transition ${
                  secondaryOpen || activeSecondaryFilterCount > 0
                    ? "border-violet-400/45 bg-violet-500/15 text-violet-200"
                    : "border-white/[0.09] bg-white/[0.04] text-zinc-200 hover:bg-white/[0.09] hover:text-white"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>Filters</span>
                {activeSecondaryFilterCount > 0 && (
                  <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-violet-500 px-1 text-[10px] font-bold text-white">
                    {activeSecondaryFilterCount}
                  </span>
                )}
                <ChevronDown
                  className={`h-3 w-3 opacity-70 transition-transform ${
                    secondaryOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {secondaryOpen && (
                <div className="absolute right-0 top-full z-40 mt-1.5 flex w-60 flex-col gap-2 rounded-xl border border-white/12 bg-[#12131f]/95 p-2.5 shadow-2xl backdrop-blur-xl [&>select]:w-full [&>select]:max-w-none">
                  {secondaryFilters}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {extraRow}

      {/* Row 3: Compact single-line A–Z Bookshelf Strip */}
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
          {letterTrailing}
        </div>
      )}
    </header>
  );
}

/** Shared compact select styling matching SubpageToolbar's unified h-8 design. */
export const SUBPAGE_SELECT_CLASS =
  "h-8 max-w-[138px] shrink-0 truncate rounded-lg border border-white/[0.09] bg-[#151622] px-2 text-xs text-zinc-200 outline-none transition hover:border-white/[0.16] focus:border-violet-500/60";

/** Shared compact toggle/action button styling matching SubpageToolbar's unified h-8 design. */
export const SUBPAGE_BTN_CLASS =
  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.09] bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.09] hover:text-white";

/** Shared primary CTA button styling for editorial browse headers. */
export const SUBPAGE_PRIMARY_BTN_CLASS =
  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-violet-600 px-3 text-xs font-semibold text-white shadow-sm shadow-violet-600/20 transition hover:bg-violet-500 disabled:opacity-45";

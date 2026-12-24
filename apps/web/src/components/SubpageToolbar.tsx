import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";

export const SUBPAGE_LETTERS = ["All", "#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];

export interface SubpageUnderlineTab {
  id: string;
  label: string;
  count?: number | string;
  icon?: ReactNode;
  testId?: string;
}

export interface SubpageToolbarProps {
  /** Optional subtle eyebrow (kept compact in 2.8). */
  eyebrow?: string;
  /** Page heading (e.g. "Tracks", "Albums", "Artists", "Playlists", "Favorites"). */
  title: string;
  /** Compact count badge next to title (e.g. "98 tracks", "1,420", "42"). */
  countLabel?: string;
  /** Optional compact metadata pills beside countLabel (e.g. genre count, duration, offline) that crop first when space runs out. */
  metaPills?: string[];
  /** Optional inline editorial stats strip. */
  statsStrip?: ReactNode;
  /** Optional subtle metadata line (e.g. Local Only / Live search badges). */
  subtitle?: ReactNode;
  /** Compact primary icon actions rendered inline beside the title (Play, Shuffle, Queue, Download). */
  primaryActions?: ReactNode;
  /** Compact right-aligned header actions (View switcher: List / Grid / CD / Folder). */
  headerActions?: ReactNode;
  /** Optional compact underline tab bar (e.g. Tracks · Albums · Artists). */
  underlineTabs?: SubpageUnderlineTab[];
  activeTabId?: string;
  onTabChange?: (tabId: string) => void;
  tabsAriaLabel?: string;
  /** Search input value & setter (renders as a compact icon that expands into a bar on click). */
  searchValue: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel?: string;
  /** Sort control pill rendered beside the A–Z letters strip (or inline when no letters). */
  sortControl?: ReactNode;
  /** Primary filter controls rendered beside search/filters. */
  filters?: ReactNode;
  /** Secondary filters folded into the compact Filters popover next to Search. */
  secondaryFilters?: ReactNode;
  /** Use a wider multi-column floating dropdown for rich track filter grids. */
  secondaryFiltersWide?: boolean;
  /** Active count badge shown on the Filters pill when > 0. */
  activeSecondaryFilterCount?: number;
  /** Optional extra row (e.g. active filter chips or status line). */
  extraRow?: ReactNode;
  /** Optional A–Z bookshelf filter bar with clear horizontal scroll arrows & edge fades. */
  letterValue?: string;
  onLetterChange?: (letter: string) => void;
  letterAriaLabel?: string;
  /** Optional trailing status indicator rendered at the end of the A–Z strip. */
  letterTrailing?: ReactNode;
}

/**
 * Unified compact 2.8 browse header template shared across
 * Tracks, Favorites, Albums, Artists, and Playlists.
 * Condenses actions into crisp icon buttons, expandable search, a Filters popover,
 * a Sort pill beside the A–Z strip, and explicit horizontal scroll arrows for A–Z letters.
 */
export function SubpageToolbar({
  title,
  countLabel,
  metaPills,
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
  sortControl,
  filters,
  secondaryFilters,
  secondaryFiltersWide = false,
  activeSecondaryFilterCount = 0,
  extraRow,
  letterValue,
  onLetterChange,
  letterAriaLabel = "Filter by starting letter",
  letterTrailing,
}: SubpageToolbarProps) {
  const [searchExpanded, setSearchExpanded] = useState(Boolean(searchValue));
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const secondaryWrapRef = useRef<HTMLDivElement>(null);
  const letterScrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const isSearchOpen = searchExpanded || searchValue.length > 0;

  const syncLetterScrollState = () => {
    const el = letterScrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };

  useEffect(() => {
    syncLetterScrollState();
    const el = letterScrollRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncLetterScrollState) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [letterValue]);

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

  const scrollLettersBy = (delta: number) => {
    const el = letterScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: "smooth" });
  };

  const hasLetters = letterValue !== undefined && Boolean(onLetterChange);

  return (
    <header
      data-testid="editorial-browse-header"
      className="@container space-y-2 rounded-2xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-2.5 sm:px-4"
    >
      {/* Row 1: Title + Progressively Cropping Pills (Left) | Search + Filters + Resync + Views (Right) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Left: Title + Count Pill + Genre/Extra Data Pills (crop extra pills first when space tightens) */}
        <div
          className={`flex min-w-0 items-center gap-1.5 overflow-hidden ${
            isSearchOpen ? "hidden @md:flex @md:flex-1" : "flex-1"
          }`}
        >
          <h1 className="shrink-0 truncate text-lg font-black tracking-tight text-white @xl:text-xl">
            {title}
          </h1>
          {countLabel && (
            <span className="ui-pill-single hidden shrink-0 rounded-full border border-white/[0.08] bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-zinc-300 @sm:inline-flex">
              {countLabel}
            </span>
          )}
          {metaPills?.map((pill, idx) => (
            <span
              key={`${pill}-${idx}`}
              className={`ui-pill-single shrink-0 rounded-full border border-white/[0.07] bg-white/[0.04] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-zinc-400 ${
                idx === 0 ? "hidden @xl:inline-flex" : "hidden @2xl:inline-flex"
              }`}
            >
              {pill}
            </span>
          ))}
        </div>

        {/* Right: Expandable Search + Filters Pill + Resync + View Switcher */}
        <div
          className={`flex items-center justify-end gap-1.5 ${
            isSearchOpen ? "min-w-0 flex-1 @md:flex-none" : "shrink-0"
          }`}
        >
          {isSearchOpen ? (
            <div className="relative min-w-0 flex-1 transition-all @md:w-56 @md:flex-none">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchValue}
                onChange={(e) => onSearchChange(e.target.value)}
                onBlur={() => {
                  if (!searchValue.trim()) setSearchExpanded(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    onSearchChange("");
                    setSearchExpanded(false);
                  }
                }}
                placeholder={searchPlaceholder}
                aria-label={searchAriaLabel ?? searchPlaceholder}
                className="h-8 w-full min-w-0 rounded-full border border-violet-400/40 bg-white/[0.06] pl-8 pr-7 text-xs text-white placeholder-zinc-400 outline-none focus:border-violet-400/75"
              />
              <button
                type="button"
                onClick={() => {
                  onSearchChange("");
                  setSearchExpanded(false);
                }}
                aria-label={searchValue ? "Clear search" : "Close search"}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 transition hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-testid="subpage-search-toggle"
              aria-label={searchAriaLabel ?? searchPlaceholder}
              title={searchPlaceholder}
              onClick={() => {
                setSearchExpanded(true);
                requestAnimationFrame(() => searchInputRef.current?.focus());
              }}
              className="ui-pressable inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.09] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          )}

          {filters}

          {secondaryFilters && (
            <div ref={secondaryWrapRef} className="relative shrink-0">
              <button
                type="button"
                aria-expanded={secondaryOpen}
                aria-label="Filters"
                title="Filters"
                onClick={() => setSecondaryOpen((v) => !v)}
                className={`ui-pressable inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-medium ${
                  secondaryOpen || activeSecondaryFilterCount > 0
                    ? "border-violet-400/45 bg-violet-500/20 text-violet-100"
                    : "border-white/[0.09] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span className="hidden @lg:inline">Filters</span>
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
                <>
                  {/* Mobile tap-outside backdrop */}
                  <div
                    aria-hidden="true"
                    onClick={() => setSecondaryOpen(false)}
                    className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[1px] sm:hidden"
                  />
                  <div
                    className={
                      secondaryFiltersWide
                        ? "fixed inset-x-3 top-16 z-50 mx-auto max-h-[76dvh] w-auto max-w-xl overflow-y-auto rounded-2xl border border-white/12 bg-[#12131f]/98 p-3.5 shadow-2xl shadow-black/85 backdrop-blur-2xl sm:inset-auto sm:mx-0 sm:absolute sm:right-0 sm:top-full sm:mt-1.5 sm:w-[34rem]"
                        : "fixed inset-x-4 top-20 z-50 mx-auto flex max-h-[70dvh] w-auto max-w-sm flex-col gap-2 overflow-y-auto rounded-2xl border border-white/12 bg-[#12131f]/98 p-3 shadow-2xl shadow-black/85 backdrop-blur-2xl sm:inset-auto sm:mx-0 sm:absolute sm:right-0 sm:top-full sm:mt-1.5 sm:w-64 sm:rounded-xl sm:p-2.5 [&>select]:w-full [&>select]:max-w-none"
                    }
                  >
                    <div className="mb-2 flex items-center justify-between border-b border-white/[0.08] pb-2 sm:mb-1.5 sm:pb-1.5">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-300">
                        Filters
                      </span>
                      <button
                        type="button"
                        onClick={() => setSecondaryOpen(false)}
                        aria-label="Close filters"
                        title="Close filters"
                        className="ui-pressable inline-flex h-7 w-7 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-300 hover:bg-white/[0.14] hover:text-white"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {secondaryFilters}
                  </div>
                </>
              )}
            </div>
          )}

          {headerActions && (
            <div className="flex shrink-0 items-center gap-1">{headerActions}</div>
          )}
        </div>
      </div>

      {/* Row 2: Action Buttons (Play, Shuffle, Queue, Download, etc.) on their own clean row */}
      {primaryActions && (
        <div className="flex flex-wrap items-center gap-1.5">{primaryActions}</div>
      )}

      {/* Optional subtle inline metadata/stats line (only if provided and non-empty) */}
      {(statsStrip || subtitle) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
          {statsStrip}
          {subtitle}
        </div>
      )}

      {/* Optional Compact Underline Tab Bar */}
      {underlineTabs && underlineTabs.length > 0 && onTabChange && (
        <div
          role="tablist"
          aria-label={tabsAriaLabel}
          className="flex flex-nowrap items-center gap-4 overflow-x-auto border-b border-white/[0.06] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                className={`ui-pressable relative -mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 pb-1.5 pt-0.5 text-xs font-semibold ${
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

      {extraRow}

      {/* Row 2: Sort Pill beside Scrollable A–Z Bookshelf Strip with Clear Scroll Chevrons */}
      {(hasLetters || sortControl) && (
        <div className="flex items-center gap-2">
          {sortControl && <div className="shrink-0">{sortControl}</div>}

          {hasLetters && (
            <div className="relative flex min-w-0 flex-1 items-center">
              {canScrollLeft && (
                <button
                  type="button"
                  aria-label="Scroll letters left"
                  onClick={() => scrollLettersBy(-180)}
                  className="ui-pressable absolute left-0 z-10 flex h-6 w-6 items-center justify-center rounded-full border border-white/[0.12] bg-[#12131f]/95 text-zinc-200 shadow-md hover:border-violet-400/50 hover:text-white"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              )}

              <div
                ref={letterScrollRef}
                role="group"
                aria-label={letterAriaLabel}
                onScroll={syncLetterScrollState}
                className={`flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
                  canScrollLeft ? "pl-7" : ""
                } ${canScrollRight ? "pr-7" : ""}`}
              >
                {SUBPAGE_LETTERS.map((l) => {
                  const active = letterValue === l;
                  return (
                    <button
                      key={l}
                      type="button"
                      data-touch-target="inline"
                      onClick={() => onLetterChange!(l)}
                      className={`ui-pressable h-6 shrink-0 rounded-md px-1.5 text-[11px] font-medium ${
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

              {canScrollRight && (
                <button
                  type="button"
                  aria-label="Scroll letters right"
                  onClick={() => scrollLettersBy(180)}
                  className="ui-pressable absolute right-0 z-10 flex h-6 w-6 items-center justify-center rounded-full border border-white/[0.12] bg-[#12131f]/95 text-zinc-200 shadow-md hover:border-violet-400/50 hover:text-white"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </header>
  );
}

/** Shared compact select styling matching SubpageToolbar's unified pill design. */
export const SUBPAGE_SELECT_CLASS =
  "h-7 max-w-[144px] shrink-0 truncate rounded-full border border-white/[0.1] bg-[#151622] px-2.5 text-[11px] font-medium text-zinc-200 outline-none transition hover:border-white/[0.18] focus:border-violet-500/60";

/** Shared compact toggle/action button styling matching SubpageToolbar's unified h-8 design. */
export const SUBPAGE_BTN_CLASS =
  "ui-pressable inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.09] bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 hover:bg-white/[0.09] hover:text-white";

/** Shared compact icon-only action button (Shuffle, Queue, Download, etc.). */
export const SUBPAGE_ICON_BTN_CLASS =
  "ui-pressable inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.09] bg-white/[0.04] text-zinc-200 hover:bg-white/[0.1] hover:text-white disabled:opacity-45";

/** Shared primary icon-only Play button for compact headers. */
export const SUBPAGE_PRIMARY_ICON_BTN_CLASS =
  "ui-pressable inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white shadow-sm shadow-violet-600/25 hover:bg-violet-500 disabled:opacity-45";

/** Shared primary CTA button styling for editorial browse headers. */
export const SUBPAGE_PRIMARY_BTN_CLASS =
  "ui-pressable inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-violet-600 px-3 text-xs font-semibold text-white shadow-sm shadow-violet-600/20 hover:bg-violet-500 disabled:opacity-45";

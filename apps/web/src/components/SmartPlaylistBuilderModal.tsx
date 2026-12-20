import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Play, Plus, Save, Sparkles, Trash2, X } from "lucide-react";
import {
  evaluateSmartPlaylist,
  exportToNavidromeNsp,
  SMART_PLAYLIST_PRESETS,
  type SmartPlaylistDefinition,
  type SmartRule,
  type SmartRuleField,
  type SmartRuleOperator,
  type SmartSortField,
} from "../lib/smartPlaylist";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

interface SmartPlaylistBuilderModalProps {
  open: boolean;
  initial?: SmartPlaylistDefinition | null;
  onClose: () => void;
  onSave: (def: SmartPlaylistDefinition) => void;
}

const FIELD_OPTIONS: { value: SmartRuleField; label: string; kind: "number" | "text" | "bool" }[] = [
  { value: "bpm", label: "BPM", kind: "number" },
  { value: "year", label: "Year", kind: "number" },
  { value: "codec", label: "Codec / Format", kind: "text" },
  { value: "rating", label: "Rating (0–5)", kind: "number" },
  { value: "plays", label: "Play Count", kind: "number" },
  { value: "genre", label: "Genre", kind: "text" },
  { value: "durationSecs", label: "Duration (sec)", kind: "number" },
  { value: "starred", label: "Favorited", kind: "bool" },
  { value: "offline", label: "Offline Cached", kind: "bool" },
  { value: "artist", label: "Artist", kind: "text" },
  { value: "title", label: "Title", kind: "text" },
  { value: "album", label: "Album", kind: "text" },
];

const NUMERIC_OPS: { value: SmartRuleOperator; label: string }[] = [
  { value: "gte", label: ">=" },
  { value: "gt", label: ">" },
  { value: "lte", label: "<=" },
  { value: "lt", label: "<" },
  { value: "eq", label: "=" },
  { value: "neq", label: "!=" },
];

const TEXT_OPS: { value: SmartRuleOperator; label: string }[] = [
  { value: "contains", label: "contains" },
  { value: "not_contains", label: "does not contain" },
  { value: "eq", label: "equals" },
  { value: "neq", label: "not equals" },
];

export function SmartPlaylistBuilderModal({
  open,
  initial,
  onClose,
  onSave,
}: SmartPlaylistBuilderModalProps) {
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [name, setName] = useState(initial?.name ?? "My Smart Playlist");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [match, setMatch] = useState<"all" | "any">(initial?.match ?? "all");
  const [rules, setRules] = useState<SmartRule[]>(
    initial?.rules?.length
      ? initial.rules
      : [{ id: "rule-1", field: "rating", operator: "gte", value: "4" }]
  );
  const [sortBy, setSortBy] = useState<SmartSortField>(initial?.sortBy ?? "plays");
  const [sortDir, setSortDir] = useState<"asc" | "desc">(initial?.sortDir ?? "desc");
  const [limit, setLimit] = useState(initial?.limit ?? 50);
  const [snapshotting, setSnapshotting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(initial?.name ?? "My Smart Playlist");
    setDescription(initial?.description ?? "");
    setMatch(initial?.match ?? "all");
    setRules(
      initial?.rules?.length
        ? initial.rules
        : [{ id: "rule-1", field: "rating", operator: "gte", value: "4" }]
    );
    setSortBy(initial?.sortBy ?? "plays");
    setSortDir(initial?.sortDir ?? "desc");
    setLimit(initial?.limit ?? 50);
  }, [open, initial]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const draft: SmartPlaylistDefinition = useMemo(
    () => ({
      id: initial?.id ?? `sp-${Date.now().toString(36)}`,
      name: name.trim() || "Untitled Smart Playlist",
      description: description.trim() || undefined,
      match,
      rules,
      sortBy,
      sortDir,
      limit: Math.max(1, Math.min(1000, Number(limit) || 50)),
      updatedAt: Date.now(),
    }),
    [initial?.id, name, description, match, rules, sortBy, sortDir, limit]
  );

  const matchedTracks = useMemo(() => evaluateSmartPlaylist(draft, tracks), [draft, tracks]);

  if (!open) return null;

  const updateRule = (id: string, patch: Partial<SmartRule>) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...patch };
        if (patch.field) {
          const meta = FIELD_OPTIONS.find((f) => f.value === patch.field);
          if (meta?.kind === "bool") {
            next.operator = "eq";
            next.value = "true";
          } else if (meta?.kind === "text") {
            next.operator = "contains";
            next.value = "";
          } else {
            next.operator = "gte";
            next.value = "";
          }
        }
        return next;
      })
    );
  };

  const handleExportNsp = () => {
    const json = exportToNavidromeNsp(draft);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${draft.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "smart-playlist"}.nsp`;
    a.click();
    URL.revokeObjectURL(url);
    notify(`Exported "${draft.name}.nsp"`, { tone: "success" });
  };

  const handleSaveSnapshot = async () => {
    if (matchedTracks.length === 0 || snapshotting) return;
    setSnapshotting(true);
    try {
      await createServerPlaylist(
        `${draft.name} (Snapshot)`,
        matchedTracks.map((t) => t.id)
      );
      notify(`Saved ${matchedTracks.length} tracks to Navidrome playlist`, { tone: "success" });
    } catch {
      notify("Could not save snapshot playlist", { tone: "warning" });
    } finally {
      setSnapshotting(false);
    }
  };

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Smart Playlist Builder"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center bg-black/75 p-3 backdrop-blur-md"
    >
      <div className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-white/[0.12] bg-[#0f101a]/98 p-5 shadow-2xl shadow-black/90">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">Smart Playlist Builder</h2>
              <p className="text-xs text-zinc-400">
                Dynamic rules evaluated live · {matchedTracks.length} matching track
                {matchedTracks.length === 1 ? "" : "s"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Smart Playlist Builder"
            className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Quick Presets */}
        <div className="mb-4 flex flex-wrap gap-1.5">
          {SMART_PLAYLIST_PRESETS.map((preset) => (
            <button
              key={preset.name}
              type="button"
              onClick={() => {
                setName(preset.name);
                setDescription(preset.description ?? "");
                setMatch(preset.match);
                setRules(preset.rules.map((r, i) => ({ ...r, id: `preset-${i}-${Date.now()}` })));
                setSortBy(preset.sortBy);
                setSortDir(preset.sortDir);
                setLimit(preset.limit);
              }}
              className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white"
            >
              + {preset.name}
            </button>
          ))}
        </div>

        {/* Name + Match mode */}
        <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-400">Playlist Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400/60"
              placeholder="e.g. Late Night Lossless"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-400">Match Mode</label>
            <div className="flex gap-1.5">
              {(["all", "any"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMatch(m)}
                  className={`flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                    match === m
                      ? "border-violet-400/60 bg-violet-500/20 text-white"
                      : "border-white/10 bg-white/[0.04] text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  Match {m.toUpperCase()} rules
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Rules */}
        <div className="mb-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Rules
            </span>
            <button
              type="button"
              onClick={() =>
                setRules((prev) => [
                  ...prev,
                  { id: `rule-${Date.now()}`, field: "genre", operator: "contains", value: "" },
                ])
              }
              className="inline-flex items-center gap-1 rounded-lg bg-violet-500/20 px-2.5 py-1 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/30"
            >
              <Plus className="h-3 w-3" /> Add Rule
            </button>
          </div>
          {rules.map((rule) => {
            const meta = FIELD_OPTIONS.find((f) => f.value === rule.field) ?? FIELD_OPTIONS[0];
            const ops = meta.kind === "number" ? NUMERIC_OPS : meta.kind === "bool" ? [{ value: "eq" as const, label: "is" }] : TEXT_OPS;
            return (
              <div key={rule.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] p-2">
                <select
                  aria-label="Rule field"
                  value={rule.field}
                  onChange={(e) => updateRule(rule.id, { field: e.target.value as SmartRuleField })}
                  className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-zinc-100"
                >
                  {FIELD_OPTIONS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Rule operator"
                  value={rule.operator}
                  onChange={(e) => updateRule(rule.id, { operator: e.target.value as SmartRuleOperator })}
                  className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-zinc-100"
                >
                  {ops.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {meta.kind === "bool" ? (
                  <select
                    aria-label="Rule value"
                    value={rule.value}
                    onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                    className="flex-1 rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-zinc-100"
                  >
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                ) : (
                  <input
                    aria-label="Rule value"
                    type={meta.kind === "number" ? "number" : "text"}
                    value={rule.value}
                    onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                    placeholder={meta.kind === "number" ? "0" : "value…"}
                    className="min-w-[110px] flex-1 rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white outline-none focus:border-violet-400/60"
                  />
                )}
                <button
                  type="button"
                  disabled={rules.length <= 1}
                  onClick={() => setRules((prev) => prev.filter((r) => r.id !== rule.id))}
                  aria-label="Remove rule"
                  className="rounded-lg p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-30"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Sort & Limit */}
        <div className="mb-4 grid grid-cols-3 gap-2">
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Sort By</label>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SmartSortField)}
              className="w-full rounded-xl border border-white/10 bg-[#141522] px-2.5 py-2 text-xs text-zinc-100"
            >
              <option value="plays">Play Count</option>
              <option value="rating">Rating</option>
              <option value="bpm">BPM</option>
              <option value="year">Year</option>
              <option value="title">Title</option>
              <option value="durationSecs">Duration</option>
              <option value="random">Random</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Order</label>
            <select
              value={sortDir}
              onChange={(e) => setSortDir(e.target.value as "asc" | "desc")}
              className="w-full rounded-xl border border-white/10 bg-[#141522] px-2.5 py-2 text-xs text-zinc-100"
            >
              <option value="desc">Descending</option>
              <option value="asc">Ascending</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Track Limit</label>
            <input
              type="number"
              min={1}
              max={1000}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-[#141522] px-2.5 py-2 text-xs text-white"
            />
          </div>
        </div>

        {/* Live Preview */}
        <div className="mb-4 max-h-36 overflow-y-auto rounded-2xl border border-white/[0.07] bg-black/25 p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Live Preview ({matchedTracks.length} tracks)
          </div>
          {matchedTracks.length === 0 ? (
            <div className="py-4 text-center text-xs text-zinc-500">No tracks match these rules yet.</div>
          ) : (
            <div className="space-y-1">
              {matchedTracks.slice(0, 8).map((t) => (
                <div key={t.id} className="flex items-center justify-between gap-2 text-xs text-zinc-300">
                  <span className="truncate font-medium">{t.title}</span>
                  <span className="shrink-0 text-[11px] text-zinc-500">{t.artist}</span>
                </div>
              ))}
              {matchedTracks.length > 8 && (
                <div className="pt-1 text-[11px] text-zinc-500">
                  + {matchedTracks.length - 8} more tracks…
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={handleExportNsp}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/[0.1]"
            >
              <Download className="h-3.5 w-3.5" /> Export .nsp
            </button>
            <button
              type="button"
              disabled={matchedTracks.length === 0 || snapshotting}
              onClick={() => void handleSaveSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/[0.1] disabled:opacity-40"
            >
              <Save className="h-3.5 w-3.5" /> Snapshot to Navidrome
            </button>
          </div>
          <div className="flex gap-2">
            {matchedTracks.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  playTrack(matchedTracks[0], matchedTracks);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30"
              >
                <Play className="h-3.5 w-3.5 fill-current" /> Play Now
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onSave(draft);
                onClose();
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500"
            >
              Save Smart Playlist
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}

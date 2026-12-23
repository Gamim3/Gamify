import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Plug,
  RefreshCw,
  Search,
  Send,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEmifyStore } from "../store/useEmifyStore";
import type {
  GamifyPluginManifest,
  GamifyPluginUiFormSection,
  GamifyPluginUiJsonSection,
  GamifyPluginUiListSection,
  GamifyPluginUiSearchSection,
} from "../lib/pluginRegistry";
import { invokePluginSidecar } from "../lib/pluginSidecarClient";
import { toSafeExternalHttpUrl } from "../lib/safeUrl";

interface ExternalPluginViewProps {
  plugin: GamifyPluginManifest;
}

function resolveTemplateValue(
  template: string,
  item: Record<string, unknown>,
  options: Record<string, string | boolean>
): string | boolean {
  const exactOption = template.match(/^\{\{option\.([a-zA-Z0-9_.-]+)\}\}$/);
  if (exactOption) {
    const val = options[exactOption[1]];
    return val !== undefined ? val : "";
  }
  return template.replace(/\{\{(item|option)\.([a-zA-Z0-9_.-]+)\}\}/g, (_m, scope, key) => {
    const src = scope === "item" ? item : options;
    const raw = src[key];
    return raw === undefined || raw === null ? "" : String(raw);
  });
}

function resolvePathTemplate(template: string, item: Record<string, unknown>): string {
  return template.replace(/\{\{item\.([a-zA-Z0-9_.-]+)\}\}/g, (_m, key) => {
    const raw = item[key];
    return encodeURIComponent(raw === undefined || raw === null ? "" : String(raw));
  });
}

function extractArrayItems(data: unknown, itemsKey?: string): Array<Record<string, unknown>> {
  let raw: unknown = data;
  if (itemsKey && data && typeof data === "object" && !Array.isArray(data)) {
    raw = (data as Record<string, unknown>)[itemsKey];
  } else if (!Array.isArray(data) && data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    raw = obj.items ?? obj.results ?? obj.jobs ?? obj.subscriptions ?? [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
}

function FormActionBlock({
  pluginId,
  section,
}: {
  pluginId: string;
  section: GamifyPluginUiFormSection;
}) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const f of section.fields) {
      if (f.defaultValue !== undefined) {
        init[f.key] = f.defaultValue;
      } else if (f.type === "toggle") {
        init[f.key] = false;
      } else if (f.type === "select" && f.options?.length) {
        init[f.key] = f.options[0];
      } else {
        init[f.key] = "";
      }
    }
    return init;
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    for (const f of section.fields) {
      if (f.required && !String(values[f.key] ?? "").trim()) {
        setError(`${f.label} is required.`);
        return;
      }
    }
    setBusy(true);
    try {
      const res = await invokePluginSidecar(
        pluginId,
        serverConfig,
        gciToolsetEnabled,
        section.path,
        section.method ?? "POST",
        values
      );
      if (!res.ok) {
        setError(res.error ?? "Action failed.");
      } else {
        const msg =
          res.data &&
          typeof res.data === "object" &&
          "message" in (res.data as Record<string, unknown>)
            ? String((res.data as Record<string, unknown>).message)
            : "Request submitted.";
        setNotice(msg);
        setValues((prev) => {
          const next = { ...prev };
          for (const f of section.fields) {
            if (f.type === "text" || f.type === "url") next[f.key] = "";
          }
          return next;
        });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl">
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-white">{section.title}</h3>
        {section.description && (
          <p className="mt-0.5 text-xs text-zinc-400">{section.description}</p>
        )}
      </div>
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {section.fields.map((field) => {
            if (field.type === "toggle") {
              return (
                <label
                  key={field.key}
                  className="flex items-center gap-2.5 self-end rounded-xl border border-white/[0.07] bg-black/25 px-3 py-2 text-xs text-zinc-200"
                >
                  <input
                    type="checkbox"
                    checked={Boolean(values[field.key])}
                    onChange={(e) =>
                      setValues((prev) => ({ ...prev, [field.key]: e.target.checked }))
                    }
                    className="h-4 w-4 rounded accent-[var(--accent-primary,#6366f1)]"
                  />
                  <span>{field.label}</span>
                </label>
              );
            }
            if (field.type === "select") {
              return (
                <label key={field.key} className="block text-xs text-zinc-300">
                  <span className="mb-1 block font-medium text-zinc-400">{field.label}</span>
                  <select
                    value={String(values[field.key] ?? "")}
                    onChange={(e) =>
                      setValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    className="w-full rounded-xl border border-white/[0.08] bg-black/35 px-3 py-2 text-xs text-white outline-none focus:border-white/25"
                  >
                    {(field.options ?? []).map((opt) => (
                      <option key={opt} value={opt} className="bg-zinc-900">
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }
            return (
              <label key={field.key} className="block text-xs text-zinc-300 sm:col-span-2">
                <span className="mb-1 block font-medium text-zinc-400">{field.label}</span>
                <input
                  type={field.type === "url" ? "url" : "text"}
                  value={String(values[field.key] ?? "")}
                  placeholder={field.placeholder}
                  required={field.required}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  className="w-full rounded-xl border border-white/[0.08] bg-black/35 px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-white/25"
                />
              </label>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary,#6366f1)] px-4 py-2 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            {section.submitLabel}
          </button>
          {notice && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {notice}
            </span>
          )}
          {error && (
            <span className="inline-flex items-center gap-1 text-xs text-rose-400">
              <XCircle className="h-3.5 w-3.5" />
              {error}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

function SearchActionBlock({
  pluginId,
  section,
}: {
  pluginId: string;
  section: GamifyPluginUiSearchSection;
}) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const opt of section.options ?? []) {
      if (opt.defaultValue !== undefined) init[opt.key] = opt.defaultValue;
      else if (opt.type === "toggle") init[opt.key] = false;
      else if (opt.options?.length) init[opt.key] = opt.options[0];
      else init[opt.key] = "";
    }
    return init;
  });
  const [results, setResults] = useState<Array<Record<string, unknown>>>([]);
  const [searching, setSearching] = useState(false);
  const [actingIndex, setActingIndex] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    setError(null);
    setNotice(null);
    try {
      const qs = new URLSearchParams();
      qs.set(section.queryParam || "q", q);
      for (const opt of section.options ?? []) {
        if (opt.includeInSearch && options[opt.key] !== undefined) {
          qs.set(opt.key, String(options[opt.key]));
        }
      }
      const sep = section.searchPath.includes("?") ? "&" : "?";
      const res = await invokePluginSidecar(
        pluginId,
        serverConfig,
        gciToolsetEnabled,
        `${section.searchPath}${sep}${qs.toString()}`,
        "GET"
      );
      if (!res.ok) {
        setError(res.error ?? "Search failed.");
        setResults([]);
      } else {
        const items = extractArrayItems(res.data, section.resultsKey);
        setResults(items);
        if (items.length === 0) setNotice("No results found.");
      }
    } finally {
      setSearching(false);
    }
  };

  const handleItemAction = async (item: Record<string, unknown>, idx: number) => {
    setActingIndex(idx);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {};
      if (section.actionPayloadMap) {
        for (const [k, tpl] of Object.entries(section.actionPayloadMap)) {
          payload[k] = resolveTemplateValue(tpl, item, options);
        }
      } else {
        Object.assign(payload, item, options);
      }
      const res = await invokePluginSidecar(
        pluginId,
        serverConfig,
        gciToolsetEnabled,
        section.actionPath,
        section.actionMethod ?? "POST",
        payload
      );
      if (!res.ok) {
        setError(res.error ?? "Action failed.");
      } else {
        const label = String(item.title ?? item.name ?? "Item");
        setNotice(`Submitted "${label}".`);
      }
    } finally {
      setActingIndex(null);
    }
  };

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl">
      <h3 className="mb-3 text-sm font-semibold text-white">{section.title}</h3>
      <form onSubmit={handleSearch} className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={section.placeholder ?? "Search…"}
            className="w-full rounded-xl border border-white/[0.08] bg-black/35 py-2 pl-9 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-white/25"
          />
        </div>
        {(section.options ?? []).map((opt) =>
          opt.type === "select" ? (
            <select
              key={opt.key}
              aria-label={opt.label}
              value={String(options[opt.key] ?? "")}
              onChange={(e) => setOptions((prev) => ({ ...prev, [opt.key]: e.target.value }))}
              className="rounded-xl border border-white/[0.08] bg-black/35 px-3 py-2 text-xs text-white outline-none"
            >
              {(opt.options ?? []).map((choice) => (
                <option key={choice} value={choice} className="bg-zinc-900">
                  {choice}
                </option>
              ))}
            </select>
          ) : (
            <label
              key={opt.key}
              className="flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-black/30 px-3 py-2 text-xs text-zinc-200"
            >
              <input
                type="checkbox"
                checked={Boolean(options[opt.key])}
                onChange={(e) =>
                  setOptions((prev) => ({ ...prev, [opt.key]: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-[var(--accent-primary,#6366f1)]"
              />
              <span>{opt.label}</span>
            </label>
          )
        )}
        <button
          type="submit"
          disabled={searching}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary,#6366f1)] px-4 py-2 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-50"
        >
          {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          Search
        </button>
      </form>

      {notice && <p className="mt-2.5 text-xs text-emerald-400">{notice}</p>}
      {error && <p className="mt-2.5 text-xs text-rose-400">{error}</p>}

      {results.length > 0 && (
        <div className="mt-4 divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-black/20">
          {results.map((item, idx) => {
            const title = String(item.title ?? item.name ?? item.id ?? `Result ${idx + 1}`);
            const subtitle = [item.artist, item.uploader, item.channel, item.album, item.duration]
              .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
              .map(String)
              .join(" · ");
            const safeUrl = toSafeExternalHttpUrl(
              typeof item.url === "string" ? item.url : undefined
            );
            const thumb = toSafeExternalHttpUrl(
              typeof item.thumbnail === "string" ? item.thumbnail : undefined
            );
            return (
              <div
                key={`${title}-${idx}`}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-3">
                  {thumb && (
                    <img
                      src={thumb}
                      alt=""
                      className="h-10 w-10 shrink-0 rounded-lg object-cover bg-white/5"
                      loading="lazy"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <p className="truncate text-xs font-semibold text-white">{title}</p>
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-zinc-500 hover:text-zinc-200"
                          title="Open source link"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                    {subtitle && <p className="truncate text-[11px] text-zinc-400">{subtitle}</p>}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={actingIndex === idx}
                  onClick={() => void handleItemAction(item, idx)}
                  className="shrink-0 rounded-lg border border-white/[0.1] bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  {actingIndex === idx ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    section.actionLabel
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function LiveListBlock({
  pluginId,
  section,
}: {
  pluginId: string;
  section: GamifyPluginUiListSection;
}) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await invokePluginSidecar(
      pluginId,
      serverConfig,
      gciToolsetEnabled,
      section.path,
      "GET"
    );
    if (!res.ok) {
      setError(res.error ?? "Failed to load list.");
    } else {
      setError(null);
      setItems(extractArrayItems(res.data, section.itemsKey));
    }
    setLoading(false);
  }, [pluginId, serverConfig, gciToolsetEnabled, section.path, section.itemsKey]);

  useEffect(() => {
    void refresh();
    if (!section.pollIntervalMs) return;
    const id = window.setInterval(() => {
      void refresh();
    }, section.pollIntervalMs);
    return () => window.clearInterval(id);
  }, [refresh, section.pollIntervalMs]);

  const handleHeaderAction = async () => {
    if (!section.headerAction) return;
    await invokePluginSidecar(
      pluginId,
      serverConfig,
      gciToolsetEnabled,
      section.headerAction.path,
      section.headerAction.method
    );
    void refresh();
  };

  const handleItemAction = async (item: Record<string, unknown>) => {
    if (!section.itemAction) return;
    const path = resolvePathTemplate(section.itemAction.pathTemplate, item);
    await invokePluginSidecar(
      pluginId,
      serverConfig,
      gciToolsetEnabled,
      path,
      section.itemAction.method
    );
    void refresh();
  };

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">{section.title}</h3>
        <div className="flex items-center gap-2">
          {section.headerAction && items.length > 0 && (
            <button
              type="button"
              onClick={() => void handleHeaderAction()}
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
            >
              {section.headerAction.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => void refresh()}
            className="rounded-lg border border-white/[0.08] bg-white/[0.04] p-1.5 text-zinc-400 hover:text-white"
            title="Refresh"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && <p className="mb-2 text-xs text-rose-400">{error}</p>}

      {items.length === 0 ? (
        <p className="text-xs text-zinc-500">{section.emptyText ?? "No items."}</p>
      ) : (
        <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-black/20">
          {items.map((item, idx) => {
            const title = String(item.title ?? item.name ?? item.url ?? item.id ?? `#${idx + 1}`);
            const status = item.status ? String(item.status) : undefined;
            const detail = String(
              item.message ?? item.error ?? item.format ?? item.updatedAt ?? item.createdAt ?? ""
            );
            return (
              <div
                key={String(item.id ?? idx)}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-xs font-medium text-white">{title}</p>
                    {status && (
                      <span className="shrink-0 rounded-full border border-white/[0.1] bg-white/[0.06] px-2 py-0.5 text-[10px] uppercase tracking-wider text-zinc-300">
                        {status}
                      </span>
                    )}
                  </div>
                  {detail && <p className="mt-0.5 truncate text-[11px] text-zinc-400">{detail}</p>}
                </div>
                {section.itemAction && (
                  <button
                    type="button"
                    onClick={() => void handleItemAction(item)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-rose-500/20 hover:text-rose-200"
                  >
                    <Trash2 className="h-3 w-3" />
                    {section.itemAction.label}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function JsonPanelBlock({
  pluginId,
  section,
}: {
  pluginId: string;
  section: GamifyPluginUiJsonSection;
}) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const [data, setData] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    const res = await invokePluginSidecar(
      pluginId,
      serverConfig,
      gciToolsetEnabled,
      section.path,
      "GET"
    );
    if (!res.ok) {
      setError(res.error ?? "Request failed.");
    } else {
      setError(null);
      setData(res.data ?? null);
    }
    setLoading(false);
  }, [pluginId, serverConfig, gciToolsetEnabled, section.path]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-zinc-400" />
          <h3 className="text-sm font-semibold text-white">{section.title}</h3>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-xs text-zinc-300 hover:text-white"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          {section.refreshLabel ?? "Refresh"}
        </button>
      </div>
      {error ? (
        <p className="text-xs text-rose-400">{error}</p>
      ) : (
        <pre className="max-h-96 overflow-auto rounded-xl border border-white/[0.06] bg-black/40 p-3.5 font-mono text-[11px] leading-relaxed text-zinc-200">
          {data !== null ? JSON.stringify(data, null, 2) : "Loading…"}
        </pre>
      )}
    </section>
  );
}

export function ExternalPluginView({ plugin }: ExternalPluginViewProps) {
  const uiView = plugin.uiView;
  if (!uiView) return null;

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.1] bg-white/[0.06] text-white">
            <Plug className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold tracking-tight text-white">
              {uiView.title ?? plugin.name}
            </h1>
            <p className="mt-0.5 text-xs text-zinc-400">
              {uiView.subtitle ?? plugin.description ?? "Gamify API v2 External Plugin"}
            </p>
          </div>
        </div>
        <span className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 font-mono text-[10px] text-zinc-400">
          {plugin.id} · v{plugin.version}
        </span>
      </header>

      <div className="space-y-4">
        {uiView.sections.map((section) => {
          if (section.type === "form-action") {
            return <FormActionBlock key={section.id} pluginId={plugin.id} section={section} />;
          }
          if (section.type === "search-action") {
            return <SearchActionBlock key={section.id} pluginId={plugin.id} section={section} />;
          }
          if (section.type === "live-list") {
            return <LiveListBlock key={section.id} pluginId={plugin.id} section={section} />;
          }
          if (section.type === "json-panel") {
            return <JsonPanelBlock key={section.id} pluginId={plugin.id} section={section} />;
          }
          return null;
        })}
      </div>
    </div>
  );
}

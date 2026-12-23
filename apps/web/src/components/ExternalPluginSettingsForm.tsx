import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Check,
  Eye,
  EyeOff,
  Loader2,
  RotateCcw,
  Save,
  ShieldCheck,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  hydratePluginSecretSettings,
  loadPluginSettings,
  normalizeRelativeActionPath,
  resetPluginSettings,
  savePluginSettings,
  testExternalPluginConnection,
  validateExternalPluginUrl,
  type GamifyPluginManifest,
  type GamifyPluginSettingsValues,
} from "../lib/pluginRegistry";
import { invokePluginSidecar } from "../lib/pluginSidecarClient";
import { useEmifyStore } from "../store/useEmifyStore";

export interface ExternalPluginSettingsFormProps {
  plugin: GamifyPluginManifest;
  onSaved?: (values: GamifyPluginSettingsValues) => void;
}

export function ExternalPluginSettingsForm({
  plugin,
  onSaved,
}: ExternalPluginSettingsFormProps) {
  const schema = useMemo(() => plugin.settingsSchema ?? [], [plugin.settingsSchema]);
  const [values, setValues] = useState<GamifyPluginSettingsValues>(() =>
    loadPluginSettings(plugin.id, schema)
  );
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [statusBanner, setStatusBanner] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setValues(loadPluginSettings(plugin.id, schema));
    setStatusBanner(null);
    setTestResult(null);
    void hydratePluginSecretSettings().then(() => {
      if (!cancelled) {
        setValues(loadPluginSettings(plugin.id, schema));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [plugin.id, schema]);

  const urlErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const field of schema) {
      if (field.type !== "url") continue;
      const val = typeof values[field.key] === "string" ? (values[field.key] as string).trim() : "";
      if (!val) continue;
      const check = validateExternalPluginUrl(val);
      if (!check.valid) {
        errors[field.key] = check.reason ?? "Invalid URL";
      }
    }
    return errors;
  }, [schema, values]);

  const hasUrlErrors = Object.keys(urlErrors).length > 0;

  const handleFieldChange = (key: string, next: string | boolean) => {
    setValues((prev) => ({ ...prev, [key]: next }));
    setStatusBanner(null);
  };

  const handleSave = () => {
    if (hasUrlErrors) {
      const firstErr = Object.values(urlErrors)[0];
      setStatusBanner({
        tone: "error",
        message: firstErr || "Fix invalid URL fields before saving.",
      });
      return;
    }
    const ok = savePluginSettings(plugin.id, values, schema);
    if (ok) {
      setStatusBanner({ tone: "success", message: "Plugin settings saved." });
      onSaved?.(values);
    } else {
      setStatusBanner({ tone: "error", message: "Could not save settings to local storage." });
    }
  };

  const handleReset = () => {
    const defaults = resetPluginSettings(plugin.id, schema);
    setValues(defaults);
    setTestResult(null);
    setStatusBanner({ tone: "success", message: "Reset to plugin defaults." });
    onSaved?.(defaults);
  };

  const handleTestConnection = async () => {
    if (!plugin.externalService) return;
    setTesting(true);
    setTestResult(null);
    try {
      const st = useEmifyStore.getState();
      if (plugin.source === "companion" && st.companionConnected) {
        const startedAt = Date.now();
        const res = await invokePluginSidecar(
          plugin.id,
          st.serverConfig,
          st.gciToolsetEnabled,
          healthPath,
          "GET"
        );
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          setTestResult({
            ok: true,
            message: `Connected via Companion API v2 · HTTP ${res.status} (${latencyMs}ms)`,
          });
        } else {
          setTestResult({
            ok: false,
            message: res.error || "Sidecar connection test failed.",
          });
        }
        return;
      }

      const result = await testExternalPluginConnection(plugin, values);
      if (result.ok) {
        const latency = result.latencyMs !== undefined ? ` (${result.latencyMs}ms)` : "";
        setTestResult({
          ok: true,
          message: `Connected${result.status ? ` · HTTP ${result.status}` : ""}${latency}`,
        });
      } else {
        setTestResult({
          ok: false,
          message: result.error || "Connection test failed.",
        });
      }
    } finally {
      setTesting(false);
    }
  };

  const permissions = plugin.permissions ?? [];
  const healthPath =
    normalizeRelativeActionPath(plugin.externalService?.healthPath?.trim() || "/health") ??
    "/health";

  return (
    <div
      data-testid={`external-plugin-settings-${plugin.id}`}
      className="mt-2.5 space-y-3 rounded-xl border border-white/[0.09] bg-white/[0.03] p-3 backdrop-blur-md"
    >
      {/* Header: Permission badges & external service endpoint */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] pb-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-md border border-violet-400/25 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200">
            <ShieldCheck className="h-2.5 w-2.5" />
            Permissions
          </span>
          {permissions.length > 0 ? (
            permissions.map((perm) => (
              <span
                key={perm}
                className="rounded-md border border-white/10 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
              >
                {perm}
              </span>
            ))
          ) : (
            <span className="font-mono text-[10px] text-zinc-500">none</span>
          )}
        </div>

        {plugin.externalService && (
          <div className="flex items-center gap-1.5 font-mono text-[10px] text-sky-300/90">
            <Activity className="h-3 w-3 shrink-0" />
            <span className="max-w-[220px] truncate" title={plugin.externalService.baseUrl}>
              {plugin.externalService.baseUrl}
            </span>
          </div>
        )}
      </div>

      {/* Schema-driven fields */}
      {schema.length > 0 && (
        <div className="space-y-2.5">
          {schema.map((field) => {
            const fieldId = `ext-plugin-${plugin.id}-${field.key}`;
            const rawVal = values[field.key];
            const strVal = typeof rawVal === "string" ? rawVal : "";
            const boolVal = typeof rawVal === "boolean" ? rawVal : false;
            const fieldError = urlErrors[field.key];

            if (field.type === "toggle") {
              return (
                <label
                  key={field.key}
                  htmlFor={fieldId}
                  className="flex min-h-[36px] cursor-pointer items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-2.5 py-1.5"
                >
                  <span className="text-[11px] font-medium text-zinc-200">{field.label}</span>
                  <span className="relative inline-flex shrink-0 items-center">
                    <input
                      id={fieldId}
                      type="checkbox"
                      checked={boolVal}
                      onChange={(e) => handleFieldChange(field.key, e.target.checked)}
                      className="peer sr-only"
                    />
                    <span
                      aria-hidden="true"
                      className={`inline-flex h-5 w-9 items-center rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-violet-400/70 ${
                        boolVal
                          ? "border-violet-400/50 bg-violet-500"
                          : "border-white/15 bg-white/15"
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-sm transition-transform ${
                          boolVal ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </span>
                  </span>
                </label>
              );
            }

            if (field.type === "select") {
              const options = field.options ?? [];
              return (
                <div key={field.key} className="space-y-1">
                  <label
                    htmlFor={fieldId}
                    className="block text-[11px] font-medium text-zinc-300"
                  >
                    {field.label}
                  </label>
                  <select
                    id={fieldId}
                    value={strVal}
                    onChange={(e) => handleFieldChange(field.key, e.target.value)}
                    className="gamify-settings-input w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-xs text-white outline-none focus:border-violet-400/60"
                  >
                    {options.map((opt) => (
                      <option key={opt} value={opt} className="bg-zinc-900 text-white">
                        {opt}
                      </option>
                    ))}
                  </select>
                </div>
              );
            }

            if (field.type === "secret") {
              const revealed = Boolean(revealedSecrets[field.key]);
              return (
                <div key={field.key} className="space-y-1">
                  <label
                    htmlFor={fieldId}
                    className="block text-[11px] font-medium text-zinc-300"
                  >
                    {field.label}
                  </label>
                  <div className="relative flex items-center">
                    <input
                      id={fieldId}
                      type={revealed ? "text" : "password"}
                      value={strVal}
                      onChange={(e) => handleFieldChange(field.key, e.target.value)}
                      placeholder={field.placeholder ?? "Enter secret token…"}
                      autoComplete="off"
                      className="gamify-settings-input w-full rounded-lg border border-white/10 bg-black/30 py-1.5 pl-2.5 pr-8 font-mono text-xs text-white outline-none placeholder:text-zinc-500 focus:border-violet-400/60"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setRevealedSecrets((prev) => ({
                          ...prev,
                          [field.key]: !prev[field.key],
                        }))
                      }
                      aria-label={revealed ? `Hide ${field.label}` : `Show ${field.label}`}
                      className="absolute right-1.5 rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                    >
                      {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div key={field.key} className="space-y-1">
                <label
                  htmlFor={fieldId}
                  className="block text-[11px] font-medium text-zinc-300"
                >
                  {field.label}
                </label>
                <input
                  id={fieldId}
                  type={field.type === "url" ? "url" : "text"}
                  value={strVal}
                  onChange={(e) => handleFieldChange(field.key, e.target.value)}
                  placeholder={field.placeholder}
                  className={`gamify-settings-input w-full rounded-lg border bg-black/30 px-2.5 py-1.5 text-xs text-white outline-none placeholder:text-zinc-500 focus:border-violet-400/60 ${
                    fieldError ? "border-rose-400/60" : "border-white/10"
                  }`}
                />
                {fieldError && (
                  <p className="text-[10px] font-medium text-rose-300">{fieldError}</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Connection test result & status banners */}
      {testResult && (
        <div
          role="status"
          data-testid={`external-plugin-test-result-${plugin.id}`}
          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
            testResult.ok
              ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-300"
              : "border-rose-400/30 bg-rose-500/10 text-rose-300"
          }`}
        >
          {testResult.ok ? (
            <Wifi className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 break-words">{testResult.message}</span>
        </div>
      )}

      {statusBanner && (
        <div
          role="status"
          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
            statusBanner.tone === "success"
              ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-300"
              : "border-rose-400/30 bg-rose-500/10 text-rose-300"
          }`}
        >
          {statusBanner.tone === "success" && <Check className="h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 break-words">{statusBanner.message}</span>
        </div>
      )}

      {/* Action buttons: Test Connection, Reset, Save */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div>
          {plugin.externalService && (
            <button
              type="button"
              disabled={testing || hasUrlErrors}
              onClick={() => void handleTestConnection()}
              data-testid={`external-plugin-test-btn-${plugin.id}`}
              title={`GET ${healthPath}`}
              className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-sky-400/30 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-200 transition hover:bg-sky-500/25 hover:text-white disabled:opacity-50"
            >
              {testing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Activity className="h-3 w-3" />
              )}
              <span>{testing ? "Testing…" : "Test Connection"}</span>
            </button>
          )}
        </div>

        {schema.length > 0 && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleReset}
              data-testid={`external-plugin-reset-btn-${plugin.id}`}
              className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Reset</span>
            </button>
            <button
              type="button"
              disabled={hasUrlErrors}
              onClick={handleSave}
              data-testid={`external-plugin-save-btn-${plugin.id}`}
              className="inline-flex min-h-[30px] items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
            >
              <Save className="h-3 w-3" />
              <span>Save</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

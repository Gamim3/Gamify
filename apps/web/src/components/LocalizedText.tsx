import { useLocalizedMetadata, type LocalizeKind } from "../lib/localizationStore";
import { companionAuthHeaders } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";

export interface LocalizedTextProps {
  kind: LocalizeKind;
  text: string;
  artist?: string;
  mbid?: string;
  variant?: "inline" | "stacked";
  className?: string;
  secondaryClassName?: string;
}

/**
 * Non-destructive localized/romanized display overlay for non-Latin track titles,
 * artist names, and album titles. Zero overhead for standard Latin text.
 */
export function LocalizedText({
  kind,
  text,
  artist,
  mbid,
  variant = "inline",
  className,
  secondaryClassName,
}: LocalizedTextProps) {
  const mode = useEmifyStore((s) => s.metadataLocalizationMode);
  const targetLang = useEmifyStore((s) => s.localizationTargetLang);
  const provider = useEmifyStore((s) => s.localizationProvider);
  const customEndpoint = useEmifyStore((s) => s.localizationCustomEndpoint);
  const customApiKey = useEmifyStore((s) => s.localizationCustomApiKey);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionUrl = serverConfig.companionUrl ?? "";

  const { primary, secondary } = useLocalizedMetadata(
    kind,
    text,
    mode,
    {
      companionUrl,
      targetLang,
      provider,
      customEndpoint,
      customApiKey,
      authHeaders: companionAuthHeaders(serverConfig),
    },
    { artist, mbid }
  );

  if (!secondary) {
    return <span className={className}>{primary}</span>;
  }

  if (variant === "stacked") {
    return (
      <span className={`inline-flex flex-col ${className ?? ""}`}>
        <span>{primary}</span>
        <span
          data-testid="localized-secondary"
          className={
            secondaryClassName ??
            "text-[0.72em] font-normal tracking-normal text-zinc-400/90"
          }
        >
          {secondary}
        </span>
      </span>
    );
  }

  return (
    <span className={className} title={mode === "prefer_localized" ? secondary : `${primary} · ${secondary}`}>
      <span>{primary}</span>
      {mode === "alongside" && (
        <span
          data-testid="localized-secondary"
          className={secondaryClassName ?? "ml-1.5 font-normal text-zinc-400/85"}
        >
          · {secondary}
        </span>
      )}
    </span>
  );
}

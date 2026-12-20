import { Fragment } from "react";
import { resolveTrackArtists, splitArtistString } from "../lib/artistSplitter";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { LocalizedText } from "./LocalizedText";

export interface ArtistLinksProps {
  track?: Track | null;
  artist?: string;
  artistId?: string;
  className?: string;
  linkClassName?: string;
  onNavigate?: () => void;
}

/**
 * Renders individual clickable artist links for multi-artist tracks
 * (e.g. "NAOKI, Arc System Works" -> clickable "NAOKI" + clickable "Arc System Works")
 * using structured credits first and band-safe separator splitting as fallback.
 */
export function ArtistLinks({
  track,
  artist,
  artistId,
  className,
  linkClassName = "transition hover:text-violet-300 hover:underline",
  onNavigate,
}: ArtistLinksProps) {
  const openArtist = useEmifyStore((s) => s.openArtist);

  const credits = track
    ? resolveTrackArtists(track)
    : splitArtistString(artist).map((name, _idx, arr) => ({
        name,
        id: arr.length === 1 ? artistId : undefined,
      }));

  if (credits.length === 0) return null;

  return (
    <span className={className} data-testid="artist-links">
      {credits.map((credit, idx) => (
        <Fragment key={`${credit.name}-${idx}`}>
          {idx > 0 && <span className="text-zinc-500">, </span>}
          <button
            type="button"
            data-touch-target="inline"
            onClick={(e) => {
              e.stopPropagation();
              openArtist(credit.name, credit.id);
              onNavigate?.();
            }}
            className={`inline text-left ${linkClassName}`}
          >
            <LocalizedText kind="artist" text={credit.name} />
          </button>
        </Fragment>
      ))}
    </span>
  );
}

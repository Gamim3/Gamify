export interface ExternalMusicLinksProps {
  query: string;
  artistName: string;
  albumName?: string;
  type: "artist" | "album";
}

export function ExternalMusicLinks({
  query,
  artistName,
  albumName,
  type,
}: ExternalMusicLinksProps) {
  const q = encodeURIComponent(query);
  const lbType = type === "artist" ? "artist" : "release";
  const mbType = type === "artist" ? "artist" : "release";
  const lastFmHref = albumName
    ? `https://www.last.fm/music/${encodeURIComponent(artistName)}/${encodeURIComponent(albumName)}`
    : `https://www.last.fm/music/${encodeURIComponent(artistName)}`;

  const links = [
    {
      label: "Search on Spotify",
      href: `https://open.spotify.com/search/${q}`,
      icon: (
        // Generic radio/signal waves icon (non-trademarked)
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 12.55a11 11 0 0 1 14.08 0" />
          <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
          <path d="M2 8.82a15 15 0 0 1 20 0" />
          <circle cx="12" cy="19.5" r="1" fill="currentColor" stroke="none" />
        </svg>
      ),
    },
    {
      label: "Search on YouTube Music",
      href: `https://music.youtube.com/search?q=${q}`,
      icon: (
        // Generic plain play triangle icon (non-trademarked)
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      ),
    },
    {
      label: "Search on Apple Music",
      href: `https://music.apple.com/us/search?term=${q}`,
      icon: (
        // Generic whole-fruit outline icon (no bite silhouette, non-trademarked)
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 6c-3.5 0-6.5 2.4-6.5 6.8 0 4.2 2.7 8.2 5.3 8.2.8 0 1.2-.3 1.2-.3s.4.3 1.2.3c2.6 0 5.3-4 5.3-8.2C18.5 8.4 15.5 6 12 6z" />
          <path d="M12 6c0-2 1.4-3.5 3.2-3.5" />
        </svg>
      ),
    },
    {
      label: "Search on ListenBrainz",
      href: `https://listenbrainz.org/search/?search_term=${q}&search_type=${lbType}`,
      icon: (
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current" aria-hidden="true">
          <path d="M11.4 2.2 4 6.5v11l7.4 4.3V2.2zm1.2 0v19.6l7.4-4.3v-11l-7.4-4.3z" />
        </svg>
      ),
    },
    {
      label: "Search on MusicBrainz",
      href: `https://musicbrainz.org/search?query=${q}&type=${mbType}`,
      icon: (
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current" aria-hidden="true">
          <path d="M12 2 3 7v10l9 5 9-5V7l-9-5zm0 2.3L18.8 8 12 11.7 5.2 8 12 4.3zM5 9.8l6 3.3v6.6l-6-3.3V9.8zm8 9.9v-6.6l6-3.3v6.6l-6 3.3z" />
        </svg>
      ),
    },
    {
      label: "View on Last.fm",
      href: lastFmHref,
      icon: (
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current" aria-hidden="true">
          <path d="M10.6 17.5c-1.1.5-2.3.8-3.6.8C3.2 18.3 1 15.8 1 12s2.2-6.3 6-6.3c2.5 0 4.3 1.2 5.3 3.4l.7 1.7c.7 1.6 1.5 2.7 3 2.7 1.2 0 2-.7 2-1.7 0-1.1-.8-1.6-2.3-2l-1.2-.3c-1.8-.4-2.8-1.4-2.8-3 0-2 1.6-3.3 3.9-3.3 1.7 0 3 .7 3.7 1.9l-1.5 1c-.4-.7-1.2-1.1-2.2-1.1-1.1 0-1.9.5-1.9 1.4 0 .8.5 1.2 1.8 1.5l1.3.3c2.3.5 3.4 1.6 3.4 3.5 0 2.3-1.8 3.8-4.3 3.8-2.6 0-4.1-1.3-5.1-3.8l-.7-1.6C9.5 8.5 8.5 7.7 7 7.7c-2.4 0-3.8 1.7-3.8 4.3 0 2.6 1.4 4.3 3.8 4.3 1.1 0 2-.3 2.8-.8l.8 2z" />
        </svg>
      ),
    },
  ];

  return (
    <div className="flex flex-wrap items-center gap-1 pt-1">
      {links.map((link) => (
        <a
          key={link.label}
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          title={link.label}
          aria-label={link.label}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          {link.icon}
        </a>
      ))}
    </div>
  );
}

import type { NavTab, RouteParams } from "../types/music";

export interface ParsedRoute {
  tab: NavTab;
  params: RouteParams;
  isJamInvite: boolean;
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseRoute(pathname: string, search = ""): ParsedRoute {
  const hashIdx = pathname.indexOf("#");
  const pathnameNoHash = hashIdx >= 0 ? pathname.slice(0, hashIdx) : pathname;
  const queryIdx = pathnameNoHash.indexOf("?");
  const rawPath = queryIdx >= 0 ? pathnameNoHash.slice(0, queryIdx) : pathnameNoHash;
  const embeddedQuery = queryIdx >= 0 ? pathnameNoHash.slice(queryIdx + 1) : "";

  const searchHashIdx = search.indexOf("#");
  const searchNoHash = searchHashIdx >= 0 ? search.slice(0, searchHashIdx) : search;
  const cleanSearch = searchNoHash.startsWith("?") ? searchNoHash.slice(1) : searchNoHash;

  const searchParams = new URLSearchParams(embeddedQuery);
  if (cleanSearch) {
    const explicitParams = new URLSearchParams(cleanSearch);
    for (const key of explicitParams.keys()) {
      searchParams.delete(key);
    }
    for (const [key, value] of explicitParams.entries()) {
      searchParams.append(key, value);
    }
  }

  const queryToken = searchParams.get("token")?.trim() || undefined;
  const queryJam = searchParams.get("jam");

  if (queryJam !== null) {
    const code = queryJam.trim();
    if (code) {
      return {
        tab: "connect",
        params: queryToken ? { code, token: queryToken } : { code },
        isJamInvite: true,
      };
    }
    return { tab: "home", params: {}, isJamInvite: false };
  }

  // Collapse duplicate slashes and strip trailing slash (unless root)
  const normalized = ("/" + rawPath)
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "") || "/";

  if (normalized === "/") {
    return { tab: "home", params: {}, isJamInvite: false };
  }

  const segments = normalized.slice(1).split("/");
  const head = segments[0]?.toLowerCase() ?? "";
  const second = segments[1] ?? "";

  if (head === "jam") {
    const code = safeDecodeURIComponent(second).trim();
    if (segments.length === 2 && code) {
      return {
        tab: "connect",
        params: queryToken ? { code, token: queryToken } : { code },
        isJamInvite: true,
      };
    }
    return { tab: "home", params: {}, isJamInvite: false };
  }

  if (normalized === "/library" || normalized === "/tracks" || normalized === "/library/tracks") {
    return { tab: "tracks", params: {}, isJamInvite: false };
  }
  if (normalized === "/albums" || normalized === "/library/albums") {
    return { tab: "albums", params: {}, isJamInvite: false };
  }
  if (normalized === "/favorites" || normalized === "/library/favorites") {
    return { tab: "favorites", params: {}, isJamInvite: false };
  }
  if (normalized === "/stats") {
    return { tab: "stats", params: {}, isJamInvite: false };
  }
  if (normalized === "/artists") {
    return { tab: "artists", params: {}, isJamInvite: false };
  }
  if (normalized === "/playlists") {
    return { tab: "playlists", params: {}, isJamInvite: false };
  }
  if (normalized === "/radio") {
    return { tab: "radio", params: {}, isJamInvite: false };
  }
  if (normalized === "/ingest") {
    return { tab: "ingest", params: {}, isJamInvite: false };
  }
  if (normalized === "/tagger") {
    return { tab: "tagger", params: {}, isJamInvite: false };
  }
  if (normalized === "/connect") {
    return { tab: "connect", params: {}, isJamInvite: false };
  }

  if (head === "album" && segments.length === 2) {
    const id = safeDecodeURIComponent(second).trim();
    return id
      ? { tab: "album_detail", params: { id }, isJamInvite: false }
      : { tab: "albums", params: {}, isJamInvite: false };
  }

  if (head === "artist" && segments.length === 2) {
    const id = safeDecodeURIComponent(second).trim();
    return id
      ? { tab: "artist_detail", params: { id }, isJamInvite: false }
      : { tab: "artists", params: {}, isJamInvite: false };
  }

  if (head === "playlist" && segments.length === 2) {
    const id = safeDecodeURIComponent(second).trim();
    return id
      ? { tab: "playlist_detail", params: { id }, isJamInvite: false }
      : { tab: "tracks", params: {}, isJamInvite: false };
  }

  return { tab: "home", params: {}, isJamInvite: false };
}

export function serializeRoute(tab: NavTab, params: RouteParams = {}): string {
  switch (tab) {
    case "home":
      return "/";
    case "tracks":
      return "/library";
    case "albums":
      return "/albums";
    case "favorites":
      return "/favorites";
    case "stats":
      return "/stats";
    case "artists":
      return "/artists";
    case "playlists":
      return "/playlists";
    case "radio":
      return "/radio";
    case "ingest":
      return "/ingest";
    case "tagger":
      return "/tagger";
    case "album_detail":
      return params.id?.trim() ? `/album/${encodeURIComponent(params.id.trim())}` : "/albums";
    case "artist_detail":
      return params.id?.trim() ? `/artist/${encodeURIComponent(params.id.trim())}` : "/artists";
    case "playlist_detail":
      return params.id?.trim() ? `/playlist/${encodeURIComponent(params.id.trim())}` : "/library";
    case "connect":
    case "jam_guest": {
      const code = params.code?.trim();
      if (code) {
        const token = params.token?.trim();
        return `/jam/${encodeURIComponent(code)}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
      }
      return "/connect";
    }
    default:
      return "/";
  }
}

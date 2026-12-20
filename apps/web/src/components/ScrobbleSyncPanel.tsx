import { useEffect, useState } from "react";
import { CheckCircle2, Disc3, Loader2, Play, Radio, Trash2 } from "lucide-react";
import { companionAuthHeaders } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

interface ScrobbleStatus {
  provider: "lastfm" | "listenbrainz" | string;
  username: string;
  enabled: boolean;
  syncLoved: boolean;
}

interface WeeklyPlaylist {
  id: string;
  title: string;
  annotation?: string;
  tracks: { title: string; artist: string; album?: string }[];
}

export function ScrobbleSyncPanel() {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [accounts, setAccounts] = useState<ScrobbleStatus[]>([]);
  const [lbUser, setLbUser] = useState("");
  const [lbToken, setLbToken] = useState("");
  const [lfmUser, setLfmUser] = useState("");
  const [lfmSk, setLfmSk] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [weeklyPlaylists, setWeeklyPlaylists] = useState<WeeklyPlaylist[]>([]);

  const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");

  const loadStatus = async () => {
    if (!base || !companionConnected) return;
    try {
      const res = await fetch(`${base}/api/v1/scrobble/status`, {
        headers: companionAuthHeaders(serverConfig),
      });
      if (res.ok) {
        const data = (await res.json()) as ScrobbleStatus[];
        setAccounts(Array.isArray(data) ? data : []);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadStatus();
  }, [base, companionConnected]);

  const lbAccount = accounts.find((a) => a.provider === "listenbrainz");
  const lfmAccount = accounts.find((a) => a.provider === "lastfm");

  const connectLb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!base || !lbUser.trim() || !lbToken.trim()) return;
    setBusy("lb");
    try {
      const res = await fetch(`${base}/api/v1/scrobble/listenbrainz/connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ username: lbUser.trim(), token: lbToken.trim() }),
      });
      if (!res.ok) throw new Error("Failed to connect ListenBrainz");
      setLbToken("");
      await loadStatus();
      notify("ListenBrainz connected (token encrypted on Companion)", { tone: "success" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Connection failed", { tone: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const connectLfm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!base || !lfmUser.trim() || !lfmSk.trim()) return;
    setBusy("lfm");
    try {
      const res = await fetch(`${base}/api/v1/scrobble/lastfm/connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ username: lfmUser.trim(), sessionKey: lfmSk.trim() }),
      });
      if (!res.ok) throw new Error("Failed to connect Last.fm");
      setLfmSk("");
      await loadStatus();
      notify("Last.fm connected (session key encrypted on Companion)", { tone: "success" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Connection failed", { tone: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (provider: string) => {
    if (!base) return;
    setBusy(provider);
    try {
      await fetch(`${base}/api/v1/scrobble/${provider}`, {
        method: "DELETE",
        headers: companionAuthHeaders(serverConfig),
      });
      await loadStatus();
      notify(`Disconnected ${provider}`, { tone: "success" });
    } finally {
      setBusy(null);
    }
  };

  const fetchWeekly = async () => {
    if (!base) return;
    setBusy("weekly");
    try {
      const res = await fetch(`${base}/api/v1/scrobble/listenbrainz/weekly-playlists`, {
        headers: companionAuthHeaders(serverConfig),
      });
      if (!res.ok) throw new Error("Could not load ListenBrainz weekly playlists");
      const list = (await res.json()) as WeeklyPlaylist[];
      setWeeklyPlaylists(Array.isArray(list) ? list : []);
      if (list.length === 0) {
        notify("No ListenBrainz Weekly playlists found for this user", { tone: "default" });
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "Weekly playlist fetch failed", { tone: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const matchPlaylistTracks = (pl: WeeklyPlaylist) =>
    pl.tracks
      .map((stub) =>
        tracks.find(
          (t) =>
            t.title.toLowerCase() === stub.title.toLowerCase() &&
            t.artist.toLowerCase().includes(stub.artist.toLowerCase().slice(0, 6))
        )
      )
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.025] p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
          <Radio className="h-3.5 w-3.5 text-violet-400" />
          Last.fm &amp; ListenBrainz Sync
        </div>
        <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-200">
          AES-256-GCM on Companion
        </span>
      </div>

      {!companionConnected && (
        <div className="rounded-lg border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
          Connect Gamify Companion to proxy Last.fm &amp; ListenBrainz scrobbling securely without exposing API secrets in the browser.
        </div>
      )}

      {/* ListenBrainz */}
      <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/20 p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-zinc-200">ListenBrainz</span>
          {lbAccount && (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                <CheckCircle2 className="h-3 w-3" /> {lbAccount.username}
              </span>
              <button
                type="button"
                onClick={() => void disconnect("listenbrainz")}
                aria-label="Disconnect ListenBrainz"
                className="rounded p-1 text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        {!lbAccount ? (
          <form onSubmit={(e) => void connectLb(e)} className="grid grid-cols-1 gap-2 sm:grid-cols-5">
            <input
              type="text"
              value={lbUser}
              onChange={(e) => setLbUser(e.target.value)}
              placeholder="ListenBrainz username"
              className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white sm:col-span-2"
            />
            <input
              type="password"
              value={lbToken}
              onChange={(e) => setLbToken(e.target.value)}
              placeholder="User Token"
              className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white sm:col-span-2"
            />
            <button
              type="submit"
              disabled={!companionConnected || busy === "lb"}
              className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
            >
              {busy === "lb" ? <Loader2 className="mx-auto h-3.5 w-3.5 animate-spin" /> : "Connect"}
            </button>
          </form>
        ) : (
          <div className="space-y-2">
            <button
              type="button"
              disabled={busy === "weekly"}
              onClick={() => void fetchWeekly()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-3 py-1.5 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/25"
            >
              {busy === "weekly" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Disc3 className="h-3 w-3" />}
              Load Weekly Exploration &amp; Jams
            </button>
            {weeklyPlaylists.length > 0 && (
              <div className="space-y-1.5">
                {weeklyPlaylists.map((pl) => {
                  const matched = matchPlaylistTracks(pl);
                  return (
                    <div
                      key={pl.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.03] px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-white">{pl.title}</div>
                        <div className="text-[10px] text-zinc-400">
                          {matched.length} / {pl.tracks.length} matched in Navidrome
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <button
                          type="button"
                          disabled={matched.length === 0}
                          onClick={() => playTrack(matched[0], matched, 0)}
                          className="rounded-lg bg-violet-600 p-1.5 text-white hover:bg-violet-500 disabled:opacity-35"
                          title="Play matched tracks"
                        >
                          <Play className="h-3 w-3 fill-current" />
                        </button>
                        <button
                          type="button"
                          disabled={matched.length === 0}
                          onClick={() =>
                            void createServerPlaylist(
                              pl.title,
                              matched.map((t) => t.id)
                            ).then(() => notify(`Imported "${pl.title}"`, { tone: "success" }))
                          }
                          className="rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[10px] font-semibold text-zinc-200 hover:bg-white/10 disabled:opacity-35"
                        >
                          Import
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Last.fm */}
      <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/20 p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-zinc-200">Last.fm</span>
          {lfmAccount && (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                <CheckCircle2 className="h-3 w-3" /> {lfmAccount.username}
              </span>
              <button
                type="button"
                onClick={() => void disconnect("lastfm")}
                aria-label="Disconnect Last.fm"
                className="rounded p-1 text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        {!lfmAccount && (
          <form onSubmit={(e) => void connectLfm(e)} className="grid grid-cols-1 gap-2 sm:grid-cols-5">
            <input
              type="text"
              value={lfmUser}
              onChange={(e) => setLfmUser(e.target.value)}
              placeholder="Last.fm username"
              className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white sm:col-span-2"
            />
            <input
              type="password"
              value={lfmSk}
              onChange={(e) => setLfmSk(e.target.value)}
              placeholder="Session Key"
              className="rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white sm:col-span-2"
            />
            <button
              type="submit"
              disabled={!companionConnected || busy === "lfm"}
              className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
            >
              {busy === "lfm" ? <Loader2 className="mx-auto h-3.5 w-3.5 animate-spin" /> : "Connect"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

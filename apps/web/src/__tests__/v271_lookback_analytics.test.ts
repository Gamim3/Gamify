import { describe, expect, it } from "vitest";
import { computeLookbackReport } from "../lib/lookbackAnalytics";
import type { PlayHistoryEvent } from "../lib/playHistory";
import type { Track } from "../types/music";

const DAY_MS = 86_400_000;

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: overrides.id ?? "t-1",
    title: overrides.title ?? "Test Track",
    artist: overrides.artist ?? "Test Artist",
    album: overrides.album ?? "Test Album",
    durationSecs: overrides.durationSecs ?? 240,
    genre: overrides.genre ?? "Synthwave",
    bpm: overrides.bpm ?? 118,
    suffix: overrides.suffix ?? "flac",
    year: overrides.year ?? 2024,
    plays: overrides.plays ?? 0,
    starred: overrides.starred ?? false,
    coverArtUrl: overrides.coverArtUrl ?? "https://cdn.example/cover.jpg",
    palette: ["#111111", "#222222", "#333333"],
    source: "navidrome",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<PlayHistoryEvent> = {}): PlayHistoryEvent {
  return {
    trackId: overrides.trackId ?? "t-1",
    title: overrides.title ?? "Test Track",
    artist: overrides.artist ?? "Test Artist",
    album: overrides.album ?? "Test Album",
    genre: overrides.genre,
    durationSecs: overrides.durationSecs ?? 240,
    playedAt: overrides.playedAt ?? Date.now(),
    ...overrides,
  };
}

/** Helper to create a local timestamp N days before `baseNow` at a given local hour (0..23). */
function localTimeDaysAgo(baseNow: Date, daysAgo: number, hour: number, minute = 15): number {
  const d = new Date(
    baseNow.getFullYear(),
    baseNow.getMonth(),
    baseNow.getDate() - daysAgo,
    hour,
    minute,
    0,
    0
  );
  return d.getTime();
}

describe("v2.7.1 Lookback 2.0 Analytics Engine (lookbackAnalytics.ts)", () => {
  // Anchor: Wednesday, June 18, 2026 18:00 local time
  const baseNow = new Date(2026, 5, 18, 18, 0, 0, 0);
  const nowMs = baseNow.getTime();

  it("enforces strict period truth: 500 all-time plays + 2 recent plays = 2 in month, 500 in all", () => {
    const anthem = makeTrack({
      id: "anthem-500",
      title: "Midnight City",
      artist: "M83",
      album: "Hurry Up, We're Dreaming",
      durationSecs: 240,
      plays: 500,
      lastPlayed: new Date(nowMs - 2 * DAY_MS).toISOString(),
      starred: true,
      bpm: 105,
      suffix: "flac",
      coverArtUrl: "https://cdn.example/m83.jpg",
    });

    const history: PlayHistoryEvent[] = [
      makeEvent({
        trackId: "anthem-500",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationSecs: 240,
        listenedSecs: 240,
        playedAt: nowMs - 2 * DAY_MS,
        outcome: "full",
      }),
      makeEvent({
        trackId: "anthem-500",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationSecs: 240,
        listenedSecs: 120, // partial listen weighted by listenedSecs (2 min, not 4 min)
        playedAt: nowMs - 5 * DAY_MS,
        outcome: "mid_skip",
      }),
      // AFK dampened event must be excluded
      makeEvent({
        trackId: "anthem-500",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationSecs: 240,
        listenedSecs: 240,
        playedAt: nowMs - 1 * DAY_MS,
        afkDampened: true,
      }),
      // Older event outside 30-day window
      makeEvent({
        trackId: "anthem-500",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationSecs: 240,
        listenedSecs: 240,
        playedAt: nowMs - 45 * DAY_MS,
        outcome: "full",
      }),
    ];

    const monthReport = computeLookbackReport([anthem], "month", { history, nowMs });
    expect(monthReport.totalPlays).toBe(2);
    expect(monthReport.totalMinutes).toBe(6); // (240 + 120) / 60 = 6 min
    expect(monthReport.topTracks[0].periodPlays).toBe(2);
    expect(monthReport.topTracks[0].coverArtUrl).toBe("https://cdn.example/m83.jpg");
    expect(monthReport.lovedCount).toBe(1);
    expect(monthReport.losslessPct).toBe(100); // enriched from catalog track suffix "flac"
    expect(monthReport.avgBpm).toBe(105); // enriched from catalog track bpm

    const allReport = computeLookbackReport([anthem], "all", { history, nowMs });
    expect(allReport.totalPlays).toBe(500);
    expect(allReport.totalMinutes).toBe(2000); // 500 * 240 / 60
    expect(allReport.topTracks[0].periodPlays).toBe(500);
    expect(allReport.coverageNote).toBeNull();
  });

  it("enriches history events by normalized title+artist fallback when trackId differs", () => {
    const catalogTrack = makeTrack({
      id: "navidrome-real-id",
      title: "  Resonance  ",
      artist: "HOME",
      album: "Odyssey",
      bpm: 100,
      suffix: "flac",
      genre: "Synthwave",
      year: 2014,
      starred: true,
      coverArtUrl: "https://cdn.example/home-odyssey.jpg",
    });

    const history: PlayHistoryEvent[] = [
      makeEvent({
        trackId: "spotify-import-999",
        title: "resonance",
        artist: "home",
        album: "Odyssey",
        durationSecs: 212,
        playedAt: nowMs - 1 * DAY_MS,
      }),
    ];

    const report = computeLookbackReport([catalogTrack], "month", { history, nowMs });
    expect(report.topTracks).toHaveLength(1);
    expect(report.topTracks[0].coverArtUrl).toBe("https://cdn.example/home-odyssey.jpg");
    expect(report.topTracks[0].bpm).toBe(100);
    expect(report.topTracks[0].year).toBe(2014);
    expect(report.topTracks[0].starred).toBe(true);
    expect(report.losslessPct).toBe(100);
  });

  it("computes honest trackedSpanDays and coverageNote when history is shorter than period", () => {
    const history: PlayHistoryEvent[] = [
      makeEvent({ playedAt: nowMs - 11.4 * DAY_MS, durationSecs: 180 }),
      makeEvent({ playedAt: nowMs - 2 * DAY_MS, durationSecs: 180 }),
    ];

    const monthReport = computeLookbackReport([], "month", { history, nowMs });
    expect(monthReport.trackedSpanDays).toBe(12);
    expect(monthReport.coverageNote).toBe("Based on 12 days of tracked history");

    // History spanning 40 days covers a 30-day month completely, but is partial for 90-day season
    const longerHistory: PlayHistoryEvent[] = [
      makeEvent({ playedAt: nowMs - 39.2 * DAY_MS, durationSecs: 180 }),
      makeEvent({ playedAt: nowMs - 2 * DAY_MS, durationSecs: 180 }),
    ];
    const fullMonth = computeLookbackReport([], "month", { history: longerHistory, nowMs });
    expect(fullMonth.trackedSpanDays).toBe(30);
    expect(fullMonth.coverageNote).toBeNull();

    const partialSeason = computeLookbackReport([], "season", { history: longerHistory, nowMs });
    expect(partialSeason.trackedSpanDays).toBe(40);
    expect(partialSeason.coverageNote).toBe("Based on 40 days of tracked history");
  });

  it("merges translated CJK/Romaji artists (初音ミク + Hatsune Miku) into 1 canonical Latin artist", () => {
    const tracks = [
      makeTrack({
        id: "miku-jp",
        title: "メルト",
        artist: "初音ミク",
        album: "Supercell",
        plays: 30,
        coverArtUrl: "https://cdn.example/miku.jpg",
      }),
      makeTrack({
        id: "miku-en",
        title: "World is Mine",
        artist: "Hatsune Miku",
        album: "Supercell",
        plays: 20,
      }),
    ];

    const history: PlayHistoryEvent[] = [
      makeEvent({ trackId: "miku-jp", title: "メルト", artist: "初音ミク", durationSecs: 240, playedAt: nowMs - 3 * DAY_MS }),
      makeEvent({ trackId: "miku-jp", title: "メルト", artist: "初音ミク", durationSecs: 240, playedAt: nowMs - 2 * DAY_MS }),
      makeEvent({ trackId: "miku-en", title: "World is Mine", artist: "Hatsune Miku", durationSecs: 240, playedAt: nowMs - 1 * DAY_MS }),
    ];

    const monthReport = computeLookbackReport(tracks, "month", { history, nowMs });
    expect(monthReport.uniqueArtists).toBe(1);
    expect(monthReport.topArtist?.name).toBe("Hatsune Miku");
    expect(monthReport.topArtist?.plays).toBe(3);
    expect(monthReport.topArtists).toHaveLength(1);
    expect(monthReport.topArtists[0].aliases).toContain("初音ミク");

    const allReport = computeLookbackReport(tracks, "all", { history, nowMs });
    expect(allReport.uniqueArtists).toBe(1);
    expect(allReport.topArtist?.name).toBe("Hatsune Miku");
    expect(allReport.topArtist?.plays).toBe(50);
  });

  it("computes Listening Clock, Chronotype, Weekday vs Weekend split, Peak Binge Day & Streak", () => {
    // baseNow is Thu Jun 18, 2026:
    // daysAgo=0 (Thu Jun 18), daysAgo=1 (Wed Jun 17), daysAgo=2 (Tue Jun 16) -> 3-day streak
    // daysAgo=4 (Sun Jun 14) -> weekend binge day
    const history: PlayHistoryEvent[] = [
      // Weekday late-night plays (23:00 and 01:00)
      makeEvent({
        trackId: "wd-1",
        genre: "Lo-Fi",
        bpm: 82,
        durationSecs: 180,
        playedAt: localTimeDaysAgo(baseNow, 0, 1),
      }),
      makeEvent({
        trackId: "wd-2",
        genre: "Lo-Fi",
        bpm: 88,
        durationSecs: 180,
        playedAt: localTimeDaysAgo(baseNow, 1, 23),
      }),
      makeEvent({
        trackId: "wd-3",
        genre: "Lo-Fi",
        bpm: 85,
        durationSecs: 180,
        playedAt: localTimeDaysAgo(baseNow, 2, 23),
      }),
      // Weekend (Sunday Jun 14 = 4 days ago) binge marathon: 4 plays at 23:00, 600s each = 40 min
      makeEvent({
        trackId: "we-1",
        genre: "House",
        bpm: 128,
        durationSecs: 600,
        playedAt: localTimeDaysAgo(baseNow, 4, 23, 5),
      }),
      makeEvent({
        trackId: "we-2",
        genre: "House",
        bpm: 132,
        durationSecs: 600,
        playedAt: localTimeDaysAgo(baseNow, 4, 23, 20),
      }),
      makeEvent({
        trackId: "we-3",
        genre: "House",
        bpm: 130,
        durationSecs: 600,
        playedAt: localTimeDaysAgo(baseNow, 4, 23, 35),
      }),
      makeEvent({
        trackId: "we-4",
        genre: "House",
        bpm: 130,
        durationSecs: 600,
        playedAt: localTimeDaysAgo(baseNow, 4, 23, 50),
      }),
    ];

    const report = computeLookbackReport([], "month", { history, nowMs });
    expect(report.listeningClock.hourBuckets).toHaveLength(24);
    expect(report.listeningClock.peakHour).toBe(23);
    expect(report.listeningClock.hourBuckets[23]).toBe(6);
    expect(report.listeningClock.chronotype).toBe("Midnight Owl");
    expect(report.listeningClock.weekdayVsWeekend.weekdayPlays).toBe(3);
    expect(report.listeningClock.weekdayVsWeekend.weekendPlays).toBe(4);
    expect(report.listeningClock.weekdayVsWeekend.weekdayAvgBpm).toBe(85);
    expect(report.listeningClock.weekdayVsWeekend.weekendAvgBpm).toBe(130);
    expect(report.listeningClock.weekdayVsWeekend.weekdayTopGenre).toBe("Lo-Fi");
    expect(report.listeningClock.weekdayVsWeekend.weekendTopGenre).toBe("House");
    expect(report.listeningClock.peakBingeDay).toEqual({
      dateIso: "2026-06-14",
      minutes: 40,
      plays: 4,
    });
    expect(report.listeningClock.streakDays).toBe(3);
    expect(report.streakDays).toBe(3);
  });

  it("computes Rising Stars: newDiscoveries and rankClimbers with canonical artist merging across windows", () => {
    const history: PlayHistoryEvent[] = [
      // Previous 30d window (35–45 days ago):
      // #1 Alpha (4 plays), #2 Beta (2 plays), #3 初音ミク (1 play)
      ...Array.from({ length: 4 }, (_, i) =>
        makeEvent({ trackId: "a", artist: "Alpha", playedAt: nowMs - (35 + i) * DAY_MS })
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makeEvent({ trackId: "b", artist: "Beta", playedAt: nowMs - (36 + i) * DAY_MS })
      ),
      makeEvent({ trackId: "m-old", artist: "初音ミク", playedAt: nowMs - 40 * DAY_MS }),

      // Current 30d window (1–10 days ago):
      // #1 Hatsune Miku (5 plays -> climbed from #3 to #1, deltaRank = +2, NOT a new discovery!)
      // #2 Brand New Artist (3 plays -> 0 plays before cutoff -> newDiscovery!)
      // #3 Alpha (1 play -> dropped from #1 to #3)
      ...Array.from({ length: 5 }, (_, i) =>
        makeEvent({ trackId: "m-new", artist: "Hatsune Miku", playedAt: nowMs - (2 + i) * DAY_MS })
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        makeEvent({ trackId: "n", artist: "Brand New Artist", playedAt: nowMs - (3 + i) * DAY_MS })
      ),
      makeEvent({ trackId: "a", artist: "Alpha", playedAt: nowMs - 6 * DAY_MS }),
    ];

    const report = computeLookbackReport([], "month", { history, nowMs });
    expect(report.risingStars.newDiscoveries.map((d) => d.name)).toEqual(["Brand New Artist"]);
    expect(report.risingStars.newDiscoveries[0].plays).toBe(3);

    expect(report.risingStars.rankClimbers).toHaveLength(1);
    expect(report.risingStars.rankClimbers[0]).toMatchObject({
      name: "Hatsune Miku",
      currentRank: 1,
      prevRank: 3,
      deltaRank: 2,
      plays: 5,
      prevPlays: 1,
    });
  });

  it("computes Loyalty: fullListenPct, unbreakableAnthems (>=3 plays), and mostReplayedTrack", () => {
    const history: PlayHistoryEvent[] = [
      // Track A: 4 plays, 4 full/replay (2 replays) -> 100% completion
      makeEvent({ trackId: "ta", title: "Anthem A", artist: "Artist A", outcome: "full", playedAt: nowMs - 1 * DAY_MS }),
      makeEvent({ trackId: "ta", title: "Anthem A", artist: "Artist A", outcome: "replay", playedAt: nowMs - 2 * DAY_MS }),
      makeEvent({ trackId: "ta", title: "Anthem A", artist: "Artist A", outcome: "replay", playedAt: nowMs - 3 * DAY_MS }),
      makeEvent({ trackId: "ta", title: "Anthem A", artist: "Artist A", outcome: "full", playedAt: nowMs - 4 * DAY_MS }),
      // Track B: 3 plays, 2 full + 1 early_skip -> 67% completion
      makeEvent({ trackId: "tb", title: "Track B", artist: "Artist B", outcome: "full", playedAt: nowMs - 5 * DAY_MS }),
      makeEvent({ trackId: "tb", title: "Track B", artist: "Artist B", outcome: "full", playedAt: nowMs - 6 * DAY_MS }),
      makeEvent({ trackId: "tb", title: "Track B", artist: "Artist B", outcome: "early_skip", playedAt: nowMs - 7 * DAY_MS }),
      // Track C: only 2 plays -> excluded from unbreakableAnthems
      makeEvent({ trackId: "tc", title: "Track C", artist: "Artist C", outcome: "full", playedAt: nowMs - 8 * DAY_MS }),
      makeEvent({ trackId: "tc", title: "Track C", artist: "Artist C", outcome: "full", playedAt: nowMs - 9 * DAY_MS }),
      // Legacy event without outcome -> excluded from outcomeSampleCount
      makeEvent({ trackId: "td", title: "Legacy", artist: "Artist D", playedAt: nowMs - 10 * DAY_MS }),
    ];

    const report = computeLookbackReport([], "month", { history, nowMs });
    expect(report.loyalty.outcomeSampleCount).toBe(9);
    expect(report.loyalty.fullListenPct).toBe(89); // 8 / 9 = 88.9% -> 89%
    expect(report.loyalty.unbreakableAnthems.map((a) => a.title)).toEqual(["Anthem A", "Track B"]);
    expect(report.loyalty.unbreakableAnthems[0].fullListenPct).toBe(100);
    expect(report.loyalty.unbreakableAnthems[1].fullListenPct).toBe(67);
    expect(report.loyalty.mostReplayedTrack?.title).toBe("Anthem A");
    expect(report.loyalty.mostReplayedTrack?.replays).toBe(2);
  });

  it("buckets Musical Eras by week for month and by calendar month for season/year", () => {
    const monthHistory: PlayHistoryEvent[] = [
      makeEvent({ genre: "Ambient", bpm: 80, playedAt: nowMs - 27 * DAY_MS }), // Wk 1
      makeEvent({ genre: "House", bpm: 126, playedAt: nowMs - 12 * DAY_MS }), // Wk 3
      makeEvent({ genre: "Techno", bpm: 138, playedAt: nowMs - 2 * DAY_MS }), // Wk 4
      makeEvent({ genre: "Techno", bpm: 142, playedAt: nowMs - 1 * DAY_MS }), // Wk 4
    ];

    const monthReport = computeLookbackReport([], "month", { history: monthHistory, nowMs });
    expect(monthReport.musicalEras.map((e) => e.label)).toEqual(["Wk 1", "Wk 3", "Wk 4"]);
    expect(monthReport.musicalEras[2]).toMatchObject({
      label: "Wk 4",
      plays: 2,
      avgBpm: 140,
      topGenre: "Techno",
    });

    const yearHistory: PlayHistoryEvent[] = [
      makeEvent({ genre: "Jazz", bpm: 92, playedAt: new Date(2026, 0, 15, 14, 0).getTime() }), // Jan
      makeEvent({ genre: "Rock", bpm: 124, playedAt: new Date(2026, 2, 10, 14, 0).getTime() }), // Mar
      makeEvent({ genre: "Pop", bpm: 118, playedAt: new Date(2026, 5, 5, 14, 0).getTime() }), // Jun
    ];

    const yearReport = computeLookbackReport([], "year", { history: yearHistory, nowMs });
    expect(yearReport.musicalEras.map((e) => e.label)).toEqual(["Jan", "Mar", "Jun"]);
    expect(yearReport.musicalEras[0].topGenre).toBe("Jazz");
    expect(yearReport.musicalEras[1].avgBpm).toBe(124);
  });

  describe("Multi-Axis Listening Personas", () => {
    it("identifies Midnight Audiophile for late-night lossless listening", () => {
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `ma-${i}`,
          artist: `Artist ${i % 4}`,
          album: `Album ${i % 4}`,
          genre: "Electronic",
          bpm: 112,
          lossless: true,
          format: "flac",
          playedAt: localTimeDaysAgo(baseNow, i % 10, 23, i),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("midnight-audiophile");
      expect(report.persona.title).toBe("Midnight Audiophile");
      expect(report.persona.evidencePills).toHaveLength(3);
      expect(report.persona.badgeColor).toMatch(/^#/);
    });

    it("identifies Hyper-Tempo Sprinter for high-BPM high-energy listening", () => {
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `ht-${i}`,
          artist: `DJ ${i % 5}`,
          album: `Set ${i % 5}`,
          genre: "Drum & Bass",
          bpm: 172,
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 10, 14, i),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("hyper-tempo-sprinter");
      expect(report.persona.title).toBe("Hyper-Tempo Sprinter");
      expect(report.persona.evidencePills).toHaveLength(3);
    });

    it("identifies Unbreakable Loyalist for 100% full listens and strong #1 artist devotion", () => {
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `ul-${i % 3}`,
          artist: "Devoted Hero",
          album: `Record ${i % 4}`,
          genre: "Pop",
          bpm: 112,
          outcome: i % 2 === 0 ? "full" : "replay",
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 10, 13, i),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("unbreakable-loyalist");
      expect(report.persona.title).toBe("Unbreakable Loyalist");
    });

    it("identifies Nocturnal Melancholic for late-night slow minor-key moody sessions", () => {
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `nm-${i}`,
          artist: `Indie ${i % 5}`,
          album: `Moon ${i % 5}`,
          genre: "Shoegaze Ballad",
          bpm: 78,
          camelotKey: "8A",
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 10, 1, i),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("nocturnal-melancholic");
      expect(report.persona.title).toBe("Nocturnal Melancholic");
    });

    it("identifies Weekend Festival Headliner for upbeat Saturday/Sunday marathons", () => {
      // Sat Jun 13 (5 days ago) and Sun Jun 14 (4 days ago)
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `wf-${i}`,
          artist: `Headliner ${i % 6}`,
          album: `Stage ${i % 6}`,
          genre: "House",
          bpm: 128,
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 2 === 0 ? 4 : 5, 15, i * 2),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("weekend-festival-headliner");
      expect(report.persona.title).toBe("Weekend Festival Headliner");
    });

    it("identifies Lo-Fi Focus Architect for daytime calm low-BPM sessions", () => {
      // Weekdays: Thu Jun 18 (0), Wed Jun 17 (1), Tue Jun 16 (2), Mon Jun 15 (3)
      const history = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          trackId: `lf-${i}`,
          artist: `Beats ${i % 6}`,
          album: `Study ${i % 6}`,
          genre: "Lo-Fi",
          bpm: 76,
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 4, 11, i * 2),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("lofi-focus-architect");
      expect(report.persona.title).toBe("Lo-Fi Focus Architect");
    });

    it("identifies Genre-Bending Alchemist for wide multi-genre balance", () => {
      const genres = ["Jazz", "Funk", "Synthwave", "Bossa Nova", "Post-Rock", "Reggae", "Soul"];
      const history = genres.flatMap((genre, gi) =>
        Array.from({ length: 2 }, (_, k) =>
          makeEvent({
            trackId: `gb-${gi}-${k}`,
            artist: `Band ${gi}-${k}`,
            album: `LP ${gi}-${k}`,
            genre,
            bpm: 108,
            lossless: false,
            playedAt: localTimeDaysAgo(baseNow, (gi + k) % 4, 13, k * 10),
          })
        )
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("genre-bending-alchemist");
      expect(report.persona.title).toBe("Genre-Bending Alchemist");
    });

    it("identifies Crate-Digging Polyglot for diverse international artists across many genres", () => {
      const genres = ["J-Pop", "City Pop", "K-Pop", "Anime", "Shibuya-kei"];
      const artists = [
        "星野源", "米津玄師", "宇多田ヒカル", "坂本龍一", "山下達郎",
        "椎名林檎", "藤井風", "久石譲", "大貫妙子", "中森明菜",
        "竹内まりや", "松任谷由実", "細野晴臣", "高橋幸宏",
      ];
      const history = artists.map((artist, i) =>
        makeEvent({
          trackId: `cp-${i}`,
          title: `曲 ${i}`,
          artist,
          album: `Album ${i}`,
          genre: genres[i % genres.length],
          bpm: 110,
          lossless: false,
          playedAt: localTimeDaysAgo(baseNow, i % 4, 14, i),
        })
      );
      const report = computeLookbackReport([], "month", { history, nowMs });
      expect(report.persona.id).toBe("crate-digging-polyglot");
      expect(report.persona.title).toBe("Crate-Digging Polyglot");
    });
  });

  it("handles empty history and empty catalog gracefully without NaN or throwing", () => {
    const emptyMonth = computeLookbackReport([], "month", { history: [], nowMs });
    expect(emptyMonth.totalPlays).toBe(0);
    expect(emptyMonth.totalMinutes).toBe(0);
    expect(emptyMonth.topArtist).toBeNull();
    expect(emptyMonth.listeningClock.peakBingeDay).toBeNull();
    expect(emptyMonth.loyalty.fullListenPct).toBeNull();
    expect(emptyMonth.musicalEras).toEqual([]);
    expect(emptyMonth.persona.evidencePills).toHaveLength(3);

    const emptyAll = computeLookbackReport([], "all", { history: [], nowMs });
    expect(emptyAll.totalPlays).toBe(0);
    expect(emptyAll.coverageNote).toBeNull();
  });

  it("never transitively merges distinct collaborating artists into one mega-artist", () => {
    const tracks = [
      makeTrack({ id: "c1", title: "Collab 1", artist: "Alohaii; Yuuna Nini", plays: 10 }),
      makeTrack({ id: "c2", title: "Collab 2", artist: "Alohaii; Miori Celesta", plays: 10 }),
      makeTrack({ id: "c3", title: "Collab 3", artist: "LEVEL NINE; Cosmograph; Miori Celesta", plays: 10 }),
      makeTrack({ id: "c4", title: "Collab 4", artist: "Mori Calliope; AmaLee", plays: 10 }),
      makeTrack({ id: "c5", title: "Collab 5", artist: "AmaLee; Cosmograph", plays: 10 }),
      makeTrack({ id: "c6", title: "Solo Miku JP", artist: "初音ミク", plays: 15 }),
      makeTrack({ id: "c7", title: "Solo Miku EN", artist: "Hatsune Miku", plays: 20 }),
    ];

    const report = computeLookbackReport(tracks, "all", { history: [], nowMs });
    // Distinct primary artists stay separate (Alohaii, LEVEL NINE, Mori Calliope, AmaLee, Hatsune Miku = 5)
    expect(report.uniqueArtists).toBe(5);
    expect(report.topArtist?.name).toBe("Hatsune Miku");
    expect(report.topArtist?.plays).toBe(35);
    expect(report.topArtist?.aliases).toEqual(["初音ミク"]);
  });
});

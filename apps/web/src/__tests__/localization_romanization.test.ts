import { beforeEach, describe, expect, it } from "vitest";
import {
  hasNonLatinScript,
  needsRemoteRomanization,
  romanizeLyricText,
} from "../lib/lyricsParser";
import {
  getSearchAliases,
  matchesLocalizedSearch,
  resetLocalizationCachesForTest,
  resolveLocalizedDisplay,
  seedLocalizedMetadataEntry,
} from "../lib/localizationStore";

describe("v2.7.0-dev-4.12: Localization, Romanization & Search Aliases", () => {
  beforeEach(() => {
    localStorage.clear();
    resetLocalizationCachesForTest();
  });

  it("detects non-Latin scripts and romanizes Kana, Hangul, Cyrillic, and Greek offline", () => {
    expect(hasNonLatinScript("米津玄師")).toBe(true);
    expect(hasNonLatinScript("강남스타일")).toBe(true);
    expect(hasNonLatinScript("Кино")).toBe(true);
    expect(hasNonLatinScript("Ελλάδα")).toBe(true);
    expect(hasNonLatinScript("Twenty One Pilots")).toBe(false);

    expect(needsRemoteRomanization("紅蓮華")).toBe(true);
    expect(needsRemoteRomanization("ありがとう")).toBe(false);

    expect(romanizeLyricText("ありがとう")).toBe("arigatou");
    expect(romanizeLyricText("Кино")).toBe("Kino");
    expect(romanizeLyricText("Ελλάδα")).toBe("Ellada");
    expect(romanizeLyricText("Hello World")).toBeNull();
  });

  it("resolves alongside vs prefer_localized vs off display modes cleanly", () => {
    const entry = {
      kind: "artist" as const,
      sourceText: "米津玄師",
      targetLang: "en",
      romanized: "Yonezu Kenshi",
      translated: "Kenshi Yonezu",
      sourceLang: "ja",
      provider: "musicbrainz",
    };

    expect(resolveLocalizedDisplay("米津玄師", entry, "off")).toEqual({
      primary: "米津玄師",
      secondary: null,
    });
    expect(resolveLocalizedDisplay("米津玄師", entry, "alongside")).toEqual({
      primary: "米津玄師",
      secondary: "Kenshi Yonezu",
    });
    expect(resolveLocalizedDisplay("米津玄師", entry, "prefer_localized")).toEqual({
      primary: "Kenshi Yonezu",
      secondary: "米津玄師",
    });
  });

  it("matches Latin search queries against cached non-Latin aliases", () => {
    seedLocalizedMetadataEntry({
      kind: "artist",
      sourceText: "米津玄師",
      targetLang: "en",
      romanized: "Yonezu Kenshi",
      translated: "Kenshi Yonezu",
      sourceLang: "ja",
      provider: "musicbrainz",
    });
    seedLocalizedMetadataEntry({
      kind: "track",
      sourceText: "紅蓮華",
      targetLang: "en",
      romanized: "Gurenge",
      translated: "Red Lotus",
      sourceLang: "ja",
      provider: "google",
    });

    expect(getSearchAliases("米津玄師", "en")).toContain("kenshi yonezu");
    expect(matchesLocalizedSearch("米津玄師", "kenshi", "en")).toBe(true);
    expect(matchesLocalizedSearch("紅蓮華", "gurenge", "en")).toBe(true);
    expect(matchesLocalizedSearch("紅蓮華", "red lotus", "en")).toBe(true);
    expect(matchesLocalizedSearch("紅蓮華", "beatles", "en")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  parseEnhancedLrc,
  parseLyricsAuto,
  parseTtmlLyrics,
  romanizeLyricText,
} from "../lib/lyricsParser";

describe("Word-by-Word ELRC/TTML Lyrics & Romanization", () => {
  it("parses Enhanced LRC (ELRC) word-level timestamps and computes word endSec", () => {
    const raw = [
      "[00:10.00]<00:10.00>Hello <00:10.45>world <00:11.00>tonight",
      "[00:13.00]<00:13.00>Next <00:13.50>line",
    ].join("\n");

    const lines = parseEnhancedLrc(raw);
    expect(lines).toHaveLength(2);
    expect(lines[0].text).toBe("Hello world tonight");
    expect(lines[0].words).toHaveLength(3);
    expect(lines[0].words?.[0]).toEqual({ timeSec: 10, endSec: 10.45, text: "Hello " });
    expect(lines[0].words?.[1]).toEqual({ timeSec: 10.45, endSec: 11, text: "world " });
    expect(lines[0].words?.[2]).toEqual({ timeSec: 11, endSec: 13, text: "tonight" });
  });

  it("merges duplicate-timestamp LRC lines as translations", () => {
    const raw = [
      "[00:05.00]夢の中で",
      "[00:05.00]Inside a dream",
    ].join("\n");

    const lines = parseEnhancedLrc(raw);
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe("夢の中で");
    expect(lines[0].translation).toBe("Inside a dream");
  });

  it("auto-detects and parses TTML word-level spans and translations", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
  <body>
    <div>
      <p begin="00:00:12.500" end="00:00:16.000">
        <span begin="12.5s" end="13.2s">Sing </span>
        <span begin="13.2s" end="14.5s">along</span>
        <span ttm:role="x-translation">Canta conmigo</span>
      </p>
    </div>
  </body>
</tt>`;

    const lines = parseLyricsAuto(ttml);
    expect(lines).toHaveLength(1);
    expect(lines[0].timeSec).toBeCloseTo(12.5, 3);
    expect(lines[0].endSec).toBeCloseTo(16.0, 3);
    expect(lines[0].text).toBe("Sing along");
    expect(lines[0].words).toHaveLength(2);
    expect(lines[0].words?.[1].timeSec).toBeCloseTo(13.2, 3);
    expect(lines[0].translation).toBe("Canta conmigo");
    expect(parseTtmlLyrics(ttml)).toHaveLength(1);
  });

  it("romanizes Japanese Kana, Korean Hangul, and Cyrillic while returning null for Latin", () => {
    expect(romanizeLyricText("こんにちは")).toBe("konnichiha");
    expect(romanizeLyricText("사랑해")).toBe("saranghae");
    expect(romanizeLyricText("Привет")).toBe("Privet");
    expect(romanizeLyricText("Already English")).toBeNull();
  });
});

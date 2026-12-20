import type { LyricLine, LyricWord } from "../types/music";

function parseTimestampParts(minsStr: string, secsStr: string, fracStr?: string): number {
  const mins = Number(minsStr);
  const secs = Number(secsStr);
  const fracRaw = fracStr ?? "0";
  const frac = Number(fracRaw) / Math.pow(10, fracRaw.length);
  const total = mins * 60 + secs + (Number.isFinite(frac) ? frac : 0);
  return Number.isFinite(total) ? total : NaN;
}

/** Parse a TTML time expression (`00:01:23.450`, `1:23.45`, `12.34s`, `1234ms`). */
export function parseTtmlTime(raw: string | null | undefined): number {
  if (!raw) return NaN;
  const s = raw.trim();
  if (!s) return NaN;
  if (s.endsWith("ms")) {
    const ms = Number(s.slice(0, -2));
    return Number.isFinite(ms) ? ms / 1000 : NaN;
  }
  if (s.endsWith("s")) {
    const sec = Number(s.slice(0, -1));
    return Number.isFinite(sec) ? sec : NaN;
  }
  const parts = s.split(":");
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const sec = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(sec)
      ? h * 3600 + m * 60 + sec
      : NaN;
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const sec = Number(parts[1]);
    return Number.isFinite(m) && Number.isFinite(sec) ? m * 60 + sec : NaN;
  }
  const num = Number(s);
  return Number.isFinite(num) ? num : NaN;
}

const ELRC_WORD_TAG_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const LRC_LINE_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function extractElrcWords(body: string): { cleanText: string; words?: LyricWord[] } {
  ELRC_WORD_TAG_RE.lastIndex = 0;
  const matches = [...body.matchAll(ELRC_WORD_TAG_RE)];
  if (matches.length === 0) {
    return { cleanText: body.trim() };
  }

  const words: LyricWord[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const startIdx = (m.index ?? 0) + m[0].length;
    const endIdx = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length;
    const segText = body.slice(startIdx, endIdx);
    const timeSec = parseTimestampParts(m[1], m[2], m[3]);
    if (!Number.isFinite(timeSec) || !segText) continue;
    words.push({ timeSec, text: segText });
  }

  for (let i = 0; i < words.length - 1; i++) {
    words[i].endSec = words[i + 1].timeSec;
  }

  const cleanText = body.replace(ELRC_WORD_TAG_RE, "").replace(/\s{2,}/g, " ").trim();
  return {
    cleanText: cleanText || "♪",
    words: words.length > 0 ? words : undefined,
  };
}

/**
 * Parse standard LRC and Enhanced LRC (ELRC `<mm:ss.xx>` word-level timestamps).
 * Also merges adjacent lines sharing the exact same timestamp as `translation`.
 */
export function parseEnhancedLrc(raw: string): LyricLine[] {
  const parsed: LyricLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    LRC_LINE_TAG_RE.lastIndex = 0;
    const matches = [...rawLine.matchAll(LRC_LINE_TAG_RE)];
    if (matches.length === 0) continue;
    const body = rawLine.replace(LRC_LINE_TAG_RE, "").trim();
    const { cleanText, words } = extractElrcWords(body);

    for (const m of matches) {
      const timeSec = parseTimestampParts(m[1], m[2], m[3]);
      if (!Number.isFinite(timeSec)) continue;
      parsed.push({
        timeSec,
        text: cleanText || "♪",
        ...(words ? { words: words.map((w) => ({ ...w })) } : {}),
      });
    }
  }

  parsed.sort((a, b) => a.timeSec - b.timeSec);

  // Merge duplicate-timestamp lines where the second line is a translation
  const merged: LyricLine[] = [];
  for (const item of parsed) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.timeSec - item.timeSec) < 0.02 &&
      !prev.translation &&
      item.text !== "♪" &&
      prev.text !== "♪" &&
      item.text !== prev.text
    ) {
      prev.translation = item.text;
    } else {
      merged.push(item);
    }
  }

  // Fill line endSec and last word endSec from next line when word-level timing is present
  for (let i = 0; i < merged.length - 1; i++) {
    const nextStart = merged[i + 1].timeSec;
    const w = merged[i].words;
    if (w && w.length > 0) {
      if (merged[i].endSec === undefined) {
        merged[i].endSec = nextStart;
      }
      if (w[w.length - 1].endSec === undefined) {
        w[w.length - 1].endSec = nextStart;
      }
    }
  }

  return merged;
}

/** Parse TTML (`<tt>...<p begin="..." end="..."><span>word</span></p>...</tt>`) lyrics. */
export function parseTtmlLyrics(raw: string): LyricLine[] {
  if (typeof DOMParser === "undefined") return [];
  const doc = new DOMParser().parseFromString(raw, "application/xml");
  if (doc.querySelector("parsererror")) return [];

  const paragraphs = [...doc.getElementsByTagName("p")];
  const lines: LyricLine[] = [];

  for (const p of paragraphs) {
    const begin = parseTtmlTime(p.getAttribute("begin"));
    if (!Number.isFinite(begin)) continue;
    const end = parseTtmlTime(p.getAttribute("end"));

    const spans = [...p.getElementsByTagName("span")];
    const words: LyricWord[] = [];
    const translations: string[] = [];
    const mainParts: string[] = [];

    if (spans.length > 0) {
      for (const sp of spans) {
        const role = sp.getAttribute("ttm:role") ?? sp.getAttribute("role") ?? "";
        const txt = sp.textContent ?? "";
        if (!txt) continue;
        if (role === "x-translation" || role === "translation") {
          translations.push(txt.trim());
          continue;
        }
        const wBegin = parseTtmlTime(sp.getAttribute("begin"));
        const wEnd = parseTtmlTime(sp.getAttribute("end"));
        mainParts.push(txt);
        if (Number.isFinite(wBegin)) {
          words.push({
            timeSec: wBegin,
            endSec: Number.isFinite(wEnd) ? wEnd : undefined,
            text: txt,
          });
        }
      }
    }

    const fullText = (mainParts.length > 0 ? mainParts.join("") : p.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!fullText) continue;

    lines.push({
      timeSec: begin,
      endSec: Number.isFinite(end) ? end : undefined,
      text: fullText,
      words: words.length > 0 ? words : undefined,
      translation: translations.length > 0 ? translations.join(" ") : undefined,
    });
  }

  lines.sort((a, b) => a.timeSec - b.timeSec);
  return lines;
}

/** Auto-detect TTML vs ELRC/LRC and parse into structured `LyricLine[]`. */
export function parseLyricsAuto(raw: string): LyricLine[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/^<\?xml|^<tt\b/i.test(trimmed) || (/<p\b[^>]*\bbegin=/i.test(trimmed) && /<\/p>/i.test(trimmed))) {
    const ttml = parseTtmlLyrics(trimmed);
    if (ttml.length > 0) return ttml;
  }
  return parseEnhancedLrc(raw);
}

// Lightweight offline transliteration for Japanese Kana, Korean Hangul, and Cyrillic
const KANA_DIGRAPHS: Record<string, string> = {
  きゃ: "kya", きゅ: "kyu", きょ: "kyo", しゃ: "sha", しゅ: "shu", しょ: "sho",
  ちゃ: "cha", ちゅ: "chu", ちょ: "cho", にゃ: "nya", にゅ: "nyu", にょ: "nyo",
  ひゃ: "hya", ひゅ: "hyu", ひょ: "hyo", みゃ: "mya", みゅ: "myu", みょ: "myo",
  りゃ: "rya", りゅ: "ryu", りょ: "ryo", ぎゃ: "gya", ぎゅ: "gyu", ぎょ: "gyo",
  じゃ: "ja", じゅ: "ju", じょ: "jo", びゃ: "bya", びゅ: "byu", びょ: "byo",
  ぴゃ: "pya", ぴゅ: "pyu", ぴょ: "pyo",
};

const KANA_MAP: Record<string, string> = {
  あ: "a", い: "i", う: "u", え: "e", お: "o",
  か: "ka", き: "ki", く: "ku", け: "ke", こ: "ko",
  さ: "sa", し: "shi", す: "su", せ: "se", そ: "so",
  た: "ta", ち: "chi", つ: "tsu", て: "te", と: "to",
  な: "na", に: "ni", ぬ: "nu", ね: "ne", の: "no",
  は: "ha", ひ: "hi", ふ: "fu", へ: "he", ほ: "ho",
  ま: "ma", み: "mi", む: "mu", め: "me", も: "mo",
  や: "ya", ゆ: "yu", よ: "yo",
  ら: "ra", り: "ri", る: "ru", れ: "re", ろ: "ro",
  わ: "wa", を: "wo", ん: "n",
  が: "ga", ぎ: "gi", ぐ: "gu", げ: "ge", ご: "go",
  ざ: "za", じ: "ji", ず: "zu", ぜ: "ze", ぞ: "zo",
  だ: "da", ぢ: "ji", づ: "zu", で: "de", ど: "do",
  ば: "ba", び: "bi", ぶ: "bu", べ: "be", ぼ: "bo",
  ぱ: "pa", ぴ: "pi", ぷ: "pu", ぺ: "pe", ぽ: "po",
  ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o",
};

const CYRILLIC_MAP: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

const GREEK_MAP: Record<string, string> = {
  α: "a", ά: "a", β: "v", γ: "g", δ: "d", ε: "e", έ: "e", ζ: "z", η: "i", ή: "i",
  θ: "th", ι: "i", ί: "i", ϊ: "i", κ: "k", λ: "l", μ: "m", ν: "n", ξ: "x",
  ο: "o", ό: "o", π: "p", ρ: "r", σ: "s", ς: "s", τ: "t", υ: "y", ύ: "y", ϋ: "y",
  φ: "f", χ: "ch", ψ: "ps", ω: "o", ώ: "o",
};

const HANGUL_INITIAL = ["g","kk","n","d","tt","r","m","b","pp","s","ss","","j","jj","ch","k","t","p","h"];
const HANGUL_MEDIAL = ["a","ae","ya","yae","eo","e","yeo","ye","o","wa","wae","oe","yo","u","wo","we","wi","yu","eu","ui","i"];
const HANGUL_FINAL = ["","k","k","ks","n","nj","nh","t","l","lk","lm","lb","ls","lt","lp","lh","m","p","ps","t","t","ng","t","t","k","t","p","h"];

export function hasNonLatinScript(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff\u0370-\u03ff\u0590-\u06ff\u0900-\u097f\u0e00-\u0e7f]/.test(
    text
  );
}

/**
 * Returns true when text contains scripts that require dictionary/context-aware
 * romanization (e.g. CJK Kanji/Hanzi, Arabic, Hebrew, Thai, Devanagari).
 */
export function needsRemoteRomanization(text: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u0590-\u06ff\u0900-\u097f\u0e00-\u0e7f]/.test(text);
}

function katakanaToHiragana(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCharCode(code - 0x60);
  }
  return ch;
}

/**
 * Offline romanization for Japanese Kana, Korean Hangul, Cyrillic, and Greek text.
 * Returns `null` when the text contains no transliterable non-Latin characters.
 */
export function romanizeLyricText(text: string): string | null {
  const hasTransliterable = /[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0370-\u03ff]/.test(text);
  if (!hasTransliterable) return null;

  let out = "";
  for (let i = 0; i < text.length; i++) {
    const rawCh = text[i];
    const code = rawCh.charCodeAt(0);

    // Korean Hangul syllable
    if (code >= 0xac00 && code <= 0xd7a3) {
      const s = code - 0xac00;
      const ini = Math.floor(s / 588);
      const med = Math.floor((s % 588) / 28);
      const fin = s % 28;
      out += HANGUL_INITIAL[ini] + HANGUL_MEDIAL[med] + HANGUL_FINAL[fin];
      continue;
    }

    // Japanese Kana (convert Katakana to Hiragana first)
    const ch = katakanaToHiragana(rawCh);
    const nextCh = i + 1 < text.length ? katakanaToHiragana(text[i + 1]) : "";
    if (ch === "っ" && nextCh && KANA_MAP[nextCh]) {
      out += KANA_MAP[nextCh][0];
      continue;
    }
    if (ch === "ー") {
      continue;
    }
    const digraph = ch + nextCh;
    if (KANA_DIGRAPHS[digraph]) {
      out += KANA_DIGRAPHS[digraph];
      i++;
      continue;
    }
    if (KANA_MAP[ch]) {
      out += KANA_MAP[ch];
      continue;
    }

    // Cyrillic & Greek
    const lower = rawCh.toLowerCase();
    if (lower in CYRILLIC_MAP) {
      const mapped = CYRILLIC_MAP[lower];
      out += rawCh !== lower && mapped.length > 0
        ? mapped[0].toUpperCase() + mapped.slice(1)
        : mapped;
      continue;
    }
    if (lower in GREEK_MAP) {
      const mapped = GREEK_MAP[lower];
      out += rawCh !== lower && mapped.length > 0
        ? mapped[0].toUpperCase() + mapped.slice(1)
        : mapped;
      continue;
    }

    out += rawCh;
  }

  const cleaned = out.replace(/\s{2,}/g, " ").trim();
  return cleaned && cleaned !== text ? cleaned : null;
}

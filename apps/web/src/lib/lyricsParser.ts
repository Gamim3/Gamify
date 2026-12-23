import type { LyricLine, LyricWord } from "../types/music";

export type LyricSinger = "v1" | "v2" | "duet";

export interface ParsedLyricWord extends LyricWord {
  startTimeSec?: number;
  isBackground?: boolean;
  singer?: LyricSinger;
}

export interface ParsedLyricLine extends LyricLine {
  words?: ParsedLyricWord[];
  singer?: LyricSinger;
  isBackground?: boolean;
  backgroundText?: string;
  backgroundWords?: ParsedLyricWord[];
}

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
const LRC_SINGER_PREFIX_RE = /^(?:v1|v2|duet|both|all)\s*:\s*/i;
const TRAILING_BG_RE = /^(.*?)\s*(?:\(([^()]{1,80})\)|（([^（）]{1,80})）)\s*$/;
const FULL_BG_RE = /^\s*(?:\(([^()]{1,80})\)|（([^（）]{1,80})）)\s*$/;

const NON_BACKING_REPEAT_RE = /^(?:x\s*\d+|\d+\s*x|repeat(?:\s*(?:x?\d+|\d+x))?|bis)$/i;
const NON_BACKING_SECTION_RE =
  /^(?:intro|outro|chorus|refrain|verse(?:\s*\d+)?|pre-?chorus|post-?chorus|bridge|hook|interlude|instrumental|inst\.?|solo|(?:guitar|drum|piano|sax|saxophone|synth|bass|violin|strings)\s+solo|break|drop|music|end|ending|fade\s+out|spoken|dialogue|narration|skit|ad-?lib)$/i;
const NON_BACKING_CREDIT_OR_EDITION_RE =
  /^(?:feat\.?|ft\.?|featuring|with|prod\.?|produced\s+by|arranged\s+by|lyrics?\s+by|music\s+by|composed\s+by|cv[:.\s]|vo[:.\s]|ver\.?|version|tv\s+size|short\s+ver|full\s+ver|movie\s+ver|game\s+ver|acoustic(?:\s+ver)?|instrumental\s+ver|remix|remaster(?:ed)?|live(?:\s+at|\s+in|\s+from|\s+ver)?|explicit|clean|bonus\s+track|deluxe|edition|ost|soundtrack)\b/i;

function isNonBackingParenContent(rawInner: string): boolean {
  const inner = rawInner.trim();
  if (!inner || inner.length > 64) return true;
  // Purely punctuation, numbers, or musical symbols
  if (!/[\p{L}]/u.test(inner)) return true;
  if (NON_BACKING_REPEAT_RE.test(inner)) return true;
  if (NON_BACKING_SECTION_RE.test(inner)) return true;
  if (NON_BACKING_CREDIT_OR_EDITION_RE.test(inner)) return true;
  return false;
}

function parseLrcSingerPrefix(body: string): { singer?: LyricSinger; rest: string } {
  const m = LRC_SINGER_PREFIX_RE.exec(body);
  if (!m) return { rest: body };
  const token = m[0].replace(/[:\s]+$/g, "").toLowerCase();
  const rest = body.slice(m[0].length).trim();
  if (token === "v1") return { singer: "v1", rest };
  if (token === "v2") return { singer: "v2", rest };
  return { singer: "duet", rest };
}

function splitParenthesizedBacking(text: string): {
  mainText: string;
  isBackground?: boolean;
  backgroundText?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { mainText: trimmed };
  const fullMatch = FULL_BG_RE.exec(trimmed);
  if (fullMatch) {
    const inner = (fullMatch[1] ?? fullMatch[2] ?? "").trim();
    if (inner && !isNonBackingParenContent(inner)) {
      return {
        mainText: trimmed,
        isBackground: true,
      };
    }
    return { mainText: trimmed };
  }
  const trailMatch = TRAILING_BG_RE.exec(trimmed);
  if (trailMatch) {
    const lead = trailMatch[1].trim();
    const bg = (trailMatch[2] ?? trailMatch[3] ?? "").trim();
    if (lead && bg && !isNonBackingParenContent(bg)) {
      return {
        mainText: lead,
        backgroundText: bg,
      };
    }
  }
  return { mainText: trimmed };
}

function resolveSingleTtmlAgentToken(
  token: string,
  agentMap: Map<string, LyricSinger>
): LyricSinger | undefined {
  const cleaned = token.trim().replace(/^#+/, "");
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (agentMap.has(cleaned)) return agentMap.get(cleaned);
  if (agentMap.has(lower)) return agentMap.get(lower);
  if (
    lower === "duet" ||
    lower === "both" ||
    lower === "all" ||
    lower === "group" ||
    lower === "chorus" ||
    lower === "choir" ||
    lower === "ensemble" ||
    lower === "v1000" ||
    lower === "v2000" ||
    lower === "v1001" ||
    lower === "v3" ||
    lower === "v4" ||
    lower === "v5" ||
    /^v\d{4,}$/.test(lower)
  ) {
    return "duet";
  }
  if (lower === "v1" || lower === "singer1" || lower === "person1" || lower === "voice1") {
    return "v1";
  }
  if (lower === "v2" || lower === "singer2" || lower === "person2" || lower === "voice2") {
    return "v2";
  }
  return undefined;
}

/**
 * Normalizes a TTML / KPoe / LyricsPlus singer agent identifier (e.g. `"v1"`, `"v2"`, `"v3"`, `"v1000"`, `"v1 v2"`)
 * into Gamify's canonical `"v1" | "v2" | "duet"` singer alignment tag.
 */
export function normalizeSingerAgent(rawAgent: string | null | undefined): LyricSinger | undefined {
  return resolveTtmlAgent(rawAgent, new Map());
}

function resolveTtmlAgent(
  rawAgent: string | null | undefined,
  agentMap: Map<string, LyricSinger>
): LyricSinger | undefined {
  if (!rawAgent) return undefined;
  const trimmed = rawAgent.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  if (tokens.length === 1) {
    return resolveSingleTtmlAgentToken(tokens[0], agentMap);
  }
  const resolved = new Set<LyricSinger>();
  for (const tok of tokens) {
    const s = resolveSingleTtmlAgentToken(tok, agentMap);
    if (s) resolved.add(s);
  }
  if (resolved.has("duet") || resolved.size > 1) return "duet";
  return resolved.values().next().value;
}

export function extractElrcWords(body: string): { cleanText: string; words?: ParsedLyricWord[] } {
  ELRC_WORD_TAG_RE.lastIndex = 0;
  const matches = [...body.matchAll(ELRC_WORD_TAG_RE)];
  if (matches.length === 0) {
    return { cleanText: body.trim() };
  }

  const words: ParsedLyricWord[] = [];
  let inParenDepth = 0;
  let activeParenIsBg = false;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const startIdx = (m.index ?? 0) + m[0].length;
    const endIdx = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length;
    const segText = body.slice(startIdx, endIdx);
    const timeSec = parseTimestampParts(m[1], m[2], m[3]);
    if (!Number.isFinite(timeSec) || !segText) continue;

    // Handle a segment like "falls (fade away)" by splitting lead vs parenthesized backing phrase
    if (inParenDepth === 0) {
      const splitMatch = /^([^()（）]+?)(\s*[（(]([^()（）]+)[）)]\s*)$/.exec(segText);
      if (splitMatch && !isNonBackingParenContent(splitMatch[3])) {
        words.push({ timeSec, text: splitMatch[1] });
        words.push({ timeSec, text: splitMatch[2].trim(), isBackground: true });
        continue;
      }
    }

    const opens = (segText.match(/[（(]/g) ?? []).length;
    const closes = (segText.match(/[）)]/g) ?? []).length;
    let isBg = inParenDepth > 0 && activeParenIsBg;
    if (inParenDepth === 0 && /^\s*[（(]/.test(segText)) {
      // Peek up to the matching closing paren in the remaining stripped line to test if it's a non-backing cue
      const restPlain = body
        .slice(startIdx)
        .replace(ELRC_WORD_TAG_RE, "")
        .trim();
      const parenPeek = /^[（(]([^()（）]*)[）)]/.exec(restPlain);
      const candidateInner = parenPeek ? parenPeek[1] : segText.replace(/^[（(\s]+|[）)\s]+$/g, "");
      activeParenIsBg = !isNonBackingParenContent(candidateInner);
      isBg = activeParenIsBg;
    }
    inParenDepth = Math.max(0, inParenDepth + opens - closes);
    if (inParenDepth === 0) {
      activeParenIsBg = false;
    }
    words.push({
      timeSec,
      text: segText,
      ...(isBg ? { isBackground: true } : {}),
    });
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
 * Also merges adjacent lines sharing the exact same timestamp as `translation`,
 * detects `v1:` / `v2:` / `duet:` singer prefixes, and detects parenthesized backing vocals.
 */
export function parseEnhancedLrc(raw: string): ParsedLyricLine[] {
  const parsed: ParsedLyricLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    LRC_LINE_TAG_RE.lastIndex = 0;
    const matches = [...rawLine.matchAll(LRC_LINE_TAG_RE)];
    if (matches.length === 0) continue;
    const rawBody = rawLine.replace(LRC_LINE_TAG_RE, "").trim();
    const { singer, rest } = parseLrcSingerPrefix(rawBody);
    const { cleanText, words } = extractElrcWords(rest);
    const bgSplit = splitParenthesizedBacking(cleanText);

    const leadWords = words?.filter((w) => !w.isBackground);
    const bgWords = words?.filter((w) => w.isBackground);
    const useSplitWords =
      Boolean(bgSplit.backgroundText) &&
      leadWords &&
      leadWords.length > 0 &&
      bgWords &&
      bgWords.length > 0;

    for (const m of matches) {
      const timeSec = parseTimestampParts(m[1], m[2], m[3]);
      if (!Number.isFinite(timeSec)) continue;
      parsed.push({
        timeSec,
        text: (bgSplit.mainText || cleanText || "♪"),
        ...(singer ? { singer } : {}),
        ...(bgSplit.isBackground ? { isBackground: true } : {}),
        ...(bgSplit.backgroundText ? { backgroundText: bgSplit.backgroundText } : {}),
        ...(useSplitWords
          ? {
              words: leadWords!.map((w) => ({ ...w, ...(singer ? { singer } : {}) })),
              backgroundWords: bgWords!.map((w) => ({ ...w, ...(singer ? { singer } : {}) })),
            }
          : words
            ? {
                words: words.map((w) => ({
                  ...w,
                  ...(singer ? { singer } : {}),
                  ...(bgSplit.isBackground ? { isBackground: true } : {}),
                })),
              }
            : {}),
      });
    }
  }

  parsed.sort((a, b) => a.timeSec - b.timeSec);

  // Merge duplicate-timestamp lines where the second line is a translation
  const merged: ParsedLyricLine[] = [];
  for (const item of parsed) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.timeSec - item.timeSec) < 0.02 &&
      !prev.translation &&
      !item.singer &&
      !item.isBackground &&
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

/** Parse TTML (`<tt>...<p begin="..." end="..." ttm:agent="v1"><span>word</span></p>...</tt>`) lyrics. */
export function parseTtmlLyrics(raw: string): ParsedLyricLine[] {
  if (typeof DOMParser === "undefined") return [];
  let normalizedXml = raw.trim();
  if (!normalizedXml) return [];
  // Ensure `ttm:` prefix is bound if used in fragment TTML without `xmlns:ttm`
  if (/\bttm:[a-zA-Z]/.test(normalizedXml) && !/\bxmlns:ttm\s*=/.test(normalizedXml)) {
    normalizedXml = normalizedXml.replace(
      /<((?:[a-zA-Z0-9_]+:)?tt)\b/i,
      '<$1 xmlns:ttm="http://www.w3.org/ns/ttml#metadata"'
    );
  }
  const doc = new DOMParser().parseFromString(normalizedXml, "application/xml");
  if (doc.querySelector("parsererror")) return [];

  const getAttrAnyNs = (el: Element, localName: string): string | null => {
    return (
      el.getAttribute(`ttm:${localName}`) ??
      el.getAttribute(`xml:${localName}`) ??
      el.getAttribute(localName) ??
      el.getAttributeNS?.("http://www.w3.org/ns/ttml#metadata", localName) ??
      el.getAttributeNS?.("http://www.w3.org/XML/1998/namespace", localName) ??
      null
    );
  };

  const hasRoleToken = (el: Element, targets: readonly string[]): boolean => {
    const rawRole = (getAttrAnyNs(el, "role") ?? "").trim().toLowerCase();
    if (!rawRole) return false;
    const tokens = rawRole.split(/\s+/);
    return tokens.some((t) => targets.includes(t));
  };

  const collectByLocalName = (root: Document | Element, local: string, prefixed: string): Element[] => {
    const seen = new Set<Element>();
    const out: Element[] = [];
    const addAll = (list: HTMLCollectionOf<Element> | Element[]) => {
      for (const el of Array.from(list)) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    };
    addAll(root.getElementsByTagName(local));
    addAll(root.getElementsByTagName(prefixed));
    if (typeof root.getElementsByTagNameNS === "function") {
      addAll(root.getElementsByTagNameNS("*", local));
    }
    return out;
  };

  // Map declared <ttm:agent xml:id="..." type="person|group|other"/> elements to v1 / v2 / duet
  const agentMap = new Map<string, LyricSinger>();
  const agentEls = collectByLocalName(doc, "agent", "ttm:agent");
  let personIdx = 0;
  for (const ag of agentEls) {
    const id = (getAttrAnyNs(ag, "id") ?? "").trim().replace(/^#+/, "");
    if (!id || agentMap.has(id)) continue;
    const type = (ag.getAttribute("type") ?? "").trim().toLowerCase();
    const idLower = id.toLowerCase();
    if (
      type === "group" ||
      type === "other" ||
      idLower === "duet" ||
      idLower === "both" ||
      idLower === "all" ||
      idLower === "chorus" ||
      idLower === "choir" ||
      idLower === "v1000" ||
      idLower === "v2000" ||
      idLower === "v1001" ||
      idLower === "v3"
    ) {
      agentMap.set(id, "duet");
      agentMap.set(idLower, "duet");
    } else if (idLower === "v2" || idLower === "singer2" || idLower === "person2") {
      agentMap.set(id, "v2");
      agentMap.set(idLower, "v2");
    } else if (idLower === "v1" || idLower === "singer1" || idLower === "person1") {
      agentMap.set(id, "v1");
      agentMap.set(idLower, "v1");
    } else {
      const assigned: LyricSinger = personIdx === 0 ? "v1" : personIdx === 1 ? "v2" : "duet";
      personIdx += 1;
      agentMap.set(id, assigned);
      agentMap.set(idLower, assigned);
    }
  }

  const paragraphs = collectByLocalName(doc, "p", "tt:p");
  const lines: ParsedLyricLine[] = [];

  const stripOuterParens = (s: string): string => {
    const m = /^(?:\(([^()]+)\)|（([^（）]+)）)$/.exec(s.trim());
    return m ? (m[1] ?? m[2] ?? s).trim() : s.trim();
  };

  const hasFollowingWhitespaceNode = (sp: Element): boolean => {
    const next = sp.nextSibling;
    if (!next || next.nodeType !== 3) return false;
    return /\s/.test(next.nodeValue ?? "");
  };

  for (const p of paragraphs) {
    const begin = parseTtmlTime(p.getAttribute("begin"));
    if (!Number.isFinite(begin)) continue;
    const end = parseTtmlTime(p.getAttribute("end"));
    const pAgentRaw = getAttrAnyNs(p, "agent");
    let singer = resolveTtmlAgent(pAgentRaw, agentMap);
    const pIsBg = hasRoleToken(p, ["x-bg", "bg", "background"]);

    const spans = collectByLocalName(p, "span", "tt:span");
    const words: ParsedLyricWord[] = [];
    const bgWords: ParsedLyricWord[] = [];
    const translations: string[] = [];
    const mainParts: string[] = [];
    const bgParts: string[] = [];
    const spanSingers = new Set<LyricSinger>();

    const hasSpanAncestorWithRole = (el: Element, roles: readonly string[]): boolean => {
      let cur = el.parentElement;
      while (cur && cur !== p) {
        if (hasRoleToken(cur, roles)) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    if (spans.length > 0) {
      for (const sp of spans) {
        const hasChildSpans = collectByLocalName(sp, "span", "tt:span").length > 0;
        const rawTxt = sp.textContent ?? "";
        if (!rawTxt) continue;

        if (hasRoleToken(sp, ["x-translation", "translation"])) {
          if (!hasChildSpans) translations.push(rawTxt.trim());
          continue;
        }
        if (hasSpanAncestorWithRole(sp, ["x-translation", "translation"])) {
          continue;
        }
        if (hasRoleToken(sp, ["x-roman", "roman"]) || hasSpanAncestorWithRole(sp, ["x-roman", "roman"])) {
          continue;
        }

        const isBgSpan =
          pIsBg ||
          hasRoleToken(sp, ["x-bg", "bg", "background"]) ||
          hasSpanAncestorWithRole(sp, ["x-bg", "bg", "background"]);

        // Container span (e.g. <span ttm:role="x-bg"><span begin="...">ooh</span></span>):
        // skip the container itself so its timed child spans are collected cleanly without duplication.
        if (hasChildSpans) continue;

        const txt =
          !/\s$/.test(rawTxt) && hasFollowingWhitespaceNode(sp) ? `${rawTxt} ` : rawTxt;

        const spSinger = resolveTtmlAgent(getAttrAnyNs(sp, "agent"), agentMap) ?? singer;
        if (spSinger && !isBgSpan) {
          spanSingers.add(spSinger);
        }

        const wBegin = parseTtmlTime(sp.getAttribute("begin"));
        const wEnd = parseTtmlTime(sp.getAttribute("end"));

        if (isBgSpan && !pIsBg) {
          bgParts.push(txt);
          if (Number.isFinite(wBegin)) {
            bgWords.push({
              timeSec: wBegin,
              startTimeSec: wBegin,
              endSec: Number.isFinite(wEnd) ? wEnd : undefined,
              text: txt,
              isBackground: true,
              ...(spSinger ? { singer: spSinger } : {}),
            });
          }
        } else {
          mainParts.push(txt);
          if (Number.isFinite(wBegin)) {
            words.push({
              timeSec: wBegin,
              startTimeSec: wBegin,
              endSec: Number.isFinite(wEnd) ? wEnd : undefined,
              text: txt,
              ...(pIsBg ? { isBackground: true } : {}),
              ...(spSinger ? { singer: spSinger } : {}),
            });
          }
        }
      }
    }

    if (!singer && spanSingers.size > 0) {
      singer = spanSingers.has("duet") || spanSingers.size > 1
        ? "duet"
        : spanSingers.values().next().value;
    }

    // Fill missing word endSec from next word or paragraph end
    const fillWordEnds = (list: ParsedLyricWord[]) => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].endSec === undefined) {
          if (i + 1 < list.length) {
            list[i].endSec = list[i + 1].timeSec;
          } else if (Number.isFinite(end)) {
            list[i].endSec = end;
          }
        }
      }
      if (list.length > 0) {
        list[list.length - 1].text = list[list.length - 1].text.replace(/\s+$/, "");
      }
    };
    fillWordEnds(words);
    fillWordEnds(bgWords);

    const rawMain = (mainParts.length > 0 ? mainParts.join("") : bgParts.length === 0 ? p.textContent ?? "" : "")
      .replace(/\s+/g, " ")
      .trim();
    const rawBgJoined = bgParts.join("").replace(/\s+/g, " ").trim();
    const rawBg = rawBgJoined ? stripOuterParens(rawBgJoined) : "";

    if (!rawMain && !rawBg) continue;

    // If a paragraph ONLY had an x-bg span and no lead text, treat the whole line as a background vocal line
    if (!rawMain && rawBg) {
      lines.push({
        timeSec: begin,
        endSec: Number.isFinite(end) ? end : undefined,
        text: rawBg,
        isBackground: true,
        ...(singer ? { singer } : {}),
        ...(bgWords.length > 0 ? { words: bgWords } : {}),
        translation: translations.length > 0 ? translations.join(" ") : undefined,
      });
      continue;
    }

    // Also support parenthesized backing vocals on plain <p> lines without spans
    const plainBgSplit =
      spans.length === 0 && !pIsBg && !rawBg ? splitParenthesizedBacking(rawMain) : null;

    lines.push({
      timeSec: begin,
      endSec: Number.isFinite(end) ? end : undefined,
      text: plainBgSplit?.mainText || rawMain,
      ...(singer ? { singer } : {}),
      ...(pIsBg || plainBgSplit?.isBackground ? { isBackground: true } : {}),
      ...(rawBg
        ? { backgroundText: rawBg }
        : plainBgSplit?.backgroundText
          ? { backgroundText: plainBgSplit.backgroundText }
          : {}),
      ...(bgWords.length > 0 ? { backgroundWords: bgWords } : {}),
      words: words.length > 0 ? words : undefined,
      translation: translations.length > 0 ? translations.join(" ") : undefined,
    });
  }

  lines.sort((a, b) => a.timeSec - b.timeSec);
  return lines;
}

/** Auto-detect TTML vs ELRC/LRC and parse into structured `ParsedLyricLine[]`. */
export function parseLyricsAuto(raw: string): ParsedLyricLine[] {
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

export const CUSTOM_CSS_STORAGE_KEY = "gamify_custom_css_v1";
export const CUSTOM_CSS_STYLE_ID = "gamify-custom-css";
export const CUSTOM_CSS_MAX_BYTES = 32 * 1024; // 32 KB hard cap

export interface SanitizeCssResult {
  css: string;
  wasModified: boolean;
  truncated: boolean;
  strippedReasons: string[];
  byteLength: number;
}

export interface CustomCssPreset {
  id: string;
  name: string;
  description: string;
  css: string;
}

export const CUSTOM_CSS_PRESETS: CustomCssPreset[] = [
  {
    id: "cyber-glass",
    name: "Cyber Glass",
    description: "Electric cyan & magenta neon edges with frosted glass depth.",
    css: `:root {
  --gamify-accent: #22d3ee;
  --gamify-accent-soft: rgba(34, 211, 238, 0.18);
  --gamify-accent-glow: rgba(34, 211, 238, 0.42);
}

.gamify-settings-shell,
.gamify-settings-card {
  border-color: rgba(34, 211, 238, 0.28) !important;
  box-shadow: 0 0 28px rgba(34, 211, 238, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.08);
}

button[aria-pressed="true"] {
  box-shadow: 0 0 16px rgba(34, 211, 238, 0.28);
}`,
  },
  {
    id: "warm-vinyl",
    name: "Warm Vinyl",
    description: "Cozy analog amber warmth with soft golden highlights.",
    css: `:root {
  --gamify-accent: #f59e0b;
  --gamify-accent-soft: rgba(245, 158, 11, 0.18);
  --gamify-accent-glow: rgba(217, 119, 6, 0.35);
}

body {
  background-image: radial-gradient(circle at 20% 0%, rgba(245, 158, 11, 0.12), transparent 55%);
}

.gamify-settings-card {
  border-color: rgba(245, 158, 11, 0.22) !important;
  border-radius: 1.25rem;
}`,
  },
  {
    id: "minimal-mono",
    name: "Minimal Mono",
    description: "Crisp monochrome contrast with ultra-clean hairline borders.",
    css: `:root {
  --gamify-accent: #e4e4e7;
  --gamify-accent-soft: rgba(228, 228, 231, 0.14);
  --gamify-accent-glow: rgba(255, 255, 255, 0.22);
}

.gamify-settings-card,
.gamify-settings-inset {
  border-color: rgba(255, 255, 255, 0.14) !important;
  box-shadow: none !important;
}`,
  },
];

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

function truncateToMaxBytes(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (utf8ByteLength(text) <= maxBytes) {
    return { value: text, truncated: false };
  }
  // Binary search on string length to stay within UTF-8 byte cap without splitting surrogate pairs
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let sliced = text.slice(0, lo);
  // Avoid leaving a trailing lone high surrogate
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliced = sliced.slice(0, -1);
    }
  }
  return { value: sliced, truncated: true };
}

/**
 * Decode CSS hex escapes (\69, \000069 ) and ASCII backslash escapes (\i, \m)
 * so obfuscated rules like `@\69mport`, `u\72l(https://...)`, `\65xpression(...)`
 * cannot evade sanitization.
 */
function decodeCssEscapes(input: string): { output: string; hadSuspiciousEscape: boolean } {
  let current = input;
  let hadSuspiciousEscape = false;

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;

    // 0. Strip CSS string line continuations (\ followed by CRLF, LF, CR, or FF)
    // so quoted url("ht\
    // tps://...") cannot evade protocol filtering.
    const afterLineCont = current.replace(/\\(?:\r\n|[\r\n\f])/g, () => {
      hadSuspiciousEscape = true;
      changed = true;
      return "";
    });

    // 1. Decode CSS hex escapes: \1..6 hex digits + optional single whitespace
    const afterHex = afterLineCont.replace(
      /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g,
      (match, hex: string) => {
        const codePoint = Number.parseInt(hex, 16);
        if (Number.isNaN(codePoint) || codePoint === 0) {
          hadSuspiciousEscape = true;
          changed = true;
          return "";
        }
        // Decode printable ASCII & whitespace (0x09..0x7e) so obfuscated keywords normalize cleanly
        if (codePoint >= 0x09 && codePoint <= 0x7e) {
          hadSuspiciousEscape = true;
          changed = true;
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
    );

    // 2. Decode backslash-escaped ASCII identifier/URL punctuation characters (e.g. \i\m\p\o\r\t, \:)
    const afterAscii = afterHex.replace(
      /\\([a-zA-Z0-9_@:/().\-])/g,
      (_match, ch: string) => {
        hadSuspiciousEscape = true;
        changed = true;
        return ch;
      }
    );

    current = afterAscii;
    if (!changed) break;
  }

  return { output: current, hadSuspiciousEscape };
}

/**
 * Strip `expression(...)` including arbitrarily nested parentheses.
 */
function stripExpressions(input: string): { output: string; stripped: boolean } {
  let out = "";
  let i = 0;
  let stripped = false;
  const lower = input.toLowerCase();

  while (i < input.length) {
    const idx = lower.indexOf("expression", i);
    if (idx === -1) {
      out += input.slice(i);
      break;
    }
    // Check word boundary before "expression"
    const prev = idx > 0 ? lower[idx - 1] : " ";
    const isWordBoundary = !/[a-z0-9_-]/.test(prev);
    let after = idx + "expression".length;
    while (after < input.length && /\s/.test(input[after])) {
      after++;
    }
    if (isWordBoundary && input[after] === "(") {
      out += input.slice(i, idx);
      // Walk balanced parentheses
      let depth = 1;
      let cursor = after + 1;
      while (cursor < input.length && depth > 0) {
        if (input[cursor] === "(") depth++;
        else if (input[cursor] === ")") depth--;
        cursor++;
      }
      stripped = true;
      i = cursor;
    } else {
      out += input.slice(i, idx + "expression".length);
      i = idx + "expression".length;
    }
  }

  return { output: out, stripped };
}

/**
 * Strip `image-set(...)` and `-webkit-image-set(...)` including nested parentheses
 * so bare quoted URLs like `image-set("https://evil.example/a.png" 1x)` cannot
 * bypass `url(...)` filtering.
 */
function stripImageSets(input: string): { output: string; stripped: boolean } {
  let out = "";
  let i = 0;
  let stripped = false;
  const lower = input.toLowerCase();
  const prefixes = ["-webkit-image-set", "image-set"];

  while (i < input.length) {
    let nextIdx = -1;
    let matchedPrefix = "";
    for (const prefix of prefixes) {
      const idx = lower.indexOf(prefix, i);
      if (idx !== -1 && (nextIdx === -1 || idx < nextIdx)) {
        nextIdx = idx;
        matchedPrefix = prefix;
      }
    }
    if (nextIdx === -1) {
      out += input.slice(i);
      break;
    }
    const prev = nextIdx > 0 ? lower[nextIdx - 1] : " ";
    const isWordBoundary = !/[a-z0-9_-]/.test(prev);
    let after = nextIdx + matchedPrefix.length;
    while (after < input.length && /\s/.test(input[after])) {
      after++;
    }
    if (isWordBoundary && input[after] === "(") {
      out += input.slice(i, nextIdx);
      out += "none";
      let depth = 1;
      let cursor = after + 1;
      while (cursor < input.length && depth > 0) {
        if (input[cursor] === "(") depth++;
        else if (input[cursor] === ")") depth--;
        cursor++;
      }
      stripped = true;
      i = cursor;
    } else {
      out += input.slice(i, nextIdx + matchedPrefix.length);
      i = nextIdx + matchedPrefix.length;
    }
  }

  return { output: out, stripped };
}

/**
 * Sanitize user-supplied custom CSS against exfiltration, script execution,
 * and parser-obfuscation bypasses.
 */
export function sanitizeCustomCss(raw: string): SanitizeCssResult {
  const original = typeof raw === "string" ? raw : "";
  const reasons = new Set<string>();

  // 1. Enforce 32 KB cap first
  const capped = truncateToMaxBytes(original, CUSTOM_CSS_MAX_BYTES);
  let css = capped.value;
  if (capped.truncated) {
    reasons.add("32 KB limit exceeded (truncated)");
  }

  // 2. Strip NUL bytes and disallowed control characters
  const withoutControl = css.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (withoutControl !== css) {
    reasons.add("control characters");
    css = withoutControl;
  }

  // 3. Strip all CSS comments (including unclosed trailing /*) so they can't split keywords
  const withoutComments = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
  if (withoutComments !== css) {
    reasons.add("CSS comments");
    css = withoutComments;
  }

  // 4. Decode CSS hex / backslash escape obfuscations (\69mport, u\72l, etc.)
  const decoded = decodeCssEscapes(css);
  if (decoded.hadSuspiciousEscape) {
    reasons.add("escape obfuscation");
    css = decoded.output;
  }

  // Run rule-stripping passes until stable (prevents nested reconstruction bypasses)
  for (let pass = 0; pass < 3; pass++) {
    const beforePass = css;

    // 4b. Re-strip CSS comments after escape decoding (blocks \2f\2a\2a\2f -> /**/ inside url())
    const withoutDecodedComments = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
    if (withoutDecodedComments !== css) {
      reasons.add("CSS comments");
      css = withoutDecodedComments;
    }

    // 5. Strip </style> breakout attempts
    const withoutStyleClose = css.replace(/<\s*\/\s*style[^>]*>/gi, "");
    if (withoutStyleClose !== css) {
      reasons.add("</style> tag");
      css = withoutStyleClose;
    }

    // 6. Strip @import rules
    const withoutImport = css.replace(/@import\b[^;{}]*(?:;|\r?\n|$)/gi, "");
    if (withoutImport !== css) {
      reasons.add("@import");
      css = withoutImport;
    }

    // 7. Strip @charset rules
    const withoutCharset = css.replace(/@charset\b[^;{}]*(?:;|\r?\n|$)/gi, "");
    if (withoutCharset !== css) {
      reasons.add("@charset");
      css = withoutCharset;
    }

    // 8. Strip url(...) with external / executable / data schemes
    const withoutDangerousUrl = css.replace(
      /url\s*\(\s*(['"]?)\s*(?:https?:|\/\/|javascript:|data:|vbscript:|file:)[^)]*\)/gi,
      "none"
    );
    if (withoutDangerousUrl !== css) {
      reasons.add("blocked url()");
      css = withoutDangerousUrl;
    }

    // 8b. Strip image-set(...) / -webkit-image-set(...) (can accept bare quoted URLs without url())
    const imageSetResult = stripImageSets(css);
    if (imageSetResult.stripped) {
      reasons.add("blocked image-set()");
      css = imageSetResult.output;
    }

    // 9. Strip IE expression(...)
    const exprResult = stripExpressions(css);
    if (exprResult.stripped) {
      reasons.add("expression()");
      css = exprResult.output;
    }

    // 10. Strip -moz-binding and legacy behavior properties
    const withoutMozBinding = css.replace(/-moz-binding\s*:[^;{}]*;?/gi, "");
    if (withoutMozBinding !== css) {
      reasons.add("-moz-binding");
      css = withoutMozBinding;
    }

    const withoutBehavior = css.replace(/\bbehavior\s*:[^;{}]*;?/gi, "");
    if (withoutBehavior !== css) {
      reasons.add("behavior");
      css = withoutBehavior;
    }

    if (css === beforePass) break;
  }

  // Re-enforce 32 KB cap after decoding
  const finalCapped = truncateToMaxBytes(css, CUSTOM_CSS_MAX_BYTES);
  css = finalCapped.value;
  if (finalCapped.truncated) {
    reasons.add("32 KB limit exceeded (truncated)");
  }

  const trimmedChanged = css !== original;
  return {
    css,
    wasModified: trimmedChanged || reasons.size > 0,
    truncated: capped.truncated || finalCapped.truncated,
    strippedReasons: Array.from(reasons),
    byteLength: utf8ByteLength(css),
  };
}

export function loadCustomCss(): string {
  try {
    if (typeof localStorage === "undefined") return "";
    const stored = localStorage.getItem(CUSTOM_CSS_STORAGE_KEY);
    if (!stored) return "";
    return sanitizeCustomCss(stored).css;
  } catch {
    return "";
  }
}

export function applyCustomCss(raw?: string): SanitizeCssResult {
  const source = raw === undefined ? loadCustomCss() : raw;
  const result = sanitizeCustomCss(source);

  if (typeof document !== "undefined") {
    const existing = document.getElementById(CUSTOM_CSS_STYLE_ID);
    if (!result.css.trim()) {
      existing?.remove();
    } else if (existing && existing.tagName.toLowerCase() === "style") {
      existing.textContent = result.css;
    } else {
      existing?.remove();
      const styleEl = document.createElement("style");
      styleEl.id = CUSTOM_CSS_STYLE_ID;
      styleEl.setAttribute("data-gamify-custom-css", "true");
      styleEl.textContent = result.css;
      document.head.appendChild(styleEl);
    }
  }

  return result;
}

export function saveCustomCss(raw: string): SanitizeCssResult {
  const result = applyCustomCss(raw);
  try {
    if (typeof localStorage !== "undefined") {
      if (!result.css.trim()) {
        localStorage.removeItem(CUSTOM_CSS_STORAGE_KEY);
      } else {
        localStorage.setItem(CUSTOM_CSS_STORAGE_KEY, result.css);
      }
    }
  } catch {
    // ignore storage quota errors
  }
  return result;
}

export function clearCustomCss(): void {
  saveCustomCss("");
}

/**
 * Lightweight typo-tolerant fuzzy search (exact substring + token prefix +
 * bounded Optimal String Alignment / Damerau-Levenshtein) with zero dependencies.
 */

function boundedDamerauLevenshtein(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev2 = new Array<number>(lb + 1).fill(0);
  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
}

function normalizeForFuzzy(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * Returns a relevance score > 0 if `query` fuzzy-matches `text`, or 0 if no match.
 * Higher score = better match.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = normalizeForFuzzy(query);
  if (!q) return 1;
  const t = normalizeForFuzzy(text);
  if (!t) return 0;

  // Fast path: exact substring match
  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) return 100;
  if (exactIdx > 0) return 80 - Math.min(20, exactIdx * 0.5);

  const qTokens = q.split(/\s+/).filter(Boolean);
  const tWords = t.split(/[\s\-_.,()[\]'"/]+/).filter(Boolean);
  if (qTokens.length === 0 || tWords.length === 0) return 0;

  let totalScore = 0;
  for (const qt of qTokens) {
    // Allow 1 typo for 3-5 char words ("pnk" -> "punk", "dfat" -> "daft"), 2 typos for 6+ char words
    const maxDist = qt.length >= 6 ? 2 : qt.length >= 3 ? 1 : 0;
    let bestTokenScore = 0;

    for (const tw of tWords) {
      if (tw.startsWith(qt)) {
        bestTokenScore = Math.max(bestTokenScore, 65);
        break;
      }
      if (tw.includes(qt)) {
        bestTokenScore = Math.max(bestTokenScore, 50);
        continue;
      }
      if (maxDist > 0) {
        const dFull = boundedDamerauLevenshtein(qt, tw, maxDist);
        if (dFull <= maxDist) {
          bestTokenScore = Math.max(bestTokenScore, 40 - dFull * 10);
          continue;
        }
        // Prefix typo match (e.g. "synthwav" vs "synthwave", "daftpnk" prefix)
        if (tw.length > qt.length) {
          const dPref = boundedDamerauLevenshtein(qt, tw.slice(0, qt.length), maxDist);
          if (dPref <= maxDist) {
            bestTokenScore = Math.max(bestTokenScore, 34 - dPref * 10);
            continue;
          }
          const dPrefPlus = boundedDamerauLevenshtein(qt, tw.slice(0, qt.length + 1), maxDist);
          if (dPrefPlus <= maxDist) {
            bestTokenScore = Math.max(bestTokenScore, 32 - dPrefPlus * 10);
          }
        }
      }
    }

    if (bestTokenScore === 0) return 0;
    totalScore += bestTokenScore;
  }

  return totalScore / qTokens.length;
}

export function fuzzyMatchAny(query: string, fields: Array<string | undefined>): number {
  let best = 0;
  const nonEmpty: string[] = [];
  for (const f of fields) {
    if (!f) continue;
    nonEmpty.push(f);
    const score = fuzzyScore(query, f);
    if (score > best) best = score;
  }
  if (nonEmpty.length > 1) {
    const combinedScore = fuzzyScore(query, nonEmpty.join(" "));
    if (combinedScore > best) best = combinedScore;
  }
  return best;
}

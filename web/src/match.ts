/** What the finder matches a piece on, and when it last changed, in ms since the epoch. */
export type Candidate = { id: string; title: string; at: number };

/** A piece the query matches, and the characters it matched in each field, as indexes into the field's code points. */
export type Match<T extends Candidate> = { item: T; title: readonly number[]; id: readonly number[] };

type FieldMatch = { score: number; at: number[] };

const WORD = /[\p{L}\p{N}]/u;

/** After a space or punctuation, at the start, or at a capital that follows a lowercase letter. */
function startsWord(before: string | undefined, here: string): boolean {
  if (before === undefined || !WORD.test(before)) return true;
  return before === before.toLowerCase() && here !== here.toLowerCase();
}

/** A run of matched letters scores most, then a letter that starts a word, so a whole word beats letters strewn across several. */
function score(chars: readonly string[], at: readonly number[]): number {
  let total = at[0] === 0 ? 1 : 0;
  let previous = -2;
  for (const i of at) {
    if (i === previous + 1) total += 3;
    else if (startsWord(chars[i - 1], chars[i] ?? "")) total += 2;
    previous = i;
  }
  return total;
}

/**
 * The best-scoring way the query's letters appear in order in the text. Each start is matched greedily, which keeps a
 * run together; once a start leaves letters unmatched, every later start does too.
 */
function matchField(text: string, query: readonly string[]): FieldMatch | null {
  const chars = Array.from(text);
  const lower = chars.map((c) => c.toLowerCase());
  let best: FieldMatch | null = null;
  for (let start = 0; start < lower.length; start++) {
    if (lower[start] !== query[0]) continue;
    const at = [start];
    for (let i = start + 1; i < lower.length && at.length < query.length; i++) if (lower[i] === query[at.length]) at.push(i);
    if (at.length < query.length) break;
    const s = score(chars, at);
    if (best === null || s > best.score) best = { score: s, at };
  }
  return best;
}

/**
 * Every piece the query matches. No query lists every piece, the most recently changed first. With a query the better
 * match comes first, then the more recent: someone typing is looking for a name, and a recent piece that only happens
 * to contain the letters should not bury it. The query's letters must appear in order, in any case, in the title or the
 * id; spaces in it are ignored.
 */
export function find<T extends Candidate>(items: readonly T[], query: string): Match<T>[] {
  const letters = Array.from(query.replace(/\s+/g, "")).map((c) => c.toLowerCase());
  const scored: (Match<T> & { score: number })[] = [];
  for (const item of items) {
    if (letters.length === 0) {
      scored.push({ item, title: [], id: [], score: 0 });
      continue;
    }
    const title = matchField(item.title, letters);
    const id = matchField(item.id, letters);
    if (title === null && id === null) continue;
    scored.push({ item, title: title?.at ?? [], id: id?.at ?? [], score: Math.max(title?.score ?? 0, id?.score ?? 0) });
  }
  scored.sort((a, b) => b.score - a.score || b.item.at - a.item.at || a.item.id.localeCompare(b.item.id));
  return scored.map(({ item, title, id }) => ({ item, title, id }));
}

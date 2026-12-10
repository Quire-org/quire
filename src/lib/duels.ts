/**
 * Pictures set against each other, two at a time, and what that adds up to.
 *
 * Only the answers are kept (in the viewing log, see lib/stats): "this one was better than the last
 * one", "worse", or "about the same". Where each picture stands is worked out from all of them, by
 * the Bradley–Terry model: every picture has a strength, and the chance that one is preferred to
 * another depends on how far apart theirs are. It doesn't matter in which order the answers came,
 * and it can be worked out again, or another way, from the same answers.
 *
 * Pictures never set against each other, even through others (a photo and a video never are), stand
 * apart: each group's strengths say nothing of the other's.
 */

/** One comparison: when (seconds), its session, the picture shown, the one before it, and how it went: 1 better, -1 worse, 0 about the same. */
export type Pair = [t: number, session: number, shown: number, last: number, result: number];

/** Where a picture stands: its strength (0 is the middle; about 1.5 either way is a long way), how unsure that is (smaller with more answers), and its answers counted. */
export interface Standing {
  score: number;
  sure: number;
  n: number;
  better: number;
  worse: number;
  same: number;
}

/** How unsure a picture never compared is: every strength starts from the middle, this wide. */
export const UNSURE = 1.5;
const SWEEPS = 60;
const SETTLED = 1e-4;

const chance = (a: number, b: number) => 1 / (1 + Math.exp(b - a));

/**
 * Every compared thing's standing, from all the answers. Each strength is the likeliest one given
 * its answers and that strengths rarely lie far from the middle (which keeps one that only ever
 * won from running off). "About the same" counts as half a win each way. The answer is the same
 * wherever it is begun from.
 */
export function standings<K>(pairs: Iterable<readonly [shown: K, last: K, result: number]>, from?: Map<K, Standing>): Map<K, Standing> {
  const all = new Map<K, Standing & { met: Map<K, [won: number, games: number]> }>();
  // Begun from where each stood last time (`from`), a few more answers settle in a sweep or two.
  const of = (k: K) => all.get(k) ?? (all.set(k, { score: from?.get(k)?.score ?? 0, sure: UNSURE, n: 0, better: 0, worse: 0, same: 0, met: new Map() }), all.get(k)!);
  for (const [shown, last, result] of pairs) {
    if (shown === last) continue;
    const a = of(shown);
    const b = of(last);
    a.n++;
    b.n++;
    if (result > 0) (a.better++, b.worse++);
    else if (result < 0) (a.worse++, b.better++);
    else (a.same++, b.same++);
    const won = result > 0 ? 1 : result < 0 ? 0 : 0.5;
    const ab = a.met.get(last) ?? (a.met.set(last, [0, 0]), a.met.get(last)!);
    const ba = b.met.get(shown) ?? (b.met.set(shown, [0, 0]), b.met.get(shown)!);
    ((ab[0] += won), ab[1]++, (ba[0] += 1 - won), ba[1]++);
  }
  const pull = 1 / (UNSURE * UNSURE);
  // One strength at a time, each moved to where its own answers put it given the others, until none moves.
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    let moved = 0;
    for (const s of all.values()) {
      let slope = -s.score * pull;
      let curve = pull;
      for (const [other, [won, games]] of s.met) {
        const p = chance(s.score, all.get(other)!.score);
        slope += won - games * p;
        curve += games * p * (1 - p);
      }
      const step = Math.max(-1, Math.min(1, slope / curve));
      s.score += step;
      s.sure = 1 / Math.sqrt(curve);
      moved = Math.max(moved, Math.abs(step));
    }
    if (moved < SETTLED) break;
  }
  const out = new Map<K, Standing>();
  for (const [k, { score, sure, n, better, worse, same }] of all) out.set(k, { score, sure, n, better, worse, same });
  return out;
}

/** Where a picture not compared yet is taken to stand, to choose what to set it against: by its rating if it has one, else in the middle. Never its standing. */
export const guess = (rating?: number | null): { score: number; sure: number } => ({ score: rating ? ((rating - 5.5) / 4.5) * UNSURE : 0, sure: UNSURE });

/**
 * Which of these tells the most when set against `last`: one whose answer isn't a foregone
 * conclusion (close to it in strength), and of which little is known yet. Among equals, any.
 */
export function mostTelling(last: { score: number; sure: number }, candidates: { score: number; sure: number }[], random: () => number = Math.random): number {
  let best = -1;
  let most = -Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const p = chance(c.score, last.score);
    const tells = p * (1 - p) * (last.sure * last.sure + c.sure * c.sure) * (1 + random() * 1e-3);
    if (tells > most) ((most = tells), (best = i));
  }
  return best;
}

/** In which order what is compared comes: as it is listed, or each the one whose answer tells the most. */
export type CompareOrder = "browse" | "learn";

/**
 * What to show next when comparing, each against the one before it: one of the last one's kind (a
 * still is never set against a video) that hasn't met it, the first listed or the most telling.
 * With none left, a new row begins (`start`: nothing is asked of that one) with more of the same
 * kind if there are two, else the other kind; with no two of a kind left, it is over (null).
 */
export function nextToCompare<T extends { key: string; still: boolean }>(
  pool: T[],
  dealt: { key: string; still: boolean }[],
  order: CompareOrder,
  known: (key: string) => { score: number; sure: number },
  met: (a: string, b: string) => boolean,
  random: () => number = Math.random,
): { pick: T; start: boolean } | null {
  const shown = new Set(dealt.map((d) => d.key));
  const last = dealt[dealt.length - 1];
  // One pass over the pool: of the kind of the last one (`same`, of which `fresh` hasn't met it), or of the other kinds.
  const same: T[] = [];
  const fresh: T[] = [];
  const stills: T[] = [];
  const videos: T[] = [];
  for (const p of pool) {
    if (shown.has(p.key)) continue;
    if (last && p.still === last.still) {
      same.push(p);
      if (!met(last.key, p.key)) {
        // As listed, the first that hasn't met it is the answer: no need to look further.
        if (order !== "learn") return { pick: p, start: false };
        fresh.push(p);
      }
    } else (p.still ? stills : videos).push(p);
  }
  if (last && fresh.length) return { pick: fresh[mostTelling(known(last.key), fresh.map((p) => known(p.key)), random)], start: false };
  const row = same.length >= 2 ? same : [stills, videos].find((g) => g.length >= 2);
  if (!row) return null;
  // Learning the most starts from what is known least.
  return { pick: order === "learn" ? row.reduce((a, b) => (known(b.key).sure > known(a.key).sure ? b : a)) : row[0], start: true };
}

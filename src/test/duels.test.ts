import { describe, expect, it } from "vitest";
import { guess, mostTelling, nextToCompare, standings, UNSURE } from "../lib/duels";
import { swipeOf } from "../mobile/gestures";

type P = [string, string, number];

describe("what comparisons add up to", () => {
  it("puts what was preferred above what it was preferred to, and what beat that above both", () => {
    const s = standings<string>([
      ["a", "b", 1],
      ["b", "c", 1],
      ["a", "c", 1],
    ] as P[]);
    expect(s.get("a")!.score).toBeGreaterThan(s.get("b")!.score);
    expect(s.get("b")!.score).toBeGreaterThan(s.get("c")!.score);
    expect(s.get("a")).toMatchObject({ n: 2, better: 2, worse: 0, same: 0 });
    expect(s.get("c")).toMatchObject({ n: 2, better: 0, worse: 2, same: 0 });
  });

  it("is the same whichever order the answers came in, and whichever of the two was the one shown", () => {
    const said: P[] = [
      ["a", "b", 1],
      ["c", "a", -1],
      ["b", "c", 0],
      ["d", "a", 1],
      ["b", "d", -1],
    ];
    const turned = said.map(([x, y, r]) => [y, x, -r] as P).reverse();
    const one = standings<string>(said);
    const other = standings<string>(turned);
    for (const k of ["a", "b", "c", "d"]) expect(other.get(k)!.score).toBeCloseTo(one.get(k)!.score, 3);
  });

  it("takes about the same as half a win each: two that only tied stand together", () => {
    const s = standings<string>([
      ["a", "b", 0],
      ["a", "b", 0],
    ] as P[]);
    expect(s.get("a")!.score).toBeCloseTo(s.get("b")!.score, 6);
    expect(s.get("a")).toMatchObject({ n: 2, same: 2 });
  });

  it("keeps one that only ever won from running off, and is surer of what was compared more", () => {
    const wins = Array.from({ length: 30 }, (_, i) => ["top", `x${i % 3}`, 1] as P);
    const s = standings<string>([...wins, ["once", "x0", 1]]);
    expect(Number.isFinite(s.get("top")!.score)).toBe(true);
    expect(s.get("top")!.score).toBeLessThan(6);
    expect(s.get("top")!.sure).toBeLessThan(s.get("once")!.sure);
    expect(s.get("once")!.sure).toBeLessThan(UNSURE);
  });

  it("leaves groups never set against each other apart: one's answers move nothing in the other", () => {
    const photos: P[] = [
      ["p1", "p2", 1],
      ["p2", "p3", 1],
    ];
    const alone = standings<string>(photos);
    const both = standings<string>([...photos, ["v1", "v2", 1], ["v2", "v3", -1]]);
    for (const k of ["p1", "p2", "p3"]) expect(both.get(k)!.score).toBeCloseTo(alone.get(k)!.score, 6);
  });
});

describe("what comparisons add up to, begun from where things stood", () => {
  it("is the same as begun from nothing", () => {
    const said: P[] = [
      ["a", "b", 1],
      ["b", "c", 1],
      ["c", "d", -1],
      ["d", "a", 0],
    ];
    const before = standings<string>(said.slice(0, 3));
    const warm = standings<string>(said, before);
    const cold = standings<string>(said);
    for (const k of ["a", "b", "c", "d"]) expect(warm.get(k)!.score).toBeCloseTo(cold.get(k)!.score, 3);
  });
});

describe("the row of comparisons", () => {
  const pool = [
    { key: "p1", still: true },
    { key: "v1", still: false },
    { key: "p2", still: true },
    { key: "p3", still: true },
    { key: "v2", still: false },
  ];
  const known = () => ({ score: 0, sure: UNSURE });
  const never = (_a: string, _b: string) => false;
  const deal = (met: (a: string, b: string) => boolean = never, order: "browse" | "learn" = "browse") => {
    const dealt: { key: string; still: boolean; start: boolean }[] = [];
    for (;;) {
      const n = nextToCompare(pool, dealt, order, known, met, () => 0);
      if (!n) return dealt;
      dealt.push({ ...n.pick, start: n.start });
    }
  };

  it("begins with a card that asks nothing, sets pictures only against pictures, then begins again with the videos", () => {
    expect(deal().map((d) => `${d.key}${d.start ? "*" : ""}`)).toEqual(["p1*", "p2", "p3", "v1*", "v2"]);
  });

  it("never sets two against each other again: the next that hasn't met the last one is taken", () => {
    const met = (a: string, b: string) => [a, b].sort().join() === "p1,p2";
    expect(deal(met).map((d) => `${d.key}${d.start ? "*" : ""}`)).toEqual(["p1*", "p3", "p2", "v1*", "v2"]);
  });

  it("shows each once, and ends when no two of a kind are left", () => {
    expect(nextToCompare([pool[0], pool[1]], [], "browse", known, never)).toBeNull();
    expect(new Set(deal(never, "learn").map((d) => d.key)).size).toBe(5);
  });
});

describe("the next card, found in one pass", () => {
  // What it was before: three passes over the pool, and a list searched for each of its members.
  function before<T extends { key: string; still: boolean }>(pool: T[], dealt: { key: string; still: boolean }[], order: "browse" | "learn", known: (k: string) => { score: number; sure: number }, met: (a: string, b: string) => boolean, random: () => number) {
    const shown = new Set(dealt.map((d) => d.key));
    const left = pool.filter((p) => !shown.has(p.key));
    const last = dealt[dealt.length - 1];
    const same = last ? left.filter((p) => p.still === last.still) : [];
    const fresh = last ? same.filter((p) => !met(last.key, p.key)) : [];
    if (last && fresh.length) return { pick: order === "learn" ? fresh[mostTelling(known(last.key), fresh.map((p) => known(p.key)), random)] : fresh[0], start: false };
    const others = left.filter((p) => !same.includes(p));
    const row = same.length >= 2 ? same : [others.filter((p) => p.still), others.filter((p) => !p.still)].find((g) => g.length >= 2);
    if (!row) return null;
    return { pick: order === "learn" ? row.reduce((a, b) => (known(b.key).sure > known(a.key).sure ? b : a)) : row[0], start: true };
  }

  it("gives what the three passes gave, for every state of a deck, both orders", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let round = 0; round < 60; round++) {
      const pool = Array.from({ length: 2 + Math.floor(rand() * 9) }, (_, i) => ({ key: `k${i}`, still: rand() < 0.6 }));
      const strength = new Map(pool.map((p) => [p.key, { score: rand() * 3 - 1.5, sure: 0.2 + rand() }]));
      const known = (k: string) => strength.get(k)!;
      const metPairs = new Set(pool.flatMap((a) => pool.filter((b) => a.key < b.key && rand() < 0.3).map((b) => `${a.key}|${b.key}`)));
      const met = (a: string, b: string) => metPairs.has([a, b].sort().join("|"));
      for (const order of ["browse", "learn"] as const) {
        const dealt: { key: string; still: boolean }[] = [];
        for (;;) {
          const want = before(pool, dealt, order, known, met, () => 0.5);
          const got = nextToCompare(pool, dealt, order, known, met, () => 0.5);
          expect(got).toEqual(want);
          if (!got) break;
          dealt.push(got.pick);
        }
      }
    }
  });
});

describe("a swipe across", () => {
  it("is a finger gone far enough across, more across than up or down", () => {
    expect([swipeOf(-45, 30, 200), swipeOf(60, 10, 200), swipeOf(30, 0, 400), swipeOf(45, 60, 200)]).toEqual([-1, 1, 0, 0]);
  });

  it("or a short quick flick", () => {
    expect([swipeOf(-20, 4, 30), swipeOf(20, 4, 300), swipeOf(10, 0, 5)]).toEqual([-1, 0, 0]);
  });
});

describe("what to compare next", () => {
  it("is what stands close to the last one rather than far from it, and of two as close, what is known less", () => {
    const last = { score: 0, sure: 0.5 };
    expect(mostTelling(last, [{ score: 3, sure: 0.5 }, { score: 0.1, sure: 0.5 }, { score: -3, sure: 0.5 }], () => 0)).toBe(1);
    expect(mostTelling(last, [{ score: 0.1, sure: 0.3 }, { score: 0.1, sure: 1.4 }], () => 0)).toBe(1);
  });

  it("takes a picture never compared to stand where its rating puts it, or in the middle, as unsure as can be", () => {
    expect(guess(10).score).toBeGreaterThan(guess(5).score);
    expect(guess(1).score).toBeLessThan(0);
    expect(guess(undefined)).toEqual({ score: 0, sure: UNSURE });
  });
});

import { describe, expect, it, vi } from "vitest";
import { visibleRows, visibleSpan } from "../lib/justify";
import { importedLine } from "../components/ImportDialog";
import { bulkEach, bulkSummary } from "../screens/browseItems";
import { useJobs } from "../lib/jobs";
import type { MediaItem } from "../lib/types";

const item = (n: number) => ({ key: `k${n}`, name: `n${n}` }) as MediaItem;

describe("rows in view", () => {
  it("keeps the rows on screen and a few past them, inside the list", () => {
    expect(visibleRows(0, 300, 100, 50, 2)).toEqual({ first: 0, last: 5 });
    expect(visibleRows(1000, 300, 100, 50, 2)).toEqual({ first: 8, last: 15 });
    expect(visibleRows(4900, 300, 100, 50, 2)).toEqual({ first: 47, last: 50 });
  });
  it("makes none when scrolled past the end", () => {
    expect(visibleRows(99999, 300, 100, 10, 2)).toEqual({ first: 10, last: 10 });
  });
});

describe("tiles in view", () => {
  it("finds the same tiles as looking at every one", () => {
    // Masonry placing as Browse does: each tile into the shortest column.
    const heights = [0, 0, 0];
    const pos = Array.from({ length: 500 }, (_, i) => {
      const h = 80 + ((i * 37) % 120);
      let c = 0;
      for (let k = 1; k < 3; k++) if (heights[k] < heights[c] - 0.5) c = k;
      const y = heights[c];
      heights[c] = y + h + 10;
      return { y, h };
    });
    const tops = Float64Array.from(pos, (p) => p.y);
    const tallest = Math.max(...pos.map((p) => p.h));
    for (const [from, to] of [[0, 400], [2000, 2900], [9000, 9800], [-500, 100], [1e9, 2e9]]) {
      const want = pos.flatMap((p, i) => (p.y + p.h >= from && p.y <= to ? [i] : []));
      const { start, end } = visibleSpan(tops, tallest, from, to);
      const got = pos.flatMap((p, i) => (i >= start && i < end && p.y + p.h >= from && p.y <= to ? [i] : []));
      expect(got).toEqual(want);
      // And it looked at few: no more than the ones in view and a screenful of slack.
      expect(end - start).toBeLessThan(want.length + 40);
    }
  });
});

describe("a change to many pictures", () => {
  it("goes through all of them as one job that ends with it", async () => {
    const seen: string[] = [];
    const r = await bulkEach([1, 2, 3].map(item), { title: "t", source: "Browse", step: (it) => (seen.push(it.key), true) });
    expect(r).toEqual({ done: 3, end: "all" });
    expect(useJobs.getState().jobs).toHaveLength(0);
  });

  it("stops at the first that fails and says how many were done", async () => {
    const step = vi.fn(async (it: MediaItem) => it.key !== "k3");
    const r = await bulkEach([1, 2, 3, 4, 5].map(item), { title: "t", source: "Browse", step });
    expect(r).toEqual({ done: 2, end: "error" });
    expect(step).toHaveBeenCalledTimes(3);
    expect(useJobs.getState().jobs).toHaveLength(0);
  });

  it("stops when Activity's Stop is pressed", async () => {
    const r = await bulkEach([1, 2, 3, 4].map(item), {
      title: "t",
      source: "Browse",
      step: async (it) => {
        if (it.key === "k2") (useJobs.getState().jobs[0].stop as () => void)();
        return true;
      },
    });
    expect(r).toEqual({ done: 2, end: "stopped" });
  });

  it("says it in one line", () => {
    expect(bulkSummary((c) => `Moved ${c} to Keep`, { done: 40, end: "all" }, 40)).toEqual({ text: "Moved 40 to Keep", tone: "ok" });
    expect(bulkSummary((c) => `Moved ${c} to Keep`, { done: 12, end: "error" }, 40)).toEqual({ text: "Moved 12 of 40 to Keep: stopped at the first that failed", tone: "warn" });
    expect(bulkSummary((c) => `Moved ${c} to Keep`, { done: 12, end: "stopped" }, 40).text).toBe("Moved 12 of 40 to Keep: stopped");
  });
});

describe("what an import says", () => {
  it("counts the files that couldn't be brought in, with a warning", () => {
    expect(importedLine(240, 60, 0)).toEqual({ text: "Imported 240 files; 60 couldn't be brought in", tone: "warn" });
    expect(importedLine(1, 1, 2).text).toBe("Imported 1 file; 1 couldn't be brought in, 2 duplicates left out");
  });
  it("is plain when all came in", () => {
    expect(importedLine(3, 0, 0)).toEqual({ text: "Imported 3 files", tone: "ok" });
    expect(importedLine(3, 0, 1).text).toBe("Imported 3 files, 1 duplicate left out");
  });
});

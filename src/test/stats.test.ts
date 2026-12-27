import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** A library's statistics as the backend keeps them: the summary, the note that the log is ahead, and each month's batches. */
const be = vi.hoisted(() => ({ text: null as string | null, open: false, logs: {} as Record<string, string[]>, mended: [] as string[], cleared: 0, fail: false }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      statsStart: async () => ({ text: be.text, open: be.open, months: Object.keys(be.logs) }),
      statsAppend: async (_root: string, month: string, batch: string, first: boolean) => {
        if (be.fail) throw new Error("the drive is gone");
        if (first) be.open = true;
        (be.logs[month] ??= []).push(batch);
      },
      statsTail: async (_root: string, month: string, from: number, mend: boolean) => (mend && be.mended.push(month), (be.logs[month] ?? []).slice(from)),
      statsSave: async (_root: string, text: string) => void ((be.text = text), (be.open = false)),
      statsClear: async () => void ((be.text = null), (be.open = false), (be.logs = {}), be.cleared++),
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  setCurrentRoot: () => {},
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore, followMoves, forgetGone } = await import("../store");
const { stat, clearStats, useViewStats, useStatsDoc, statsClosing, runs, unruns, duelStanding, haveMet } = await import("../lib/stats");
const { flushAll, cancelAll } = await import("../lib/pending");

const item = (key: string, kind = "image", more = {}) => ({ key, kind, primary: `/vol/${key}`, name: key, files: [key], ...more }) as never;
const library = (settings = {}) => ({ version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, settings }) as never;
type Batch = { t: number; v: [number, string, ...unknown[]][] };
const batches = (): Batch[] => Object.keys(be.logs).sort().flatMap((m) => be.logs[m].map((b) => JSON.parse(b) as Batch));
/** Every event written, in order, less its time. */
const logged = () => batches().flatMap((b) => b.v.map(([, ...ev]) => ev));
const summary = () => JSON.parse(be.text!) as import("../lib/stats").StatsDoc;
/** A second sitting: the app started again on the same library (what wasn't written is gone). */
const restart = () => (cancelAll(), useStore.setState({ root: "/vol", library: library() } as never));
/** The summary as the screens have it, once read. */
async function shown() {
  let got: ReturnType<typeof useStatsDoc> = null;
  const Host = () => ((got = useStatsDoc()), null);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Host)));
  await act(async () => await new Promise((r) => setTimeout(r, 0)));
  const doc = got as ReturnType<typeof useStatsDoc>;
  root.unmount();
  return structuredClone(doc!.doc);
}

/** A video as the viewer has it: its time set by the test, its events sent as a player sends them. */
function fakeVideo() {
  const v = document.createElement("video");
  let time = 0;
  Object.defineProperty(v, "currentTime", { get: () => time });
  Object.defineProperty(v, "duration", { get: () => 60 });
  Object.defineProperty(v, "paused", { get: () => true });
  return { v, at: (t: number, ...more: string[]) => ((time = t), ["timeupdate", ...more].forEach((e) => v.dispatchEvent(new Event(e)))) };
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  cancelAll();
  Object.assign(be, { text: null, open: false, logs: {}, mended: [], cleared: 0, fail: false });
  document.hasFocus = () => true;
  useStore.setState({ root: "/vol", library: library(), viewed: {} } as never);
});

describe("numbers in runs", () => {
  it("say three or more in a row as their first and last, and come back as they were", () => {
    expect(runs([7, 5, 6, 9, 12, 13])).toEqual([5, -7, 9, 12, 13]);
    expect(unruns([5, -7, 9, 12, 13])).toEqual([5, 6, 7, 9, 12, 13]);
    // Seen twice, it is there twice.
    expect(unruns(runs([3, 3, 4, 5, 6]))).toEqual([3, 3, 4, 5, 6]);
    expect(runs([])).toEqual([]);
  });
});

describe("the viewing statistics", () => {
  it("write a picture's path once and say it by number after; tiles seen together are one event, in runs", async () => {
    for (const k of ["a.jpg", "b.jpg", "c.jpg"]) stat({ e: "seen", k, in: "browse" });
    stat({ e: "view", k: "b.jpg", from: "browse", by: "pick", ms: 4000 });
    stat({ e: "seen", k: "d.jpg", in: "browse" });
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    expect(be.logs).toEqual({});
    await flushAll();
    expect(batches()).toHaveLength(1);
    expect(logged()).toEqual([
      ["n", 1, "a.jpg"],
      ["n", 2, "b.jpg"],
      ["n", 3, "c.jpg"],
      ["s", "browse", [1, -3]],
      ["v", 2, "browse", "pick", 4000],
      ["n", 4, "d.jpg"],
      ["s", "browse", [1, 4]],
    ]);
    // The summary, saved with it: what the screens read, and how far into the log it goes.
    const s = summary();
    expect(Object.keys(s.through)).toHaveLength(1);
    expect(Object.values(s.through)).toEqual([1]);
    expect(s.bytes).toBe(be.logs[Object.keys(be.logs)[0]][0].length);
    expect(s.items["a.jpg"].slice(0, 2)).toEqual([1, 2]);
    expect(s.items["b.jpg"]).toMatchObject({ 0: 2, 1: 1, 3: 1, 5: 4000, 6: { browse: 1 } });
    expect(Object.values(s.days)).toEqual([4000]);
    expect(be.open).toBe(false);
  });

  it("are not kept when turned off, nor without a library", async () => {
    useStore.setState({ library: library({ stats: false }) } as never);
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    useStore.setState({ root: null, library: null } as never);
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    await flushAll();
    expect(be.logs).toEqual({});
    expect(be.text).toBeNull();
  });

  it("follow a picture and a folder through moves, and forget what is gone for good", async () => {
    stat({ e: "view", k: "in/a.jpg", from: "sort", by: "pick", ms: 1000 });
    stat({ e: "view", k: "in/book/1.jpg", from: "albums", by: "pick", ms: 2000 });
    stat({ e: "read", k: "in/book", pages: 9, seen: 1, furthest: 1, at: 1, ms: 2000 });
    // A file moved, a file never looked at moved, then the folder the album is in.
    followMoves([["in/a.jpg", "kept/a.jpg"], ["in/unseen.jpg", "kept/unseen.jpg"], ["same.jpg", "same.jpg"]]);
    followMoves([["in", "old"]]);
    stat({ e: "view", k: "kept/a.jpg", from: "browse", by: "pick", ms: 500 });
    stat({ e: "read", k: "old/book", pages: 9, seen: 3, furthest: 5, at: 4, ms: 100 });
    let s = await shown();
    expect(Object.keys(s.items).sort()).toEqual(["kept/a.jpg", "old/book/1.jpg"]);
    expect(s.items["kept/a.jpg"]).toMatchObject({ 0: 1, 3: 2, 5: 1500, 6: { sort: 1, browse: 1 } });
    expect(s.albums).toEqual({ "old/book": [3, 2, expect.any(Number), 2100, 9, 5, 4] });
    expect(logged().filter((e) => e[0] === "m" || e[0] === "M")).toEqual([]);
    await flushAll();
    expect(logged().filter((e) => e[0] === "m" || e[0] === "M")).toEqual([["m", "in/a.jpg", "kept/a.jpg"], ["M", "in", "old"]]);
    // Trashed, then the trash emptied: gone from the summary, and the log says so.
    forgetGone({ keys: ["kept/a.jpg"], folders: ["old/"] });
    s = await shown();
    expect([s.items, s.albums]).toEqual([{}, {}]);
    await flushAll();
    expect(logged().slice(-2)).toEqual([["x", "kept/a.jpg"], ["X", "old"]]);
  });

  it("a sitting that ended without saving the summary: the next one takes in only the batches it lacks", async () => {
    stat({ e: "view", k: "a.jpg", from: "browse", by: "pick", ms: 1000 });
    await flushAll();
    const month = Object.keys(be.logs)[0];
    // More is written to the log; then the app is killed before the summary is saved.
    vi.useFakeTimers();
    stat({ e: "view", k: "a.jpg", from: "browse", by: "next", ms: 2000 });
    stat({ e: "view", k: "b.jpg", from: "tags", by: "pick", ms: 300 });
    stat({ e: "seen", k: "c.jpg", in: "browse" });
    await vi.advanceTimersByTimeAsync(16_000);
    vi.useRealTimers();
    expect(be.logs[month]).toHaveLength(2);
    expect([be.open, summary().items["a.jpg"][3]]).toEqual([true, 1]);
    restart();
    const s = await shown();
    expect(be.mended).toEqual([month]);
    expect([s.items["a.jpg"][3], s.items["a.jpg"][5], s.items["b.jpg"][0], s.items["c.jpg"][1]]).toEqual([2, 3000, 2, 1]);
    expect(s.through[month]).toBe(2);
    // Saved now, it is caught up: a third sitting reads no log at all.
    await flushAll();
    expect([be.open, summary().items["a.jpg"][3]]).toEqual([false, 2]);
    be.mended.length = 0;
    restart();
    expect((await shown()).items["a.jpg"][3]).toBe(2);
    expect(be.mended).toEqual([]);
  });

  it("a summary lost or unreadable is made again from the logs, the same", async () => {
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    stat({ e: "view", k: "in/v.mp4", from: "browse", by: "pick", ms: 9000, video: { at: 30, of: 60, played: 20, seeks: 1, ends: 0 } });
    followMoves([["in", "kept"]]);
    stat({ e: "view", k: "kept/v.mp4", from: "tags", by: "pick", ms: 1000, video: { at: 10, of: 60, played: 5, seeks: 0, ends: 1 } });
    await flushAll();
    const was = summary();
    expect(was.items["kept/v.mp4"][7]).toEqual([10, 30, 60, 25, 1, 1]);
    for (const text of [null, "{ not the summary"]) {
      be.text = text;
      restart();
      expect(await shown()).toEqual(was);
    }
  });

  it("a later version's summary is never saved over: what happens still goes to the log", async () => {
    stat({ e: "view", k: "a.jpg", from: "browse", by: "pick", ms: 1000 });
    await flushAll();
    const later = JSON.stringify({ version: 3, what: "a later app's" });
    be.text = later;
    restart();
    expect((await shown()).items["a.jpg"][3]).toBe(1);
    stat({ e: "view", k: "a.jpg", from: "browse", by: "next", ms: 500 });
    await flushAll();
    expect(be.text).toBe(later);
    expect(be.open).toBe(true);
    expect(logged().filter((e) => e[0] === "v")).toHaveLength(2);
  });

  it("keep what couldn't be written and write it later; cleared, everything goes", async () => {
    be.fail = true;
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    await flushAll();
    expect([be.logs, be.text]).toEqual([{}, null]);
    be.fail = false;
    stat({ e: "seen", k: "b.jpg", in: "browse" });
    await flushAll();
    expect(logged()).toEqual([["n", 1, "a.jpg"], ["n", 2, "b.jpg"], ["s", "browse", [1, 2]]]);
    await clearStats();
    expect([be.cleared, be.logs, be.text]).toEqual([1, {}, null]);
    expect((await shown()).items).toEqual({});
  });
});

describe("pictures compared two at a time", () => {
  const duel = (s: number, a: string, b: string, r: 1 | 0 | -1) => stat({ e: "duel", s, filter: { kind: "photos" }, order: "browse", a, b, r });
  const pairs = async () => ((await shown()).duels?.pairs ?? []).map(([, session, a, b, r]) => [session, a, b, r]);

  it("are written with their sitting and its filter at the first answer, and add up to where each stands", async () => {
    duel(1000, "b.jpg", "a.jpg", 1);
    duel(1000, "c.jpg", "b.jpg", -1);
    duel(1000, "d.jpg", "c.jpg", 0);
    await shown();
    expect(duelStanding("b.jpg")!.score).toBeGreaterThan(duelStanding("a.jpg")!.score);
    expect(duelStanding("b.jpg")).toMatchObject({ n: 2, better: 2 });
    expect([haveMet("a.jpg", "b.jpg"), haveMet("b.jpg", "a.jpg"), haveMet("a.jpg", "c.jpg")]).toEqual([true, true, false]);
    await flushAll();
    expect(logged()).toEqual([["n", 1, "b.jpg"], ["n", 2, "a.jpg"], ["C", 1, { kind: "photos" }, "browse"], ["c", 1, 1, 2, 1], ["n", 3, "c.jpg"], ["c", 1, 3, 1, -1], ["n", 4, "d.jpg"], ["c", 1, 4, 3, 0]]);
    expect(summary().duels).toMatchObject({ next: 2, sessions: { 1: [expect.any(Number), { kind: "photos" }, "browse"] } });
    // Another sitting, after the app started again: read back, and its own number.
    restart();
    duel(2000, "a.jpg", "d.jpg", 1);
    expect(await pairs()).toEqual([[1, 1, 2, 1], [1, 3, 1, -1], [1, 4, 3, 0], [2, 2, 4, 1]]);
  });

  it("the last answer of a sitting can be taken back, and only that sitting's", async () => {
    duel(1000, "b.jpg", "a.jpg", 1);
    duel(1000, "c.jpg", "b.jpg", 1);
    stat({ e: "duel-undo", s: 1000 });
    stat({ e: "duel-undo", s: 7777 });
    expect(await pairs()).toEqual([[1, 1, 2, 1]]);
    // Made again from the log alone, it is the same.
    await flushAll();
    be.text = null;
    restart();
    expect(await pairs()).toEqual([[1, 1, 2, 1]]);
  });

  it("are kept with the viewing statistics off, and follow a picture that moves even then", async () => {
    useStore.setState({ library: library({ stats: false }) } as never);
    stat({ e: "seen", k: "a.jpg", in: "browse" });
    duel(1000, "b.jpg", "a.jpg", 1);
    followMoves([["b.jpg", "kept/b.jpg"]]);
    await shown();
    expect(duelStanding("kept/b.jpg")).toMatchObject({ n: 1, better: 1 });
    expect(duelStanding("b.jpg")).toBeUndefined();
    await flushAll();
    expect(logged().map((e) => e[0])).toEqual(["n", "n", "C", "c", "m"]);
  });

  it("one moved onto another is one picture from then on, and one gone for good no longer stands anywhere", async () => {
    duel(1000, "b.jpg", "a.jpg", 1);
    duel(1000, "c.jpg", "b.jpg", 1);
    followMoves([["c.jpg", "a.jpg"]]);
    await shown();
    expect(duelStanding("a.jpg")).toMatchObject({ n: 2, better: 1, worse: 1 });
    forgetGone({ keys: ["b.jpg"], folders: [] });
    await shown();
    expect(duelStanding("b.jpg")).toBeUndefined();
    expect(duelStanding("a.jpg")).toMatchObject({ n: 2 });
  });

  it("stay when the viewing statistics are cleared: written again as a log of their own", async () => {
    stat({ e: "view", k: "a.jpg", from: "browse", by: "pick", ms: 1000 });
    duel(1000, "b.jpg", "a.jpg", 1);
    duel(1000, "c.jpg", "b.jpg", -1);
    await flushAll();
    await clearStats();
    const s = await shown();
    expect(s.items["a.jpg"]).toMatchObject({ 3: 0, 5: 0 });
    expect(s.days).toEqual({});
    expect(logged().map((e) => e[0])).toEqual(["n", "n", "n", "C", "c", "c"]);
    expect(await pairs()).toHaveLength(2);
    // From what was written back alone, and with the next answer in the same sitting.
    duel(1000, "d.jpg", "c.jpg", 1);
    await flushAll();
    be.text = null;
    restart();
    expect((await pairs()).map(([session]) => session)).toEqual([1, 1, 1]);
    expect(duelStanding("b.jpg")).toMatchObject({ n: 2, better: 2 });
  });
});

describe("what is on show in the viewer", () => {
  const Host = ({ video }: { video?: HTMLVideoElement }) => {
    const ref = useRef(video ?? null);
    useViewStats(useStore((s) => s.queue[s.index]), ref);
    return null;
  };
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const views = () => logged().filter((e) => e[0] === "v").map(([, id, from, by, ms, video]) => ({ id, from, by, ms, video }));

  it("is noted when it goes, if it was looked at: how it was come to, for how long, and a video how far", async () => {
    vi.useFakeTimers();
    const queue = [item("a.jpg"), item("clip.mp4", "video"), item("c.jpg")];
    useStore.setState({ queue, index: 0, source: { kind: "browse" }, viewerBack: "tags" } as never);
    const video = fakeVideo();
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Host, { video: video.v })));
    // Flicked past: not looked at.
    await pass(300);
    await act(async () => useStore.setState({ index: 2 }));
    await pass(1000);
    await act(async () => useStore.setState({ index: 1 }));
    await pass(1000);
    // Played five seconds, skipped to 40, played on, then round from the end once.
    for (const t of [0, 1, 2, 3, 4, 5]) video.at(t);
    video.at(40, "seeked");
    for (const t of [41, 42, 59.5]) video.at(t);
    video.at(0.2, "seeked");
    video.at(1);
    await act(async () => root.unmount());
    vi.useRealTimers();
    await flushAll();
    expect(logged().filter((e) => e[0] === "n")).toEqual([["n", 1, "c.jpg"], ["n", 2, "clip.mp4"]]);
    expect(views()).toEqual([
      { id: 1, from: "tags", by: "jump", ms: 1000, video: undefined },
      { id: 2, from: "tags", by: "prev", ms: 1000, video: [1, 60, 6.8, 1, 1] },
    ]);
  });

  it("in Sort, what comes up after one is filed away came next; the slideshow's are its own", async () => {
    vi.useFakeTimers();
    const queue = [item("a.jpg"), item("b.jpg"), item("c.jpg"), item("d.jpg")];
    useStore.setState({ queue, index: 0, source: { kind: "unsorted" }, viewerBack: "browse", slideshow: { ...useStore.getState().slideshow, playing: false } } as never);
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Host)));
    await pass(1000);
    // a is filed: the list is a new one, b where a was.
    await act(async () => useStore.setState({ queue: queue.slice(1), index: 0 }));
    await pass(1000);
    await act(async () => useStore.setState({ slideshow: { ...useStore.getState().slideshow, playing: true }, index: 1 }));
    await pass(1000);
    await act(async () => root.unmount());
    vi.useRealTimers();
    await flushAll();
    expect(views().map((v) => [v.from, v.by])).toEqual([["sort", "pick"], ["sort", "next"], ["sort", "auto"]]);
  });

  it("counts only while someone is looking: not behind another window, nor long after the last key or touch", async () => {
    vi.useFakeTimers();
    useStore.setState({ queue: [item("a.jpg"), item("b.jpg")], index: 0, source: { kind: "browse" }, viewerBack: "browse", slideshow: { ...useStore.getState().slideshow, playing: false } } as never);
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Host)));
    await pass(10_000);
    // Another app in front for an hour.
    await act(async () => void window.dispatchEvent(new Event("blur")));
    await pass(3_600_000);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await pass(5_000);
    // Then left open and walked away from: two minutes after the last sign of anyone, it stops.
    await act(async () => void window.dispatchEvent(new Event("keydown")));
    await pass(3_600_000);
    await act(async () => useStore.setState({ index: 1 }));
    await act(async () => root.unmount());
    vi.useRealTimers();
    await flushAll();
    const [a] = views();
    expect(a.ms).toBeGreaterThanOrEqual(10_000 + 5_000 + 120_000);
    expect(a.ms).toBeLessThan(10_000 + 5_000 + 120_000 + 6_000);
  });

  it("an album read in is noted when it is left, and what is on show when the window closes", async () => {
    vi.useFakeTimers();
    const page = (n: number, album: string) => item(`${album}/${n}.jpg`, "image", { albumKey: album });
    useStore.setState({ queue: [1, 2, 3, 4, 5].map((n) => page(n, "albums/a")), index: 0, source: { kind: "albums" }, viewerBack: "albums" } as never);
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Host)));
    // Pages 1, 2 and 4 read, then back to 2: and the window closes there, the viewer still open.
    for (const index of [0, 1, 3, 1]) {
      await act(async () => useStore.setState({ index }));
      await pass(1000);
    }
    statsClosing();
    vi.useRealTimers();
    await flushAll();
    expect(views()).toHaveLength(4);
    expect(logged().filter((e) => e[0] === "N" || e[0] === "r")).toEqual([["N", 4, "albums/a"], ["r", 4, 5, 3, 4, 2, 4000]]);
    expect(summary().albums["albums/a"].slice(1)).toEqual([1, expect.any(Number), 4000, 5, 4, 2]);
    // Closing said it: the viewer going after that says nothing twice.
    await act(async () => root.unmount());
    await flushAll();
    expect(views()).toHaveLength(4);
  });
});

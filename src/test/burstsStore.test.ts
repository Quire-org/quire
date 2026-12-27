import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      trashItem: async (_r: string, _l: unknown, it: MediaItem) => {
        const primary = `/vol/_deleted/${it.primary.split("/").pop()}`;
        return { moved: [[it.primary, primary]], item: { ...it, key: primary.slice(5), primary, files: [primary] } };
      },
      restoreFiles: async () => {},
      imageHash: vi.fn(async () => ({ phash: "0000000000000000", dhash: "0000000000000000", colour: "f".padEnd(72, "0"), width: 1, height: 1 })),
      saveLibrary: async () => {},
      versionsLoad: async () => ({ links: {} }),
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore, followMoves } = await import("../store");
const { useDupes, lookAt } = await import("../dupesStore");
const { api } = await import("../lib/api");
const { useJobs } = await import("../lib/jobs");
const { burstOfNow, openBurst, useBurstPick } = await import("../burstsStore");

const pic = (key: string): MediaItem => {
  const name = key.split("/").pop()!;
  return { key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: name.replace(/\.[^.]+$/, ""), dir: key.slice(0, key.lastIndexOf("/")), size: 10, modified: 0, hasRaw: false, hasVideo: false };
};
const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ids: {}, ...patch }) as never;
const t0 = Date.UTC(2026, 11, 12, 19, 53, 31);
/** Taken `ms` after the first, by one camera, as the look-alike cache keeps it. */
const shot = (ms: number) => ({ size: 10, modified: 0, capture: { at: t0 + ms, subsec: true, camera: "SONY ILCE-7M3" } });

afterAll(() => vi.dynamicImportSettled());

describe("bursts in Sort", () => {
  const keys = ["in/a.jpg", "in/b.jpg", "in/c.jpg", "in/d.jpg", "in/z.jpg"];
  beforeEach(() => {
    const items = keys.map(pic);
    useStore.setState({ root: "/vol", library: library(), unsorted: items, allItems: items, queue: items, index: 0, source: { kind: "unsorted" }, undoStack: [], busy: false, burstGap: 2, toasts: [] } as never);
    useDupes.setState({ cacheRoot: "/vol", cache: { "in/a.jpg": shot(0), "in/b.jpg": shot(300), "in/c.jpg": shot(600), "in/d.jpg": shot(900), "in/z.jpg": shot(60_000) } });
    useBurstPick.setState({ burst: null });
  });

  it("are found among what waits, and none with bursts off", () => {
    expect(burstOfNow("in/b.jpg")).toEqual(["in/a.jpg", "in/b.jpg", "in/c.jpg", "in/d.jpg"]);
    expect(burstOfNow("in/z.jpg")).toBeNull();
    useStore.setState({ burstGap: 0 });
    expect(burstOfNow("in/b.jpg")).toBeNull();
  });

  it("open in the picker with their pictures", () => {
    openBurst(burstOfNow("in/a.jpg")!, "sort");
    expect(useBurstPick.getState().burst?.map((i) => i.key)).toEqual(["in/a.jpg", "in/b.jpg", "in/c.jpg", "in/d.jpg"]);
  });

  it("keep what is chosen, put the rest in the trash as one Undo step, and aren't offered again", async () => {
    const burst = burstOfNow("in/a.jpg")!;
    await useStore.getState().chooseFromBurst(burst, ["in/b.jpg", "in/d.jpg"]);
    let s = useStore.getState();
    expect(s.queue.map((q) => q.key)).toEqual(["in/b.jpg", "in/d.jpg", "in/z.jpg"]);
    expect(s.library!.burstsDone).toEqual(["in/b.jpg", "in/d.jpg"]);
    // The two kept are a moment apart still, but chosen already.
    expect(burstOfNow("in/b.jpg")).toBeNull();
    await s.undo();
    s = useStore.getState();
    expect(s.queue.map((q) => q.key).sort()).toEqual(keys);
    expect(s.undoStack).toHaveLength(0);
    // Undone, the choice is too: the whole burst is offered again.
    expect(s.library!.burstsDone).toEqual([]);
    expect(burstOfNow("in/b.jpg")).toEqual(burst);
  });

  it("put back from the trash by Restore, not ⌘Z, are offered whole again", async () => {
    const burst = burstOfNow("in/a.jpg")!;
    await useStore.getState().chooseFromBurst(burst, ["in/b.jpg"]);
    // Restore in the trash: a move from it, as the trash screen makes one, of one shot.
    followMoves([["_deleted/c.jpg", "in/c.jpg"]]);
    await vi.waitFor(() => expect(useStore.getState().library!.burstsDone).toEqual([]));
  });

  it("put back from the trash far from any burst chosen from, leave those chosen alone", async () => {
    await useStore.getState().chooseFromBurst(burstOfNow("in/a.jpg")!, ["in/b.jpg"]);
    useStore.setState({ library: { ...useStore.getState().library!, burstsDone: ["in/b.jpg"] } });
    followMoves([["_deleted/z.jpg", "in/z.jpg"]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(useStore.getState().library!.burstsDone).toEqual(["in/b.jpg"]);
  });

  it("do nothing when none is kept", async () => {
    await useStore.getState().chooseFromBurst(burstOfNow("in/a.jpg")!, []);
    expect(useStore.getState().queue).toHaveLength(5);
    expect(useStore.getState().library!.burstsDone).toBeUndefined();
  });

  it("kept whole become a series, and said to be none are left alone", () => {
    const burst = burstOfNow("in/a.jpg")!;
    useStore.getState().keepBurstAsSeries(burst);
    expect(useStore.getState().library!.series).toEqual([burst]);
    expect(burstOfNow("in/a.jpg")).toBeNull();
    useStore.setState({ library: library() });
    useStore.getState().notABurst(burst);
    expect(burstOfNow("in/a.jpg")).toBeNull();
  });

  it("chosen from, follow their pictures when they move", () => {
    useStore.setState({ library: library({ burstsDone: ["in/b.jpg"] }) });
    followMoves([["in", "Moved"]]);
    expect(useStore.getState().library!.burstsDone).toEqual(["Moved/b.jpg"]);
  });
});

describe("colours for bursts", () => {
  it("are read for the shots of a burst looked at before colours were kept, and for no other picture", async () => {
    const items = ["in/a.jpg", "in/b.jpg", "in/z.jpg"].map(pic);
    const looked = (ms: number) => ({ ...shot(ms), image: { phash: "0000000000000000", quads: Array(4).fill("0000000000000000"), dhash: "0000000000000000", width: 1, height: 1 } });
    useStore.setState({ root: "/vol", library: library(), burstGap: 2 } as never);
    useDupes.setState({ cacheRoot: "/vol", running: false, cache: { "in/a.jpg": looked(0), "in/b.jpg": looked(300), "in/z.jpg": looked(60_000) } } as never);
    const titles: string[] = [];
    const unsub = useJobs.subscribe((st) => st.jobs.forEach((j) => titles.push(j.title)));
    expect(await lookAt(items, { title: "Looking for series", source: "Sort" })).toBe(true);
    unsub();
    const cache = useDupes.getState().cache;
    expect(cache["in/a.jpg"].image?.colour).toBe("f".padEnd(72, "0"));
    expect(cache["in/b.jpg"].image?.colour).toBe("f".padEnd(72, "0"));
    expect(cache["in/z.jpg"].image?.colour).toBeUndefined();
    expect(titles).toContain("Reading the colours of bursts");
    expect(api.imageHash).toHaveBeenCalledTimes(2);
    // Known now: nothing to do the next time.
    expect(await lookAt(items, { title: "Looking for series", source: "Sort" })).toBe(true);
    expect(api.imageHash).toHaveBeenCalledTimes(2);
  });
});

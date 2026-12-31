import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";

// The backend, as far as sorting, undoing and looking at the library go.
const be = vi.hoisted(() => ({
  restoreFails: false,
  editing: null as (() => void) | null,
  restored: [] as [string, string][][],
  scans: [] as ((items: MediaItem[]) => void)[],
  snapshot: null as unknown,
  fingerprints: 0,
}));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      moveItem: async (_r: string, it: MediaItem, dest: string) => {
        const name = it.primary.split("/").pop()!;
        const primary = `/vol/${dest}/${name}`;
        return { moved: [[it.primary, primary]], item: { ...it, key: `${dest}/${name}`, primary, files: [primary], dir: dest } };
      },
      trashItem: async (_r: string, _l: unknown, it: MediaItem) => {
        const primary = `/vol/_deleted/${it.primary.split("/").pop()}`;
        return { moved: [[it.primary, primary]], item: { ...it, key: primary.slice(5), primary, files: [primary], dir: "_deleted" } };
      },
      restoreFiles: async (moves: [string, string][]) => {
        be.restored.push(moves);
        if (be.restoreFails) throw new Error("a file is in the way");
      },
      scanAll: () => new Promise<MediaItem[]>((r) => be.scans.push(r)),
      snapshotLoad: async () => be.snapshot,
      snapshotSave: async (_r: string, snap: unknown) => void (be.snapshot = snap),
      tagsIndexLoad: async () => ({ auto: {}, indexed: {} }),
      editApply: async (_r: string, _l: unknown, it: MediaItem) => {
        be.editing?.();
        const png = (p: string) => p.replace(/\.jpg$/, ".png");
        return { item: { ...it, key: png(it.key), primary: png(it.primary), files: [png(it.primary)] } };
      },
      fileFingerprint: async () => {
        be.fingerprints++;
        return "fp";
      },
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  storedPath: (root: string, p: string) => p.slice(root.length + 1),
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore, followMoves, forgetGone } = await import("../store");
const { useDupes } = await import("../dupesStore");
const { useArtists } = await import("../artistsStore");
const { useScrapbook } = await import("../scrapbook/store");
const { mover, rekeyRecord } = await import("../lib/moves");
const { nextSnapshot } = await import("../lib/reconcile");
const { trashMany, rateMany } = await import("../screens/browseItems");

afterAll(() => vi.dynamicImportSettled());

const pic = (key: string, size = 10): MediaItem => {
  const name = key.split("/").pop()!;
  const primary = key.startsWith("/") ? key : `/vol/${key}`;
  return { key, primary, files: [primary], kind: "image", name: name.replace(/\.[^.]+$/, ""), dir: key.slice(0, key.lastIndexOf("/")), size, modified: 0, hasRaw: false, hasVideo: false };
};
const library = (patch = {}) => ({ version: 1, targets: [{ id: "t1", name: "Family", path: "Family", hotkey: "1" }], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ...patch }) as never;
const toasts = () => useStore.getState().toasts.map((t) => t.text);
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  be.restoreFails = false;
  be.editing = null;
  be.restored = [];
  be.scans = [];
  be.snapshot = null;
  be.fingerprints = 0;
  const items = [pic("in/a.jpg"), pic("in/b.jpg")];
  useStore.setState({ root: "/vol", library: library(), unsorted: items, allItems: items, queue: items, index: 0, source: { kind: "unsorted" }, undoStack: [], busy: false, toasts: [], viewed: {}, allLoaded: true, allStale: false });
});

describe("an edit that keeps the picture's name", () => {
  it("keeps its rating, and what identifies it is the edited file", () => {
    const a = pic("in/a.jpg");
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 }, ids: { "in/a.jpg": { s: 10, m: 0, n: "a.jpg", f: "before" } } }) });
    useStore.getState().absorbEdit(a, { ...a, size: 99, modified: 5 }, true);
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ "in/a.jpg": 8 });
    expect(lib.ids!["in/a.jpg"]).toEqual({ s: 99, m: 5, n: "a.jpg", f: undefined });
  });

  it("under another name, the rating goes with it", () => {
    const a = pic("in/a.jpg");
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 }, ids: { "in/a.jpg": { s: 10, m: 0, n: "a.jpg" } } }) });
    useStore.getState().absorbEdit(a, pic("in/a.png"), true);
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ "in/a.png": 8 });
    expect(Object.keys(lib.ids!)).toEqual(["in/a.png"]);
  });
});

describe("an edit", () => {
  const edit = (it: MediaItem) => useStore.getState().applyEdit([it], {} as never, true, () => {});

  it("that changes the name is followed by the steps before it: the rating and the moves undo", async () => {
    useStore.getState().setRating(pic("in/a.jpg"), 7);
    await useStore.getState().moveItem(pic("in/a.jpg"), "t1");
    await edit(pic("Family/a.jpg"));
    expect(useStore.getState().library!.ratings).toEqual({ "Family/a.png": 7 });
    await useStore.getState().undo();
    expect(be.restored).toEqual([[["/vol/in/a.png", "/vol/Family/a.png"]]]);
    expect(useStore.getState().allItems.map((i) => i.key).sort()).toEqual(["in/a.png", "in/b.jpg"]);
    expect(useStore.getState().library!.ratings).toEqual({ "in/a.png": 7 });
    await useStore.getState().undo();
    expect(useStore.getState().library!.ratings).toEqual({});
    expect(useStore.getState().undoStack).toEqual([]);
  });

  it("that ends after its library closed changes nothing in the one open now", async () => {
    be.editing = () => useStore.setState({ root: "/other", library: library({ ratings: { "in/a.jpg": 9 } }) });
    expect(await edit(pic("in/a.jpg"))).toEqual([]);
    expect(useStore.getState().library!.ratings).toEqual({ "in/a.jpg": 9 });
    expect(useStore.getState().allItems.map((i) => i.key)).toEqual(["in/a.jpg", "in/b.jpg"]);
  });

  it("from a list goes back to that list", () => {
    useStore.setState({ screen: "browse", viewerBack: "albums" } as never);
    useStore.getState().openEdit([pic("in/a.jpg")]);
    expect(useStore.getState()).toMatchObject({ screen: "viewer", viewerBack: "browse" });
    useStore.getState().leaveEdit();
  });
});

describe("keys pressed while sorting", () => {
  it("a rating given again (a key held down) adds no undo step and no second fingerprint", async () => {
    const a = pic("in/a.jpg");
    useStore.getState().setRating(a, 7);
    await settle();
    useStore.getState().setRating(a, 7);
    useStore.getState().setRating(a, 7);
    await settle();
    expect(useStore.getState().undoStack).toHaveLength(1);
    expect(be.fingerprints).toBe(1);
    useStore.getState().setRating(a, 8);
    expect(useStore.getState().undoStack).toHaveLength(2);
  });

  it("a move asked for while the last is still going is said, once, not dropped without a word", async () => {
    useStore.setState({ busy: true });
    expect(await useStore.getState().moveItem(pic("in/a.jpg"), "t1")).toBe(false);
    expect(await useStore.getState().trashItem(pic("in/b.jpg"))).toBe(false);
    expect(toasts()).toEqual(["Still moving the last one…"]);
    // The move done, the next one pressed too early is said again.
    useStore.setState({ busy: false });
    useStore.setState({ busy: true, toasts: [] });
    await useStore.getState().moveItem(pic("in/a.jpg"), "t1");
    expect(toasts()).toEqual(["Still moving the last one…"]);
  });
});

describe("undo", () => {
  it("brings an album's page back to its album, not to Sort", async () => {
    await useStore.getState().trashItem({ ...pic("Albums/x/1.jpg"), albumKey: "Albums/x" });
    await useStore.getState().undo();
    expect(useStore.getState().allItems.map((i) => i.key)).toContain("Albums/x/1.jpg");
    expect(useStore.getState().unsorted.map((i) => i.key)).toEqual(["in/a.jpg", "in/b.jpg"]);
  });

  it("a step that can't be undone is said and taken off, and the one before it can still be undone", async () => {
    await useStore.getState().moveItem(pic("in/a.jpg"), "t1");
    await useStore.getState().moveItem(pic("in/b.jpg"), "t1");
    be.restoreFails = true;
    await useStore.getState().undo();
    expect(useStore.getState().undoStack.map((e) => e.type === "move" && e.toKey)).toEqual(["Family/a.jpg"]);
    expect(toasts().some((t) => t.startsWith(`Couldn't undo "Moved to Family" (b)`) && t.includes("a file is in the way"))).toBe(true);
    be.restoreFails = false;
    await useStore.getState().undo();
    expect(useStore.getState().undoStack).toEqual([]);
    expect(useStore.getState().unsorted.map((i) => i.key)).toContain("in/a.jpg");
  });

  it("forgets steps that would bring back what is gone for good, or files moved since in Files", async () => {
    await useStore.getState().trashItem(pic("in/a.jpg"));
    await useStore.getState().moveItem(pic("in/b.jpg"), "t1");
    expect(useStore.getState().undoStack).toHaveLength(2);
    // The trash emptied: the trashed one can't come back.
    forgetGone({ keys: [], folders: ["_deleted"] });
    expect(useStore.getState().undoStack.map((e) => e.type === "move" && e.toKey)).toEqual(["Family/b.jpg"]);
    // The folder it was sorted into renamed in Files: Undo would look for it where it no longer is.
    useStore.getState().relocatePaths([["/vol/Family", "/vol/Kin"]]);
    expect(useStore.getState().undoStack).toEqual([]);
  });
});

describe("a scan that finishes after a move", () => {
  it("doesn't bring the moved file back: it is looked at again", async () => {
    const scan = useStore.getState().loadAll(true);
    await useStore.getState().moveItem(pic("in/a.jpg"), "t1");
    // The first look began before the move: it still saw the file where it was.
    be.scans[0]([pic("in/a.jpg"), pic("in/b.jpg")]);
    await vi.waitFor(() => expect(be.scans).toHaveLength(2));
    be.scans[1]([pic("Family/a.jpg"), pic("in/b.jpg")]);
    const items = await scan;
    expect(items.map((i) => i.key)).toEqual(["Family/a.jpg", "in/b.jpg"]);
    expect(useStore.getState().allItems.map((i) => i.key)).toEqual(["Family/a.jpg", "in/b.jpg"]);
  });
});

describe("what follows a folder moved", () => {
  it("the trash, where trashed things came from, Browse's folders and the duplicate check's", async () => {
    const refreshCandidates = vi.fn(async () => {});
    useDupes.setState({ cacheRoot: "/vol", cache: {}, ignored: [], folders: new Set(["Trips"]), foldersKnown: new Set(["Trips", "Other"]), loadCache: async () => {}, refreshCandidates } as never);
    useStore.setState({ library: library({ trashFrom: { "_deleted/a.jpg": "Trips/a.jpg" } }), browseFilters: { ...useStore.getState().browseFilters, folders: ["Trips", "Other"] } });
    // One file moving out of a folder moves no folder, and isn't the trashed one's old place.
    followMoves([["Trips/a.jpg", "Other/a.jpg"]], true);
    expect(useStore.getState().library!.trashFrom).toEqual({ "_deleted/a.jpg": "Trips/a.jpg" });
    followMoves([["Trips", "Travel"]]);
    expect(useStore.getState().library!.trashFrom).toEqual({ "_deleted/a.jpg": "Travel/a.jpg" });
    expect(useStore.getState().browseFilters.folders).toEqual(["Travel", "Other"]);
    await vi.waitFor(() => expect([...useDupes.getState().folders!]).toEqual(["Travel"]));
    expect([...useDupes.getState().foldersKnown!].sort()).toEqual(["Other", "Travel"]);
    followMoves([["_deleted", "_trash"]]);
    expect(useStore.getState().library!.trashDir).toBe("_trash");
    expect(useStore.getState().library!.trashFrom).toEqual({ "_trash/a.jpg": "Travel/a.jpg" });
  });

  it("a part that can't follow says so once, not once a file", async () => {
    const load = useArtists.getState().load;
    useArtists.setState({ load: async () => Promise.reject(new Error("the drive went away")) } as never);
    followMoves([["in/a.jpg", "Family/a.jpg"]], true);
    followMoves([["in/b.jpg", "Family/b.jpg"]], true);
    await settle();
    expect(toasts().filter((t) => t.startsWith("Artists didn't follow the move"))).toEqual(["Artists didn't follow the move: Error: the drive went away"]);
    useArtists.setState({ load } as never);
  });
});

describe("one file moved", () => {
  it("is looked up by its key, not by a pass over everything kept", () => {
    const move = mover([["in/a.jpg", "Family/a.jpg"]], true);
    expect(move.keys).toEqual(["in/a.jpg"]);
    expect(move("in/a.jpg/x")).toBeNull();
    const asked: string[] = [];
    const counted = Object.assign((k: string) => (asked.push(k), move(k)), { keys: move.keys });
    expect(rekeyRecord({ "in/a.jpg": 1, "in/b.jpg": 2, "in/c.jpg": 3 }, counted)).toEqual({ "in/b.jpg": 2, "in/c.jpg": 3, "Family/a.jpg": 1 });
    expect(asked).toEqual(["in/a.jpg"]);
    expect(rekeyRecord({ "in/b.jpg": 2 }, counted)).toBeNull();
  });

  it("a PDF takes its pages along all the same", () => {
    const move = mover([["Manga/book.pdf", "Read/book.pdf"]], true);
    expect(move.keys).toBeUndefined();
    expect(move("Manga/book.pdf#3")).toBe("Read/book.pdf#3");
  });
});

describe("forgetting what is gone for good", () => {
  it("tells the scrapbook, whose boards may point at it", async () => {
    const forget = vi.fn();
    useScrapbook.setState({ forget } as never);
    forgetGone({ keys: ["in/a.jpg"], folders: [] });
    await vi.waitFor(() => expect(forget).toHaveBeenCalled());
    const gone = forget.mock.calls[0][0] as (key: string) => boolean;
    expect([gone("in/a.jpg"), gone("in/b.jpg")]).toEqual([true, false]);
  });
});

describe("a series member a look at the library didn't see", () => {
  const MONTH = 30 * 24 * 60 * 60 * 1000;

  it("keeps its place for a month, as a rating does, then leaves the series", async () => {
    const a = pic("in/a.jpg");
    const b = pic("in/b.jpg");
    useStore.setState({ library: library({ series: [["in/a.jpg", "in/b.jpg"]] }) });
    be.snapshot = nextSnapshot(null, [a, b], () => true, Date.now() - 1000);
    await useStore.getState().reconcileKeys([b]);
    expect(useStore.getState().library!.series).toEqual([["in/a.jpg", "in/b.jpg"]]);
    expect((be.snapshot as { gone: Record<string, unknown> }).gone).toHaveProperty(["in/a.jpg"]);
    // Still missing a month on.
    (be.snapshot as { gone: Record<string, [number, number, number]> }).gone["in/a.jpg"][2] = Date.now() - MONTH - 1000;
    await useStore.getState().reconcileKeys([b]);
    await settle();
    expect(useStore.getState().library!.series).toEqual([]);
  });

  it("one missing that no look ever saw starts its month now", async () => {
    useStore.setState({ library: library({ series: [["in/a.jpg", "in/b.jpg"]] }) });
    await useStore.getState().reconcileKeys([pic("in/b.jpg")]);
    expect(useStore.getState().library!.series).toEqual([["in/a.jpg", "in/b.jpg"]]);
    expect((be.snapshot as { gone: Record<string, [number, number, number]> }).gone["in/a.jpg"][2]).toBeGreaterThan(Date.now() - 60_000);
  });

  it("in a target outside the library that wasn't reached (its drive unplugged) is not missing at all", async () => {
    const away = pic("/mnt/ext/Pics/c.jpg");
    const b = pic("in/b.jpg");
    useStore.setState({ library: library({ targets: [{ id: "x", name: "Pics", path: "/mnt/ext/Pics", hotkey: "2" }], series: [[away.key, "in/b.jpg"]], ratings: { [away.key]: 9 } }) });
    be.snapshot = nextSnapshot(null, [{ ...away, targetId: "x" }, b], () => true, Date.now() - MONTH - 1000);
    // Looked at twice without its drive: by the second, it was last seen over a month ago.
    await useStore.getState().reconcileKeys([b]);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    const lib = useStore.getState().library!;
    expect(lib.series).toEqual([[away.key, "in/b.jpg"]]);
    expect(lib.ratings).toEqual({ [away.key]: 9 });
  });
});

describe("many at once from Browse", () => {
  it("rated: one change to the library, one Undo step that undoes all, fingerprints read after", async () => {
    const [a, b, c] = [pic("in/a.jpg"), pic("in/b.jpg"), pic("in/c.jpg")];
    useStore.setState({ library: library({ ratings: { "in/c.jpg": 2 } }) });
    let changes = 0;
    const off = useStore.subscribe((st, prev) => void (st.library !== prev.library && changes++));
    rateMany([a, b, c], 6);
    off();
    expect(changes).toBe(1);
    expect(useStore.getState().library!.ratings).toEqual({ "in/a.jpg": 6, "in/b.jpg": 6, "in/c.jpg": 6 });
    expect(useStore.getState().undoStack).toHaveLength(1);
    expect(toasts()).toEqual(["Rated 3 items 6"]);
    await settle();
    expect(be.fingerprints).toBe(3);
    expect(Object.values(useStore.getState().library!.ids!).every((id) => id.f === "fp")).toBe(true);
    await useStore.getState().undo();
    expect(useStore.getState().library!.ratings).toEqual({ "in/c.jpg": 2 });
    expect(Object.keys(useStore.getState().library!.ids!)).toEqual([]);
  });

  it("trashed: one line and one Undo that brings them all back", async () => {
    await trashMany([pic("in/a.jpg"), pic("in/b.jpg")]);
    expect(toasts()).toEqual(["Moved 2 to the trash"]);
    expect(useStore.getState().undoStack).toHaveLength(2);
    await useStore.getState().undo();
    expect(useStore.getState().undoStack).toHaveLength(0);
    expect(toasts()[toasts().length - 1]).toBe("Undid: Deleted (2 pictures)");
  });
});

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Album, MediaItem } from "../lib/types";

// An album folder's pages, as the backend lists them; one album can be told to fail.
const be = vi.hoisted(() => ({ pages: {} as Record<string, string[]>, failing: new Set<string>(), read: [] as string[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      scanDir: async (_root: string, dir: string) => {
        be.read.push(dir);
        if (be.failing.has(dir)) throw new Error("unreadable");
        return (be.pages[dir] ?? []).map((name) => page(`${dir}/${name}`));
      },
      saveLibrary: async () => undefined,
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
  storedPath: (_r: string, p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

function page(key: string): MediaItem {
  const name = key.split("/").pop()!;
  return { key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: name.replace(/\.[^.]+$/, ""), dir: key.slice(0, key.lastIndexOf("/")), size: 1, modified: 0, hasRaw: false, hasVideo: false };
}

const { useStore, albumRun, inOrderOf, placeIn } = await import("../store");

afterAll(() => vi.dynamicImportSettled());

const album = (key: string): Album => ({ key, name: key.split("/").pop()!, path: key, albumRoot: "Albums", count: 0, images: 0, videos: 0, bytes: 0, modified: 0, cover: null, pdf: false }) as never;
const pagesOf = (key: string, n: number) => Array.from({ length: n }, (_, i) => ({ ...page(`${key}/${i + 1}.jpg`), albumKey: key }));
const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: ["Albums"], albumRatings: {}, ids: {}, ...patch }) as never;
const keys = () => useStore.getState().queue.map((q) => q.key);
const playing = (on: boolean) => useStore.setState({ slideshow: { ...useStore.getState().slideshow, playing: on, hidByShow: false } });

beforeEach(() => {
  be.pages = {};
  be.failing = new Set();
  be.read = [];
  playing(false);
  useStore.setState({ root: "/vol", library: library(), screen: "browse", queue: [], index: 0, undoStack: [], albumEnd: null, shuffle: false, infoItem: null, toasts: [] });
});

describe("an album in the viewer", () => {
  it("knows the run of its pages around a page, and anything else is the whole queue", () => {
    const q = [...pagesOf("Albums/A", 3), ...pagesOf("Albums/B", 2), page("loose.jpg")];
    expect(albumRun(q, 1)).toEqual([0, 2]);
    expect(albumRun(q, 4)).toEqual([3, 4]);
    expect(albumRun(q, 5)).toEqual([0, 5]);
  });

  it("stops at its last page, says End, and goes on to the next album only when → is pressed again", () => {
    useStore.setState({ screen: "viewer", source: { kind: "albums" }, queue: [...pagesOf("Albums/A", 2), ...pagesOf("Albums/B", 2)], index: 1 });
    const s = useStore.getState;
    s().next();
    expect(s().index).toBe(1);
    expect(s().albumEnd).toBe("Albums/A/2.jpg");
    s().next();
    expect(s().index).toBe(2);
    expect(s().albumEnd).toBeNull();
    s().setIndex(3);
    s().next();
    s().next();
    // The last album's end stays where it is: no going round to page 1.
    expect(s().index).toBe(3);
    expect(s().albumEnd).toBe("Albums/B/2.jpg");
  });

  it("doesn't go round from its first page to its last, and a slideshow pauses at the end", () => {
    useStore.setState({ screen: "viewer", source: { kind: "albums" }, queue: pagesOf("Albums/A", 3), index: 0 });
    useStore.getState().prev();
    expect(useStore.getState().index).toBe(0);
    useStore.setState({ index: 2 });
    playing(true);
    useStore.getState().next();
    expect(useStore.getState().slideshow.playing).toBe(false);
    expect(useStore.getState().index).toBe(2);
  });

  it("still goes round in Browse", () => {
    useStore.setState({ screen: "viewer", source: { kind: "browse" }, queue: [page("a.jpg"), page("b.jpg")], index: 1 });
    useStore.getState().next();
    expect(useStore.getState().index).toBe(0);
  });

  it("lets go of the loupe when another picture comes, however it came", () => {
    const zoom = { level: 2, preferredLevel: 2, focal: { x: 0.5, y: 0.5 }, pan: { px: 10, py: 10 } };
    useStore.setState({ screen: "viewer", source: { kind: "browse" }, queue: [page("a.jpg"), page("b.jpg")], index: 0, zoom });
    // The picture on show moved away (a move takes it out of the queue).
    useStore.setState({ queue: [page("b.jpg")] });
    expect(useStore.getState().zoom.level).toBe(0);
    useStore.setState({ zoom });
    useStore.setState({ screen: "browse" });
    expect(useStore.getState().zoom.level).toBe(0);
  });

  it("is rated with an Undo of its own, so ⌘Z takes the rating back and not the move before it", async () => {
    useStore.setState({ library: library({ albumRatings: { "Albums/A": 4 } }) });
    const s = useStore.getState;
    s().setAlbumRatingByKey("Albums/A", 8);
    expect(s().library!.albumRatings["Albums/A"]).toBe(8);
    expect(s().undoStack).toHaveLength(1);
    await s().undo();
    expect(s().library!.albumRatings["Albums/A"]).toBe(4);
    expect(s().undoStack).toHaveLength(0);
  });

  it("switches language for its own pages only, at the same page, the rest of a slideshow kept", async () => {
    be.pages["Albums/A-en"] = ["1.jpg", "2.jpg", "3.jpg"];
    useStore.setState({
      library: library({ albumTranslations: { "Albums/A": "Albums/A-en" } }),
      albums: [album("Albums/A"), album("Albums/A-en"), album("Albums/B")],
      screen: "viewer",
      source: { kind: "albums" },
      queue: [...pagesOf("Albums/B", 2), ...pagesOf("Albums/A", 3), ...pagesOf("Albums/C", 1)],
      index: 3,
    });
    await useStore.getState().switchTranslation();
    expect(keys()).toEqual(["Albums/B/1.jpg", "Albums/B/2.jpg", "Albums/A-en/1.jpg", "Albums/A-en/2.jpg", "Albums/A-en/3.jpg", "Albums/C/1.jpg"]);
    expect(useStore.getState().index).toBe(3);
  });
});

describe("shuffle and surprise", () => {
  it("S twice gives back the order the queue was opened in", () => {
    const q = ["c.jpg", "a.jpg", "b.jpg", "d.jpg"].map(page);
    useStore.setState({ screen: "viewer", source: { kind: "browse" }, queue: q, index: 0 });
    useStore.getState().toggleShuffle();
    useStore.getState().toggleShuffle();
    expect(keys()).toEqual(["c.jpg", "a.jpg", "b.jpg", "d.jpg"]);
  });

  it("puts back what is left in the old order, what came since after it", () => {
    const before = ["c.jpg", "a.jpg", "b.jpg"].map(page);
    expect(inOrderOf(before, ["e.jpg", "b.jpg", "c.jpg"].map(page)).map((q) => q.key)).toEqual(["c.jpg", "b.jpg", "e.jpg"]);
  });

  it("Surprise me goes back where it came from", async () => {
    useStore.setState({ screen: "albums", allItems: [page("a.jpg")], allLoaded: true, allStale: false });
    await useStore.getState().surprise();
    expect(useStore.getState().viewerBack).toBe("albums");
  });
});

describe("Sort's place", () => {
  it("is the picture left if it is still waiting, else the one now in its place", () => {
    const q = ["a.jpg", "c.jpg", "d.jpg"].map(page);
    expect(placeIn(q, { key: "c.jpg", index: 2 })).toBe(1);
    expect(placeIn(q, { key: "b.jpg", index: 1 })).toBe(1);
    expect(placeIn(q, { key: "z.jpg", index: 9 })).toBe(2);
    expect(placeIn([], { key: "z.jpg", index: 9 })).toBe(0);
  });

  it("is kept through a visit elsewhere", () => {
    const unsorted = ["a.jpg", "b.jpg", "c.jpg"].map(page);
    useStore.setState({ unsorted, seriesTogether: false });
    useStore.getState().openSortQueue();
    useStore.getState().setIndex(2);
    useStore.getState().openBrowse();
    useStore.getState().openSortQueue();
    expect(useStore.getState().index).toBe(2);
    // Sorted meanwhile (gone from the queue): the next one.
    useStore.getState().openBrowse();
    useStore.setState({ unsorted: ["a.jpg", "b.jpg", "d.jpg"].map(page) });
    useStore.getState().openSortQueue();
    expect(keys()[useStore.getState().index]).toBe("d.jpg");
  });
});

describe("a slideshow from Albums", () => {
  it("plays at once from the first album and reads the next only as it comes to it", async () => {
    be.pages = { "Albums/A": ["1.jpg", "2.jpg"], "Albums/B": ["1.jpg"], "Albums/C": ["1.jpg"] };
    const s = useStore.getState;
    await s().openAlbums_Slideshow([album("Albums/A"), album("Albums/B"), album("Albums/C")]);
    await vi.waitFor(() => expect(keys()).toEqual(["Albums/A/1.jpg", "Albums/A/2.jpg", "Albums/B/1.jpg"]));
    expect(s().screen).toBe("viewer");
    expect(s().slideshow.playing).toBe(true);
    // C waits until B is reached.
    expect(be.read).toEqual(["Albums/A", "Albums/B"]);
    s().setIndex(2);
    await vi.waitFor(() => expect(keys()).toHaveLength(4));
    expect(be.read).toEqual(["Albums/A", "Albums/B", "Albums/C"]);
  });

  it("passes over an album that can't be read, and stops reading ahead once the viewer is left", async () => {
    be.pages = { "Albums/A": ["1.jpg"], "Albums/C": ["1.jpg"], "Albums/D": ["1.jpg"] };
    be.failing.add("Albums/B");
    const s = useStore.getState;
    await s().openAlbums_Slideshow([album("Albums/A"), album("Albums/B"), album("Albums/C"), album("Albums/D")]);
    await vi.waitFor(() => expect(keys()).toEqual(["Albums/A/1.jpg", "Albums/C/1.jpg"]));
    s().closeViewer();
    s().setIndex(1);
    await Promise.resolve();
    expect(be.read).not.toContain("Albums/D");
  });
});

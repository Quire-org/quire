import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FaceView, MediaItem } from "../lib/types";

// The backend, as far as the duplicate check's trashing goes.
const be = vi.hoisted(() => ({
  identical: true as boolean | "missing",
  compared: [] as [string, string][],
  people: null as unknown,
  faces: [] as FaceView[],
}));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      filesIdentical: async (a: string, b: string) => {
        be.compared.push([a, b]);
        if (be.identical === "missing") throw new Error("unknown command files_identical");
        return be.identical;
      },
      peopleLoad: async () => be.people,
      facesLoad: async () => ({ faces: be.faces, scanned: {}, noCharacters: [] }),
      tagsIndexLoad: async () => ({ auto: {}, indexed: {} }),
      loadCache: async () => null,
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  storedPath: (root: string, p: string) => p.slice(root.length + 1),
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  rawPreviewUrl: async () => "",
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore, followMoves } = await import("../store");
const { useTags } = await import("../tagsStore");
const { useArtists } = await import("../artistsStore");
const { usePeople } = await import("../peopleStore");
const { useDupes, carryOnto, sameBytes } = await import("../dupesStore");
const { alikeDirectly, hexToH64, planExact, SENSITIVITY } = await import("../lib/dupes");

afterAll(() => vi.dynamicImportSettled());

const pic = (key: string): MediaItem => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: key, dir: "", size: 10, modified: 1, hasRaw: false, hasVideo: false });
const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ...patch }) as never;

beforeEach(() => {
  be.identical = true;
  be.compared = [];
  be.people = null;
  be.faces = [];
  useStore.setState({ root: "/vol", library: library(), allItems: [], toasts: [], undoStack: [] });
  useTags.setState({ data: null, loaded: false });
  usePeople.setState({ doc: null, docRoot: null, faces: [], byId: new Map() } as never);
  useArtists.setState({ doc: null, docRoot: null } as never);
});

describe("a copy trashed for the one kept", () => {
  it("leaves its rating, source, artist, people, series place and tags on the kept one", async () => {
    const [keep, copy] = [pic("keep.jpg"), pic("copy.jpg")];
    useStore.setState({
      library: library({ ratings: { "keep.jpg": 3, "copy.jpg": 9 }, sources: { "copy.jpg": [{ platform: "example", id: "1" }] }, series: [["copy.jpg", "other.jpg"]] }),
    });
    useTags.setState({ data: { version: 1, types: ["motives", "where"], places: ["where"], tags: { "copy.jpg": ["motives/sea", "where/private"], "keep.jpg": ["motives/cat"] }, autoMap: {} } as never, loaded: true });
    useArtists.setState({ doc: { version: 1, artists: { a1: { id: "a1", name: "Ann" } }, items: { "copy.jpg": ["a1"] }, dismissed: [] }, docRoot: "/vol" } as never);
    be.people = { version: 1, people: { p1: { id: "p1", name: "Bo", kind: "person", from: null, portrait: null, added: 0 } }, faces: { 7: { p: "p1" } }, no: [], not: {}, exclude: [] };
    be.faces = [{ id: 7, key: "copy.jpg", kind: "photo", bbox: [0, 0, 1, 1], score: 1, size: 100 }];
    const carried = await carryOnto(keep, [copy]);
    expect(carried.sort()).toEqual(["artist", "people", "place in a series", "rating", "source", "tags"]);
    const lib = useStore.getState().library!;
    expect(lib.ratings["keep.jpg"]).toBe(9);
    expect(lib.sources!["keep.jpg"]).toEqual([{ platform: "example", id: "1" }]);
    expect(lib.ids!["keep.jpg"]).toMatchObject({ s: 10, m: 1 });
    expect(lib.series).toEqual([["keep.jpg", "other.jpg"]]);
    expect(useArtists.getState().doc!.items["keep.jpg"]).toEqual(["a1"]);
    expect(usePeople.getState().doc!.present).toEqual({ "keep.jpg": ["p1"] });
    // A bucket's tag says where the copy is, not what it is: not carried.
    expect(useTags.getState().data!.tags["keep.jpg"].sort()).toEqual(["motives/cat", "motives/sea"]);
  });

  it("carries nothing over what the kept one has already", async () => {
    useStore.setState({ library: library({ ratings: { "keep.jpg": 9, "copy.jpg": 2 }, sources: { "keep.jpg": [{ platform: "x", id: "k" }], "copy.jpg": [{ platform: "x", id: "c" }] } }) });
    expect(await carryOnto(pic("keep.jpg"), [pic("copy.jpg")])).toEqual([]);
    expect(useStore.getState().library!.ratings["keep.jpg"]).toBe(9);
  });
});

describe("an exact copy", () => {
  it("is trashed only once it is the same byte for byte; a backend that can't tell confirms none", async () => {
    const keep = pic("a.jpg");
    expect(await sameBytes(keep, [pic("b.jpg")])).toEqual([pic("b.jpg")]);
    expect(be.compared).toEqual([["/vol/a.jpg", "/vol/b.jpg"]]);
    be.identical = false;
    expect(await sameBytes(keep, [pic("b.jpg")])).toEqual([]);
    be.identical = "missing";
    expect(await sameBytes(keep, [pic("b.jpg")])).toEqual([]);
  });

  it("chosen to keep automatically: after resolution, a rated one", () => {
    const img = { phash: hexToH64("0"), dhash: hexToH64("0"), width: 10, height: 10 };
    const members = ["a.jpg", "b.jpg"].map((k) => ({ item: pic(k), notes: [], image: img }));
    const plan = planExact([{ id: "g", kind: "exact", members }], (m) => ({ tags: [], fp: "same", rating: m.item.key === "b.jpg" ? 4 : undefined }));
    expect(plan[0].keep.item.key).toBe("b.jpg");
  });
});

describe("a group of look-alikes joined through one of them", () => {
  it("tells which aren't like the one kept", () => {
    const sig = (hex: string) => ({ image: { phash: hexToH64(hex), dhash: hexToH64("0"), width: 10, height: 10 } });
    // A like B and B like C (8 bits apart each), A and C 16 apart.
    const [a, b, c] = [sig("0000000000000000"), sig("00000000000000ff"), sig("000000000000ffff")];
    const opts = SENSITIVITY.normal;
    expect([alikeDirectly(a, b, opts), alikeDirectly(b, c, opts), alikeDirectly(a, c, opts)]).toEqual([true, true, false]);
  });
});

describe("a file trashed from the Duplicates screen", () => {
  it("is matched again once it is back (Undo, Restore), not only after a full scan", async () => {
    const [a, b] = [pic("a.jpg"), pic("b.jpg")];
    const sig = { size: 10, modified: 1, fp: "same" };
    useDupes.setState({ cacheRoot: "/vol", cache: { "a.jpg": sig, "b.jpg": sig } as never, candidates: [a, b], running: false, includeVideos: true, matched: null, groups: [] });
    await useDupes.getState().matchCached();
    expect(useDupes.getState().groups).toHaveLength(1);
    useDupes.getState().removeItem("b.jpg");
    useDupes.setState({ matched: null });
    await useDupes.getState().matchCached();
    expect(useDupes.getState().groups).toHaveLength(0);
    // Undone: it comes back from the trash to its key.
    followMoves([["_deleted/b.jpg", "b.jpg"]], true);
    await vi.waitFor(async () => {
      useDupes.setState({ matched: null, cache: { "a.jpg": sig, "b.jpg": sig } as never, candidates: [a, b] });
      await useDupes.getState().matchCached();
      expect(useDupes.getState().groups).toHaveLength(1);
    });
  });
});

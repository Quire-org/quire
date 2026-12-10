import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Album, FaceView, MediaItem } from "../lib/types";

// The backend, as far as looking at the library and finding files moved outside the app go.
const be = vi.hoisted(() => ({
  snapshot: null as unknown,
  items: [] as MediaItem[],
  unread: [] as string[] | (() => never),
  faces: [] as FaceView[],
  people: null as unknown,
  facesRenamed: [] as [string, string][],
  fingerprints: [] as string[],
  // The walk's own list of PDFs: null is a backend without that command.
  pdfs: null as null | { key: string; size: number; modified: number; primary: string }[],
}));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      scanAll: async () => be.items,
      scanPdfs: async () => {
        if (!be.pdfs) throw new Error("unknown command");
        return be.pdfs;
      },
      scanUnread: async () => {
        if (typeof be.unread === "function") be.unread();
        return be.unread;
      },
      snapshotLoad: async () => be.snapshot,
      snapshotSave: async (_r: string, snap: unknown) => void (be.snapshot = snap),
      tagsIndexLoad: async () => ({ auto: {}, indexed: {} }),
      peopleLoad: async () => be.people,
      facesLoad: async () => ({ faces: be.faces, scanned: {}, noCharacters: [] }),
      facesRename: async (_r: string, pairs: [string, string][]) => void be.facesRenamed.push(...pairs),
      versionsLoad: async () => ({ links: {} }),
      fileFingerprint: async (p: string) => {
        be.fingerprints.push(p);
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

const { useStore, forgetGone } = await import("../store");
const { useTags } = await import("../tagsStore");
const { useArtists } = await import("../artistsStore");
const { usePeople } = await import("../peopleStore");
const { useJobs } = await import("../lib/jobs");
const { nextSnapshot, seenIn } = await import("../lib/reconcile");

afterAll(() => vi.dynamicImportSettled());

const DAY = 24 * 60 * 60 * 1000;
const pic = (key: string, size = 10, modified = 1): MediaItem => {
  const name = key.split("/").pop()!;
  return { key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: name.replace(/\.[^.]+$/, ""), dir: key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "", size, modified, hasRaw: false, hasVideo: false };
};
const pdfAlbum = (key: string, bytes: number, modified: number) => ({ key, path: `/vol/${key}`, name: "book", albumRoot: "Manga", count: 5, bytes, images: 5, videos: 0, modified, cover: null, pdf: true }) as Album;
const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: ["Albums", "Manga"], albumRatings: {}, ...patch }) as never;
const snap = () => be.snapshot as { scan?: number; files: Record<string, Record<string, number[]>>; gone: Record<string, number[]> };
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  be.snapshot = null;
  be.items = [];
  be.unread = [];
  be.faces = [];
  be.people = null;
  be.facesRenamed = [];
  be.fingerprints = [];
  be.pdfs = null;
  useStore.setState({ root: "/vol", library: library(), allItems: [], allLoaded: false, allStale: false, albums: [], albumsLoaded: false, undoStack: [], toasts: [], viewed: {} });
  useTags.setState({ data: null, loaded: false });
  usePeople.setState({ doc: null, docRoot: null, faces: [], byId: new Map() } as never);
});
afterEach(() => vi.restoreAllMocks());

describe("a file deleted outside the app", () => {
  it("in a library quiet for 40 days: its month counts from the look that missed it, not from the snapshot's last change", async () => {
    const a = pic("in/a.jpg");
    const b = pic("in/b.jpg");
    const start = Date.now();
    be.snapshot = nextSnapshot(null, [a, b], () => true, start - 40 * DAY);
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 } }) });
    // Deleted, and looked at the next day.
    vi.spyOn(Date, "now").mockReturnValue(start + DAY);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({ "in/a.jpg": 8 });
    expect(snap().gone["in/a.jpg"][2]).toBe(start + DAY);
    // A month and a day on: let go.
    vi.spyOn(Date, "now").mockReturnValue(start + 32 * DAY);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({});
  });
});

describe("a look that couldn't see part of the library", () => {
  it("leaves what is kept for files in a folder it couldn't read exactly as it was: not gone, not matched, not forgotten", async () => {
    const locked = pic("Locked/a.jpg");
    const b = pic("in/b.jpg");
    const start = Date.now();
    be.snapshot = nextSnapshot(null, [locked, b], () => true, start - 1000);
    useStore.setState({ library: library({ ratings: { "Locked/a.jpg": 8 }, ids: { "Locked/a.jpg": { s: 10, m: 1, n: "a.jpg" } } }) });
    // A copy of it elsewhere, new: it would be taken for it if the folder counted as looked at.
    const copy = pic("Elsewhere/a.jpg");
    be.items = [b, copy];
    be.unread = ["Locked"];
    await useStore.getState().loadAll(true);
    await vi.waitFor(() => expect(snap().scan).toBe(2));
    expect(useStore.getState().library!.ratings).toEqual({ "Locked/a.jpg": 8 });
    expect(snap().gone).toEqual({});
    expect(seenIn(be.snapshot as never, "Locked/a.jpg")).toEqual([10, 1, start - 1000, 1]);
    // Still unreadable a month on: nothing let go.
    vi.spyOn(Date, "now").mockReturnValue(start + 40 * DAY);
    await useStore.getState().reconcileKeys([b, copy], ["Locked"]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({ "Locked/a.jpg": 8 });
  });

  it("a backend that can't say what it couldn't read: as before", async () => {
    const a = pic("in/a.jpg");
    be.snapshot = nextSnapshot(null, [a], () => true, Date.now() - 1000);
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 } }) });
    be.items = [pic("Moved/a.jpg")];
    be.unread = () => {
      throw new Error("unknown command scan_unread");
    };
    await useStore.getState().loadAll(true);
    await vi.waitFor(() => expect(useStore.getState().library!.ratings).toEqual({ "Moved/a.jpg": 8 }));
  });
});

describe("a name given to another picture", () => {
  it("the picture that had it is found where it went, with its rating; the new one at the name starts afresh", async () => {
    const start = Date.now();
    be.snapshot = nextSnapshot(null, [pic("in/a.jpg", 10, 1), pic("in/b.jpg")], () => true, start - 1000);
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 } }) });
    // a.jpg moved to Kept/, another picture saved as in/a.jpg.
    await useStore.getState().reconcileKeys([pic("in/a.jpg", 20, 5), pic("in/b.jpg"), pic("Kept/a.jpg", 10, 1)]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({ "Kept/a.jpg": 8 });
    // First seen at this look: no longer the old picture there.
    const seen = seenIn(be.snapshot as never, "in/a.jpg")!;
    expect([seen[0], seen[1], seen[3]]).toEqual([20, 5, 2]);
    expect(seen[2]).toBeGreaterThanOrEqual(start);
  });

  it("an edit in place (nothing like it turned up elsewhere) stays the same picture", async () => {
    be.snapshot = nextSnapshot(null, [pic("in/a.jpg", 10, 1), pic("in/b.jpg")], () => true, Date.now() - 1000);
    useStore.setState({ library: library({ ratings: { "in/a.jpg": 8 } }) });
    await useStore.getState().reconcileKeys([pic("in/a.jpg", 20, 5), pic("in/b.jpg"), pic("Other/z.jpg", 30, 9)]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({ "in/a.jpg": 8 });
    expect(seenIn(be.snapshot as never, "in/a.jpg")![3]).toBe(1);
  });
});

describe("what is looked for", () => {
  it("a file with only a named face, one with only a series place, and an album with no rated page", async () => {
    const was = [pic("in/f.jpg", 11, 1), pic("in/s.jpg", 12, 1), pic("in/b.jpg", 13, 1), pic("Albums/Trip/1.jpg", 14, 1), pic("Albums/Trip/2.jpg", 15, 1)];
    be.snapshot = nextSnapshot(null, was, () => true, Date.now() - 1000);
    be.faces = [{ id: 1, key: "in/f.jpg", kind: "photo", bbox: [0, 0, 1, 1], score: 1, size: 100 }];
    be.people = { version: 1, people: { p1: { id: "p1", name: "Ann", kind: "person", from: null, portrait: null, added: 0 } }, faces: { 1: { p: "p1" } }, no: [], not: {}, exclude: [] };
    useStore.setState({ library: library({ series: [["in/s.jpg", "in/b.jpg"]], albumRatings: { "Albums/Trip": 7 } }) });
    await useStore.getState().reconcileKeys([pic("Moved/f.jpg", 11, 1), pic("Moved/s.jpg", 12, 1), pic("in/b.jpg", 13, 1), pic("Albums/Iceland/1.jpg", 14, 1), pic("Albums/Iceland/2.jpg", 15, 1)]);
    await settle();
    const lib = useStore.getState().library!;
    expect(be.facesRenamed).toContainEqual(["in/f.jpg", "Moved/f.jpg"]);
    expect(lib.series).toEqual([["Moved/s.jpg", "in/b.jpg"]]);
    expect(lib.albumRatings).toEqual({ "Albums/Iceland": 7 });
  });

  it("matching that has work to do shows in Activity, and reads a file's content once", async () => {
    // Two missing files alike in size, time and name, each with its own fingerprint; two candidates.
    const was = [pic("a/x.jpg"), pic("b/x.jpg"), pic("keep.jpg", 1, 1)];
    be.snapshot = nextSnapshot(null, was, () => true, Date.now() - 1000);
    useStore.setState({ library: library({ ratings: { "a/x.jpg": 5, "b/x.jpg": 6 } }) });
    const titles: string[] = [];
    const off = useJobs.subscribe((s) => titles.push(...s.jobs.map((j) => j.title)));
    await useStore.getState().reconcileKeys([pic("keep.jpg", 1, 1), pic("c/x.jpg"), pic("d/x.jpg")]);
    off();
    expect(titles.some((t) => t.startsWith("Looking for 2 files moved outside the app"))).toBe(true);
    expect(useJobs.getState().jobs).toEqual([]);
    expect(new Set(be.fingerprints).size).toBe(be.fingerprints.length);
  });
});

describe("a PDF album's pages", () => {
  const page = "Manga/book.pdf#3";

  it("are there while their PDF is, and follow it when it is moved outside the app", async () => {
    const b = pic("in/b.jpg");
    useStore.setState({ library: library({ ratings: { [page]: 7 }, series: [[page, "in/b.jpg"]] }), albums: [pdfAlbum("Manga/book.pdf", 500, 9)], albumsLoaded: true });
    be.snapshot = nextSnapshot(null, [b], () => true, Date.now() - 1000);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    // Not missing: nothing looked for, nothing aging.
    expect(snap().gone).toEqual({});
    expect(seenIn(be.snapshot as never, "Manga/book.pdf")?.slice(0, 2)).toEqual([500, 9]);
    // Renamed in Finder: found by its size and time, its pages' rating and series place with it.
    useStore.setState({ albums: [pdfAlbum("Manga/Read/book 1.pdf", 500, 9)] });
    await useStore.getState().reconcileKeys([b]);
    await settle();
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ "Manga/Read/book 1.pdf#3": 7 });
    expect(lib.series).toEqual([["Manga/Read/book 1.pdf#3", "in/b.jpg"]]);
  });

  it("a PDF outside the album folders is found when moved, its pages' rating with it, and not twice when an album holds it too", async () => {
    const b = pic("in/b.jpg");
    const pdf = (key: string) => ({ key, size: 500, modified: 9, primary: `/vol/${key}` });
    // No albums known at all: the walk's list is what knows the PDF.
    useStore.setState({ library: library({ ratings: { "Loose/doc.pdf#2": 4 } }) });
    be.pdfs = [pdf("Loose/doc.pdf")];
    be.snapshot = nextSnapshot(null, [b], () => true, Date.now() - 1000);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    expect(snap().gone).toEqual({});
    expect(seenIn(be.snapshot as never, "Loose/doc.pdf")?.slice(0, 2)).toEqual([500, 9]);
    // Moved in Finder, and the albums list it as well: one entry, found by size and time.
    be.pdfs = [pdf("Other/doc 2.pdf")];
    useStore.setState({ albums: [pdfAlbum("Other/doc 2.pdf", 500, 9)], albumsLoaded: true });
    await useStore.getState().reconcileKeys([b]);
    await settle();
    expect(useStore.getState().library!.ratings).toEqual({ "Other/doc 2.pdf#2": 4 });
  });

  it("while the albums aren't known are left as they are, however long", async () => {
    const b = pic("in/b.jpg");
    useStore.setState({ library: library({ ratings: { [page]: 7 }, series: [[page, "in/b.jpg"]] }) });
    be.snapshot = nextSnapshot(null, [b], () => true, Date.now() - 1000);
    await useStore.getState().reconcileKeys([b]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 40 * DAY);
    await useStore.getState().reconcileKeys([b]);
    await settle();
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ [page]: 7 });
    expect(lib.series).toEqual([[page, "in/b.jpg"]]);
    expect(snap().gone).toEqual({});
  });

  it("go with their PDF when it is gone for good", () => {
    useStore.setState({ library: library({ ratings: { [page]: 7, "in/b.jpg": 2 } }) });
    forgetGone({ keys: ["Manga/book.pdf"], folders: [] });
    expect(useStore.getState().library!.ratings).toEqual({ "in/b.jpg": 2 });
  });
});

describe("an album translation whose original goes for good", () => {
  it("is unlinked first: it keeps the album's rating, tags and artist", async () => {
    useTags.setState({ data: { version: 1, types: ["motives"], tags: { "album:Albums/Trip": ["motives/sea"] }, autoMap: {} } as never, loaded: true });
    const splitArtist = vi.fn(async () => {});
    useArtists.setState({ splitVersion: splitArtist } as never);
    useStore.setState({ library: library({ albumRatings: { "Albums/Trip": 8 }, albumTranslations: { "Albums/Trip": "Albums/Trip EN" } }) });
    forgetGone({ keys: [], folders: ["Albums/Trip"] });
    const lib = useStore.getState().library!;
    expect(lib.albumRatings).toEqual({ "Albums/Trip EN": 8 });
    expect(lib.albumTranslations).toEqual({});
    await vi.waitFor(() => expect(useTags.getState().data!.tags).toEqual({ "album:Albums/Trip EN": ["motives/sea"] }));
    expect(splitArtist).toHaveBeenCalledWith("Albums/Trip", "Albums/Trip EN");
  });
});

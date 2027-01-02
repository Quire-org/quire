import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";

// The backend as far as Files, the trash and undo go. The paths it gives are Windows' in one test
// (with `\`), so the app runs as on Windows here.
const be = vi.hoisted(() => ({
  restored: [] as [string, string][][],
  dirs: [] as [string, string][],
  renamed: [] as [string, string][],
  restoreGate: null as Promise<void> | null,
  trash: [[], []] as MediaItem[][],
  emptyFails: false,
  versionsLoads: 0,
}));
vi.mock("../lib/platform", async (orig) => ({ ...(await orig<typeof import("../lib/platform")>()), IS_WINDOWS: true }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      restoreFiles: async (moves: [string, string][]) => {
        be.restored.push(moves);
        await be.restoreGate;
      },
      moveDir: async (_r: string, dir: string, dest: string) => {
        be.dirs.push([dir, dest]);
        return `${dest}/${dir.split("/").pop()}`;
      },
      fsRename: async (_r: string, path: string, name: string) => {
        be.renamed.push([path, name]);
        return `${path.slice(0, path.lastIndexOf("/"))}/${name}`;
      },
      scanTrash: async () => be.trash.shift() ?? [],
      emptyTrash: async () => {
        if (be.emptyFails) throw new Error("the drive went away");
        return 1;
      },
      versionsLoad: async () => {
        be.versionsLoads++;
        return { links: { fpB: { from: "fpA", fromName: "a", madeAt: "in/b.jpg", fromAt: "in/a.jpg", by: "edit", note: "edited", at: 0 } } };
      },
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  setCurrentRoot: () => {},
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore, noteFilesMoved } = await import("../store");
const { useVersions } = await import("../versionsStore");
await import("../tagsStore");

afterAll(() => vi.dynamicImportSettled());

const pic = (key: string): MediaItem => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: key.split("/").pop()!, dir: key.slice(0, key.lastIndexOf("/")), size: 10, modified: 0, hasRaw: false, hasVideo: false });
const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ...patch }) as never;
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  Object.assign(be, { restored: [], dirs: [], renamed: [], restoreGate: null, trash: [[], []], emptyFails: false, versionsLoads: 0 });
  useStore.setState({ root: "/vol", library: library(), allItems: [], unsorted: [], queue: [], index: 0, viewed: {}, undoStack: [], busy: false, toasts: [], allLoaded: true, allStale: false } as never);
});

describe("Undo in Files", () => {
  it("puts files moved back by their paths, and a folder back into its folder under its name", async () => {
    useStore.setState({ library: library({ ratings: { "Dest/a.jpg": 7 }, albumRatings: { "Dest/Trip (1)": 4 } }) });
    noteFilesMoved("Move 2 items to Dest", [
      { from: "/vol/in/a.jpg", to: "/vol/Dest/a.jpg", dir: false },
      { from: "/vol/in/Trip", to: "/vol/Dest/Trip (1)", dir: true },
    ]);
    await useStore.getState().undo();
    expect(be.restored).toEqual([[["/vol/in/a.jpg", "/vol/Dest/a.jpg"]]]);
    expect(be.dirs).toEqual([["/vol/Dest/Trip (1)", "/vol/in"]]);
    expect(be.renamed).toEqual([["/vol/in/Trip (1)", "Trip"]]);
    // What is kept of them is back with them, and the step is off the list.
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ "in/a.jpg": 7 });
    expect(lib.albumRatings).toEqual({ "in/Trip": 4 });
    expect(useStore.getState().undoStack).toEqual([]);
    expect(useStore.getState().toasts.map((t) => t.text)).toContain("Undid: Move 2 items to Dest");
  });

  it("takes things trashed in Files out of the trash, and the note of where they came from goes", async () => {
    useStore.setState({ library: library({ trashFrom: { "_deleted/a.jpg": "in/a.jpg" } }) });
    noteFilesMoved("Move 1 item to the trash", [{ from: "/vol/in/a.jpg", to: "/vol/_deleted/a.jpg", dir: false }]);
    await useStore.getState().undo();
    expect(useStore.getState().library!.trashFrom).toEqual({});
  });
});

describe("Undo of a move in Sort", () => {
  it("keeps what changed in the library while the files went back", async () => {
    const a = pic("in/a.jpg");
    useStore.setState({ undoStack: [{ type: "move", label: "Moved to Family", moves: [["/vol/in/a.jpg", "/vol/Family/a.jpg"]], item: a, index: 0, fromKey: "in/a.jpg", toKey: "Family/a.jpg" }] } as never);
    let release = () => {};
    be.restoreGate = new Promise<void>((r) => (release = r));
    const undone = useStore.getState().undo();
    await settle();
    useStore.getState().setRating(pic("in/b.jpg"), 8);
    release();
    await undone;
    expect(useStore.getState().library!.ratings["in/b.jpg"]).toBe(8);
    // The rating given meanwhile is its own step, still there to undo.
    expect(useStore.getState().undoStack.map((e) => e.type)).toEqual(["rating"]);
  });

  it("says nothing of a library opened while the files went back", async () => {
    const a = pic("in/a.jpg");
    const step = (n: number) => ({ type: "move", batch: "b", label: "Moved to Family", moves: [[`/vol/in/${n}.jpg`, `/vol/Family/${n}.jpg`]], item: a, index: 0, fromKey: `in/${n}.jpg`, toKey: `Family/${n}.jpg` });
    useStore.setState({ undoStack: [step(1), step(2)] } as never);
    let release = () => {};
    be.restoreGate = new Promise<void>((r) => (release = r));
    const undone = useStore.getState().undo();
    await settle();
    useStore.setState({ root: "/other", library: library({ ratings: { "Family/2.jpg": 9 } }), undoStack: [] } as never);
    release();
    await undone;
    expect(be.restored).toHaveLength(1);
    expect(useStore.getState().library!.ratings).toEqual({ "Family/2.jpg": 9 });
    expect([useStore.getState().allItems, useStore.getState().unsorted]).toEqual([[], []]);
  });
});

describe("Empty trash stopped or failing half way", () => {
  it("forgets what did go, and only that", async () => {
    be.trash = [[pic("_deleted/a.jpg"), pic("_deleted/Book/01.jpg"), pic("_deleted/c.jpg")], [pic("_deleted/c.jpg")]];
    be.emptyFails = true;
    useStore.setState({ library: library({ ratings: { "_deleted/a.jpg": 3, "_deleted/c.jpg": 5 }, albumRatings: { "_deleted/Book": 4 }, trashFrom: { "_deleted/Book": "Albums/Book", "_deleted/c.jpg": "in/c.jpg" } }) });
    await expect(useStore.getState().emptyTrash()).rejects.toThrow("the drive went away");
    const lib = useStore.getState().library!;
    expect(lib.ratings).toEqual({ "_deleted/c.jpg": 5 });
    expect(lib.albumRatings).toEqual({});
    expect(lib.trashFrom).toEqual({ "_deleted/c.jpg": "in/c.jpg" });
  });
});

describe("Windows paths", () => {
  it("moved in Files, take what is kept of them along", () => {
    useStore.setState({ root: "C:\\Lib", library: library({ ratings: { "in/a.jpg": 6 } }) });
    useStore.getState().relocatePaths([["C:\\Lib\\in\\a.jpg", "C:\\Lib\\Dest\\a.jpg"]]);
    expect(useStore.getState().library!.ratings).toEqual({ "Dest/a.jpg": 6 });
  });
});

describe("version links", () => {
  it("are read again after a move of a version or its original, once they were read", async () => {
    await useVersions.getState().load(true);
    const loads = be.versionsLoads;
    useStore.getState().relocatePaths([["/vol/in/b.jpg", "/vol/Dest/b.jpg"]]);
    await settle();
    expect(be.versionsLoads).toBe(loads + 1);
    // A picture that is neither: nothing to read again.
    useStore.getState().relocatePaths([["/vol/in/z.jpg", "/vol/Dest/z.jpg"]]);
    await settle();
    expect(be.versionsLoads).toBe(loads + 1);
  });
});

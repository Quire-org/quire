import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";

// The backend as far as Import's "put the copies in the library into the trash" goes.
const be = vi.hoisted(() => ({ differ: new Set<string>(), trashed: [] as string[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      filesIdentical: async (_a: string, b: string) => !be.differ.has(b),
      trashItem: async (_r: string, _l: unknown, it: MediaItem) => {
        be.trashed.push(it.key);
        const primary = `/vol/_deleted/${it.primary.split("/").pop()}`;
        return { moved: [[it.primary, primary]], item: { ...it, key: primary.slice(5), primary, files: [primary], dir: "_deleted" } };
      },
      tagsIndexLoad: async () => ({ auto: {}, indexed: {} }),
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  setCurrentRoot: () => {},
  fileSrc: (p: string) => p,
  stagedSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));

const { useStore } = await import("../store");
await import("../tagsStore");
await import("../dupesStore");
const { trashCopies, trashedLine } = await import("../components/ImportDialog");

afterAll(() => vi.dynamicImportSettled());

const pic = (key: string): MediaItem => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: key, dir: "", size: 10, modified: 1, hasRaw: false, hasVideo: false });

beforeEach(() => {
  be.differ = new Set();
  be.trashed = [];
  useStore.setState({ root: "/vol", library: { version: 1, targets: [], ratings: { "in/a.jpg": 7 }, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} } as never, allItems: [pic("in/a.jpg"), pic("in/b.jpg"), pic("in/c.jpg"), pic("Pics/kept.jpg"), pic("New/c.jpg")], undoStack: [], busy: false, toasts: [] } as never);
});

describe("copies in the library left out of an import", () => {
  it("go to the trash only when the same byte for byte, what they carry kept, as one step to undo", async () => {
    be.differ.add("/vol/in/b.jpg");
    const said = await trashCopies(
      [
        { path: "/vol/in/a.jpg", of: "/vol/Pics/kept.jpg", where: "library" },
        { path: "/vol/in/b.jpg", of: "/vol/Pics/kept.jpg", where: "library" },
        // Its copy kept was itself moved in by the import: found where it is now.
        { path: "/vol/in/c.jpg", of: "/card/c.jpg", where: "import" },
      ],
      new Map([["/card/c.jpg", "/vol/New/c.jpg"]]),
    );
    expect(be.trashed).toEqual(["in/a.jpg", "in/c.jpg"]);
    expect(said).toEqual({ trashed: 2, carried: 1, left: 1 });
    const s = useStore.getState();
    // Its rating is the kept one's now; and the trashing is on the undo list, with a batch of its own.
    expect(s.library!.ratings["Pics/kept.jpg"]).toBe(7);
    const moves = s.undoStack.filter((e) => e.type === "move");
    const batches = new Set(moves.map((e) => e.type === "move" && e.batch));
    expect(moves).toHaveLength(2);
    expect(batches.size).toBe(1);
    expect([...batches][0]).toBeTruthy();
    expect(trashedLine(said)).toBe("2 copies already in the library moved to the trash (⌘Z puts them back); what they carried kept with the other copy; 1 copy not the same byte for byte left where it is");
  });

  it("never trash the copy kept itself", async () => {
    const said = await trashCopies([{ path: "/vol/in/a.jpg", of: "/vol/in/a.jpg", where: "import" }], new Map());
    expect(be.trashed).toEqual([]);
    expect(said.left).toBe(1);
  });
});

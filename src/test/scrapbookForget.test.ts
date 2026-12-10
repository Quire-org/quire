import { beforeEach, describe, expect, it, vi } from "vitest";

const be = vi.hoisted(() => ({ book: null as unknown, fail: null as unknown, saved: [] as unknown[] }));
vi.mock("../lib/api", () => ({
  api: {
    scrapbookLoad: vi.fn(async () => {
      if (be.fail) throw be.fail;
      return be.book;
    }),
    scrapbookSave: vi.fn(async (_r: string, d: unknown) => void be.saved.push(d)),
    scrapbookBlobPut: vi.fn(async () => {}),
    scrapbookBlob: vi.fn(async () => new ArrayBuffer(4)),
  },
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));

const { useScrapbook, knownUrl } = await import("../scrapbook/store");
const { useStore } = await import("../store");
const { flushAll } = await import("../lib/pending");

const photo = (id: string, item: string | undefined, blob = "") => ({ id, type: "photo", blob, item, aspect: 1, frame: "none", x: 0.5, y: 0.5, w: 0.3, rot: 0 });
const board = (id: string, layers: unknown[]) => ({ id, kind: "board", background: { kind: "pattern", pattern: "plain", color: "#fff", ink: "#000" }, layers, updated: 1 });
const base = { version: 1, books: {}, stickers: [], banners: {} };

beforeEach(() => {
  be.fail = null;
  be.saved.length = 0;
  useStore.setState({ root: "/vol", toast: () => {} } as never);
  useScrapbook.setState({ lib: null, editing: null });
});

describe("pictures gone for good", () => {
  it("takes a board's link to one out, keeps a copy of it, and clears a cut-out's source", async () => {
    be.book = {
      ...base,
      books: { b1: board("b1", [photo("l1", "Trips/a.jpg"), photo("l2", "Trips/a.jpg", "photo-1.jpg"), photo("l3", "Trips/keep.jpg"), photo("l4", "Books/book.pdf#2")]) },
      stickers: [
        { id: "s1", blob: "s1.png", w: 1, h: 1, made: 1, source: "Trips/a.jpg" },
        { id: "s2", blob: "s2.png", w: 1, h: 1, made: 1, source: "Trips/keep.jpg" },
      ],
    };
    await useScrapbook.getState().load();
    useScrapbook.getState().forget((k) => k === "Trips/a.jpg" || k === "Books/book.pdf");
    const lib = useScrapbook.getState().lib!;
    expect(lib.books.b1.layers.map((l) => l.id)).toEqual(["l2", "l3"]);
    expect((lib.books.b1.layers[0] as { item?: string }).item).toBeUndefined();
    expect(lib.stickers[0].source).toBeUndefined();
    expect(lib.stickers[1].source).toBe("Trips/keep.jpg");
    await flushAll();
    expect(be.saved).toHaveLength(1);
  });

  it("changes nothing when nothing it holds is gone", async () => {
    be.book = { ...base, books: { b1: board("b1", [photo("l1", "Trips/keep.jpg")]) } };
    const lib = await useScrapbook.getState().load();
    useScrapbook.getState().forget((k) => k === "Other/x.jpg");
    expect(useScrapbook.getState().lib).toBe(lib);
  });
});

describe("the scrapbooks' pictures", () => {
  it("lets go of the URL it made before when a picture is put again under its name", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let n = 0;
    URL.createObjectURL = () => `blob:${++n}`;
    be.book = base;
    await useScrapbook.getState().load();
    await useScrapbook.getState().putBlob("p.jpg", new Blob(["a"]));
    await useScrapbook.getState().putBlob("p.jpg", new Blob(["b"]));
    expect(revoke).toHaveBeenCalledWith("blob:1");
    expect(knownUrl("p.jpg")).toBe("blob:2");
    // Another library: all of them let go.
    useStore.setState({ root: "/other" } as never);
    expect(revoke).toHaveBeenCalledWith("blob:2");
    expect(knownUrl("p.jpg")).toBeNull();
  });
});

describe("scrapbooks that cannot be read", () => {
  it("are said once and not saved over", async () => {
    const toasts: string[] = [];
    useStore.setState({ toast: (m: string) => void toasts.push(m) } as never);
    be.fail = "broken";
    await useScrapbook.getState().load();
    await useScrapbook.getState().load();
    expect(toasts.filter((t) => t.startsWith("The scrapbooks couldn't be read: "))).toHaveLength(1);
    expect(useScrapbook.getState().lib).toBeNull();
    await useScrapbook.getState().newBoard("x", { w: 1000, h: 1000 }).catch(() => {});
    await flushAll();
    expect(be.saved).toEqual([]);
  });
});

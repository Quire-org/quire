import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeDoc } from "../home/board";

const be = vi.hoisted(() => ({ disk: {} as Record<string, unknown>, fail: null as unknown }));
vi.mock("../lib/api", () => ({
  api: {
    homeLoad: vi.fn(async (_r: string, device?: string) => {
      if (be.fail) throw be.fail;
      return structuredClone(be.disk[device ?? ""] ?? null);
    }),
    homeSave: vi.fn(async (_r: string, d: unknown, device?: string) => {
      await new Promise((r) => setTimeout(r, 10));
      be.disk[device ?? ""] = structuredClone(d);
    }),
  },
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));

const board = await import("../home/board");
const { useHome } = await import("../home/store");
const { useStore } = await import("../store");
const { cutoutsFor } = await import("../home/stickers");
const { flushAll } = await import("../lib/pending");

const doc = (blocks: HomeDoc["blocks"], extra: Partial<HomeDoc> = {}): HomeDoc => ({ ...board.emptyDoc(), blocks, ...extra });
const blk = (id: string, filter?: import("../home/board").BlockFilter, extra: object = {}) => ({ id, type: "source" as const, x: 0, y: 0, w: 6, h: 4, filter, ...extra });

beforeEach(() => {
  be.disk = {};
  be.fail = null;
  useStore.setState({ root: "/vol" } as never);
  useHome.setState({ doc: null, docRoot: null, fresh: false, arranging: false, history: [] });
});

describe("the Home's folder filter", () => {
  it("shows nothing for 'only these folders' with none listed", () => {
    expect(board.shownOnHome("a/b.jpg", { mode: "only", list: [] })).toBe(false);
    expect(board.shownOnHome("a/b.jpg", { mode: "hide", list: [] })).toBe(true);
    expect(board.shownOnHome("a/b.jpg", { mode: "all", list: [] })).toBe(true);
  });

  it("keeps the trash off the Home whatever the filter says", () => {
    expect(board.mayShowOnHome("_deleted/a.jpg", { mode: "all", list: [] }, "_deleted")).toBe(false);
    expect(board.mayShowOnHome("_deleted2/a.jpg", undefined, "_deleted")).toBe(true);
    expect(board.mayShowOnHome("Private/a.jpg", { mode: "hide", list: ["Private"] }, "_deleted")).toBe(false);
  });

  it("takes a random sticker's cut-outs only from pictures the Home may show", () => {
    const cuts = [{ id: "1", source: "Private/a.jpg" }, { id: "2", source: "Trips/b.jpg" }, { id: "3", source: "_deleted/c.jpg" }, { id: "4" }];
    const may = (k: string) => board.mayShowOnHome(k, { mode: "hide", list: ["Private"] }, "_deleted");
    expect(cutoutsFor(cuts, may, false, null).map((c) => c.id)).toEqual(["2", "4"]);
    expect(cutoutsFor(cuts, may, false, new Set(["Trips/b.jpg"])).map((c) => c.id)).toEqual(["2"]);
    expect(cutoutsFor(cuts, may, true, null)).toEqual([]);
  });

  it("does not widen a filter whose only tag, person or artist was deleted", () => {
    const d = doc([blk("a", { tags: ["x/cat"] }), blk("b", { people: ["p1", "p2"] }), blk("c", { artists: ["z"] })]);
    const none = board.followIds(d, "tags", () => null);
    expect(none.blocks[0].filter).toMatchObject({ tags: [], gone: true });
    // Some left: still a filter, not gone.
    const some = board.followIds(d, "people", (id) => (id === "p1" ? null : id));
    expect(some.blocks[1].filter).toMatchObject({ people: ["p2"] });
    expect(some.blocks[1].filter?.gone).toBeUndefined();
    const merged = board.followIds(d, "artists", () => "z2");
    expect(merged.blocks[2].filter).toMatchObject({ artists: ["z2"] });
    expect(merged.blocks[2].filter?.gone).toBeUndefined();
  });

  it("does not widen a filter whose album or only folder went for good", () => {
    const d = doc([blk("a", { album: "Books/x" }), blk("b", { folders: ["Gone"] })]);
    const after = board.forgetGone(d, (k) => k === "Books/x" || k === "Gone");
    expect(after.blocks[0].filter).toMatchObject({ gone: true });
    expect(after.blocks[1].filter).toMatchObject({ folders: [], gone: true });
  });

  it("shows pictures again once the filter is chosen anew", () => {
    const lost = { tags: [], gone: true as const };
    expect(board.chosenAgain({ tags: [], gone: true }, lost)).toEqual(lost);
    expect(board.chosenAgain({ tags: [], gone: true }, { tags: ["t/new"], gone: true })).toEqual({ tags: ["t/new"] });
    useHome.setState({ doc: doc([blk("a", lost)]), docRoot: "/vol" });
    useHome.getState().updateBlock("a", { filter: { ...lost, minRating: 8 } });
    expect(useHome.getState().doc!.blocks[0].filter).toEqual({ tags: [], minRating: 8 });
  });
});

describe("keys that follow", () => {
  it("moves a PDF's page with its PDF, and forgets it with it", () => {
    const d = doc([blk("a", undefined, { type: "picture", pinned: "Books/book.pdf#3" })]);
    expect(board.followMoves(d, [["Books/book.pdf", "Shelf/book.pdf"]]).blocks[0].pinned).toBe("Shelf/book.pdf#3");
    expect(board.followMoves(d, [["Books/book", "X"]]).blocks[0].pinned).toBe("Books/book.pdf#3");
    expect(board.forgetGone(d, (k) => k === "Books/book.pdf").blocks[0].pinned).toBeUndefined();
  });
});

describe("the Home's other devices", () => {
  it("keeps the first of two quick moves when the second comes", async () => {
    be.disk.phone = doc([blk("a", { folders: ["A"] })]);
    useHome.setState({ doc: doc([]), docRoot: "/vol" });
    useHome.getState().follow([["A", "B"]]);
    useHome.getState().follow([["B", "C"]]);
    await vi.waitFor(() => expect((be.disk.phone as HomeDoc).blocks[0].filter?.folders).toEqual(["C"]));
  });
});

describe("a Home that is read", () => {
  it("keeps its version", async () => {
    be.disk[""] = { ...doc([]), version: 2 };
    await useHome.getState().load();
    expect(useHome.getState().doc!.version).toBe(2);
  });

  it("is said when it could not be read, and is not replaced by an empty one", async () => {
    const toasts: string[] = [];
    useStore.setState({ toast: (m: string) => void toasts.push(m) } as never);
    be.fail = "broken";
    expect(await useHome.getState().load()).toBeNull();
    await useHome.getState().load();
    expect(useHome.getState().doc).toBeNull();
    expect(toasts.filter((t) => t.startsWith("The Home couldn't be read: "))).toHaveLength(1);
    await flushAll();
    expect(be.disk[""]).toBeUndefined();
  });
});

describe("taking back a change to the references", () => {
  it("puts the filters back on this Home and the others", async () => {
    be.disk.phone = doc([blk("p", { people: ["a"] })]);
    useHome.setState({ doc: doc([blk("h", { people: ["a"] })]), docRoot: "/vol" });
    const back = useHome.getState().refer("people", () => "b");
    await vi.waitFor(() => expect((be.disk.phone as HomeDoc).blocks[0].filter).toMatchObject({ people: ["b"] }));
    back();
    expect(useHome.getState().doc!.blocks[0].filter).toMatchObject({ people: ["a"] });
    await vi.waitFor(() => expect((be.disk.phone as HomeDoc).blocks[0].filter).toMatchObject({ people: ["a"] }));
  });
});

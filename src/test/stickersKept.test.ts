import { beforeEach, describe, expect, it, vi } from "vitest";

const be = vi.hoisted(() => ({ books: {} as Record<string, unknown>, homes: {} as Record<string, unknown>, saved: [] as [string, { books: Record<string, unknown> }][], gone: [] as string[], gate: null as Promise<void> | null }));
vi.mock("../lib/api", () => ({
  api: {
    scrapbookLoad: vi.fn(async (r: string) => structuredClone(be.books[r] ?? null)),
    scrapbookSave: vi.fn(async (r: string, d: unknown) => void be.saved.push([r, structuredClone(d) as never])),
    scrapbookBlobPut: vi.fn(async () => void (await be.gate)),
    scrapbookBlobDelete: vi.fn(async (_r: string, n: string) => void be.gone.push(n)),
    scrapbookBlob: vi.fn(async () => new ArrayBuffer(4)),
    saveLibrary: vi.fn(async () => {}),
    homeLoad: vi.fn(async (_r: string, device: string) => be.homes[device] ?? null),
    homeSave: vi.fn(async () => {}),
  },
  fileSrc: (p: string) => p,
  mediaUrl: (i: { primary: string }) => i.primary,
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {}, emit: async () => {} }));
HTMLCanvasElement.prototype.getContext = (() => new Proxy({}, { get: (_t, k) => (k === "measureText" ? () => ({ width: 1 }) : String(k).startsWith("create") ? () => ({ addColorStop() {}, setTransform() {} }) : () => undefined), set: () => true })) as never;
HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
  cb(new Blob(["x"]));
};
const asked: string[] = [];
(globalThis as { Image: unknown }).Image = class {
  naturalWidth = 4;
  naturalHeight = 4;
  onload?: () => void;
  set src(u: string) {
    asked.push(u);
    setTimeout(() => this.onload?.(), 0);
  }
};
URL.createObjectURL = () => "blob:x";
URL.revokeObjectURL = () => {};

const { useScrapbook, assets } = await import("../scrapbook/store");
const { useStore } = await import("../store");
const { flushAll } = await import("../lib/pending");
const { useHome } = await import("../home/store");
const { emptyDoc } = await import("../home/board");
const { cutoutsFor } = await import("../home/stickers");

const photo = (id: string, item: string) => ({ id, type: "photo", blob: "", item, aspect: 1, frame: "none", x: 0.5, y: 0.5, w: 0.3, rot: 0 });
const board = (id: string, layers: unknown[]) => ({ id, kind: "board", name: id, background: { kind: "pattern", pattern: "plain", color: "#fff", ink: "#000" }, layers, updated: 1 });
const base = { version: 1, books: {}, stickers: [] as unknown[], banners: {} };
const cut = { id: "s1", blob: "s1.png", w: 1, h: 1, made: 1 };
const sb = () => useScrapbook.getState();
const settle = () => new Promise((r) => setTimeout(r, 20));
const itemOf = (d: unknown) => (d as { layers: { item?: string }[] }).layers[0]?.item;
const move = (from: string, to: string) => sb().follow((k: string) => (k === from ? to : null));

beforeEach(async () => {
  await flushAll();
  Object.assign(be, { books: {}, homes: {}, gate: null });
  be.saved.length = be.gone.length = asked.length = 0;
  useHome.setState({ doc: null, docRoot: null, history: [], arranging: false });
  useStore.setState({ root: null } as never);
  useStore.setState({ root: "/A", toast: () => {}, screen: "scrapbook", library: { version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} }, allItems: [] } as never);
});

describe("a sticker taken off the shelf", () => {
  beforeEach(() => void (be.books["/A"] = { ...base, stickers: [cut] }));

  it("goes when nothing shows it", async () => {
    await sb().load();
    sb().removeSticker("s1");
    await settle();
    expect(be.gone).toEqual(["s1.png"]);
  });

  it("keeps its picture while a Home shows it, this device's or another's, or one can't be read", async () => {
    const withIt = { ...emptyDoc(), stickers: [{ id: "h", src: { blob: "s1.png" } }] };
    for (const home of [() => useHome.setState({ doc: withIt as never, docRoot: "/A" }), () => (be.homes = { phone: withIt })]) {
      useScrapbook.setState({ lib: null });
      useStore.setState({ root: null } as never);
      useStore.setState({ root: "/A" } as never);
      home();
      await sb().load();
      sb().removeSticker("s1");
      await settle();
      expect(be.gone).toEqual([]);
    }
    const { api } = await import("../lib/api");
    be.homes = {};
    useScrapbook.setState({ lib: null });
    useStore.setState({ root: null } as never);
    useStore.setState({ root: "/A" } as never);
    vi.mocked(api.homeLoad).mockRejectedValueOnce("the drive is gone");
    await sb().load();
    sb().removeSticker("s1");
    await settle();
    expect(be.gone).toEqual([]);
  });

  it("keeps it while it is on the page being made, and lets it go with that page", async () => {
    await sb().load();
    await sb().open({ kind: "album", key: "Alb/x", name: "x" } as never);
    sb().place([cut as never]);
    sb().removeSticker("s1");
    await settle();
    expect(be.gone).toEqual([]);
    sb().cancel();
    await settle();
    expect(be.gone).toEqual(["s1.png"]);
  });
});

describe("a page being saved", () => {
  it("leaves what moved meanwhile moved, and never lands in the library opened since", async () => {
    be.books["/A"] = { ...base, books: { b1: board("b1", []), b2: board("b2", [photo("p", "old/a.jpg")]) } };
    be.books["/B"] = { ...base, books: { z: board("z", []) } };
    await sb().load();
    await sb().open({ kind: "board", id: "b1", name: "b1" } as never);
    let go!: () => void;
    be.gate = new Promise((r) => (go = r));
    const first = sb().done();
    await settle();
    move("old/a.jpg", "new/a.jpg");
    go();
    expect(await first).toBe(true);
    expect(itemOf(sb().lib!.books.b2)).toBe("new/a.jpg");
    await flushAll();
    be.saved.length = 0;
    await sb().open({ kind: "board", id: "b1", name: "b1" } as never);
    be.gate = new Promise((r) => (go = r));
    const second = sb().done();
    await settle();
    useStore.setState({ root: "/B" } as never);
    await sb().load();
    go();
    expect(await second).toBe(false);
    await flushAll();
    expect(Object.keys(sb().lib!.books)).toEqual(["z"]);
    expect(be.saved.filter(([r]) => r === "/B")).toEqual([]);
  });

  it("finds a moved picture where it is now, undone too", async () => {
    be.books["/A"] = { ...base, books: { b1: board("b1", [photo("p", "old/a.jpg")]) } };
    await sb().load();
    await sb().open({ kind: "board", id: "b1", name: "b1" } as never);
    sb().change((d) => ({ ...d, layers: d.layers.map((l) => ({ ...l, rot: 5 })) }));
    move("old/a.jpg", "new/a.jpg");
    sb().undo();
    expect(itemOf(sb().editing!.doc)).toBe("new/a.jpg");
  });
});

describe("the Home", () => {
  it("keeps a renamed folder off it, ⌘Z included", () => {
    useHome.setState({ doc: { ...emptyDoc(), folders: { mode: "hide", list: ["Private"] } } as never, docRoot: "/A", history: [], arranging: true });
    useHome.getState().addSticker({ id: "h", src: { builtin: "x" } } as never);
    useHome.getState().follow([["Private", "Secret"]] as never);
    useHome.getState().undo();
    expect(useHome.getState().doc!.folders!.list).toEqual(["Secret"]);
  });

  it("kept to some folders, leaves out a cut-out whose picture is gone", () => {
    const all = [{ source: "In/a.jpg" }, { source: "Out/b.jpg" }, { sourceGone: true as const }, {}];
    const may = (k: string) => k.startsWith("In/");
    expect(cutoutsFor(all, may, false, null, true)).toEqual([all[0], all[3]]);
    expect(cutoutsFor(all, () => true, false, null)).toEqual(all);
  });

  it("shows a sticker as it was fine-tuned on the shelf", async () => {
    be.books["/A"] = { ...base, stickers: [cut] };
    await sb().load();
    useHome.setState({ doc: { ...emptyDoc(), stickers: [{ id: "h", src: { blob: "s1.png" } }] } as never, docRoot: "/A" });
    await sb().replaceSticker({ ...cut, blob: "s2.png", h: 2 } as never);
    expect(useHome.getState().doc!.stickers![0]).toMatchObject({ src: { blob: "s2.png" }, aspect: 2 });
    expect(be.gone).toEqual(["s1.png"]);
  });
});

it("a board's pictures are the open library's, and one listed late is drawn", async () => {
  const item = (root: string, key: string) => ({ key, primary: `${root}/${key}`, files: [], kind: "image" });
  useStore.setState({ allItems: [item("/A", "1.jpg")] } as never);
  assets.item("1.jpg");
  assets.item("late.jpg");
  await settle();
  expect(assets.item("1.jpg")).toBeTruthy();
  expect(assets.item("late.jpg")).toBeNull();
  useStore.setState({ allItems: [item("/A", "1.jpg"), item("/A", "late.jpg")] } as never);
  await settle();
  assets.item("late.jpg");
  await settle();
  expect(assets.item("late.jpg")).toBeTruthy();
  useStore.setState({ root: "/B", allItems: [item("/B", "1.jpg")] } as never);
  expect(assets.item("1.jpg")).toBeNull();
  await settle();
  expect(asked[asked.length - 1]).toBe("/B/1.jpg");
});

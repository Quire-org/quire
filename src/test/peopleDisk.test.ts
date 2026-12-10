import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FaceView } from "../lib/types";
import type { HomeDoc } from "../home/board";

// What is on the drive, as the backend would answer: not what the store holds in memory.
const be = vi.hoisted(() => ({ disk: null as unknown, loadError: null as unknown, saved: null as unknown, faces: [] as unknown[], homeSaved: [] as unknown[] }));

vi.mock("../lib/api", () => ({
  api: {
    peopleLoad: vi.fn(async () => {
      if (be.loadError) throw be.loadError;
      return structuredClone(be.disk);
    }),
    peopleSave: vi.fn(async (_r: string, d: unknown) => void ((be.saved = structuredClone(d)), (be.disk = structuredClone(d)))),
    facesLoad: vi.fn(async () => ({ faces: be.faces, scanned: {}, noCharacters: [] })),
    facesSort: vi.fn(async () => ({ matches: [], groups: [] })),
    facesRename: vi.fn(async () => {}),
    facesForget: vi.fn(async () => {}),
    homeLoad: vi.fn(async () => null),
    homeSave: vi.fn(async (_r: string, d: unknown) => void be.homeSaved.push(d)),
    loadTags: vi.fn(async () => null),
    tagsIndexLoad: vi.fn(async () => null),
    saveLibrary: vi.fn(async () => {}),
  },
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));
vi.mock("../plugins/engine", () => ({ useEngine: Object.assign(() => null, { getState: () => ({ catalog: null, refresh: async () => {} }), setState: () => {}, subscribe: () => () => {} }) }));

const { usePeople } = await import("../peopleStore");
const { useStore } = await import("../store");
const { useHome } = await import("../home/store");
const { api } = await import("../lib/api");
const { flushAll } = await import("../lib/pending");

const face = (id: number, key: string): FaceView => ({ id, key, kind: "photo", bbox: [0.1, 0.1, 0.3, 0.4], score: 0.9, size: 120 });
const doc = (extra: object = {}) => ({ version: 1, people: {}, faces: {}, no: [], not: {}, exclude: [], converted: null, ...extra });
const toasts: string[] = [];

beforeEach(async () => {
  be.disk = doc();
  be.loadError = null;
  be.saved = null;
  be.faces = [face(1, "Work/a.jpg"), face(2, "b.jpg"), face(3, "c.jpg")];
  toasts.length = 0;
  vi.mocked(api.peopleLoad).mockClear();
  useStore.setState({ root: "/vol", toast: (m: string) => void toasts.push(m), library: { version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} }, allItems: [] } as never);
  usePeople.setState({ doc: null, docRoot: null, faces: [], byId: new Map(), scanned: {}, sorted: null, undo: null, open: null });
});

describe("People after a move", () => {
  it("keeps a folder left out of the scan left out when it is renamed, and saves it so", async () => {
    be.disk = doc({ exclude: ["Work"] });
    await usePeople.getState().load();
    usePeople.getState().follow([["Work", "Jobs"]]);
    await vi.waitFor(() => expect(api.facesRename).toHaveBeenCalled());
    // The faces are read again after the move; the document is not (it would be the old one from the drive).
    await vi.waitFor(() => expect(api.facesLoad).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(usePeople.getState().doc!.exclude).toEqual(["Jobs"]);
    expect(api.peopleLoad).toHaveBeenCalledTimes(1);
    await flushAll();
    expect(be.saved).toMatchObject({ exclude: ["Jobs"] });
  });

  it("keeps the name given to a face just before a move", async () => {
    await usePeople.getState().load();
    const id = usePeople.getState().name([2], "Lena")!;
    usePeople.getState().follow([["b.jpg", "moved/b.jpg"]]);
    await vi.waitFor(() => expect(api.facesRename).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(usePeople.getState().doc!.faces["2"]).toEqual({ p: id });
    await flushAll();
    expect(be.saved).toMatchObject({ faces: { "2": { p: id } } });
  });

  it("writes what waits to the drive before a forced read, so the read does not drop it", async () => {
    await usePeople.getState().load();
    const id = usePeople.getState().name([3], "Kai")!;
    await usePeople.getState().load(true);
    expect(usePeople.getState().doc!.faces["3"]).toEqual({ p: id });
  });

  it("forgets what is kept for a key exactly, or for a folder on its slash, not for a longer name", () => {
    be.disk = doc({ present: { "a/b.jpg": ["x"], "a/b.jpg2": ["x"], "a/c/d.jpg": ["x"], "a2/e.jpg": ["x"], "book.pdf#3": ["x"] } });
    return usePeople
      .getState()
      .load()
      .then(() => {
        usePeople.getState().forget("a/b.jpg");
        usePeople.getState().forget("a/c/");
        usePeople.getState().forget("book.pdf");
        expect(Object.keys(usePeople.getState().doc!.present!).sort()).toEqual(["a/b.jpg2", "a2/e.jpg"]);
      });
  });
});

describe("People's document", () => {
  it("keeps the version it was read with", async () => {
    be.disk = doc({ version: 2 });
    await usePeople.getState().load();
    expect(usePeople.getState().doc!.version).toBe(2);
    usePeople.getState().setExclude(["x"]);
    await flushAll();
    expect(be.saved).toMatchObject({ version: 2 });
  });

  it("says when it could not be read, and saves nothing over the file", async () => {
    be.loadError = "broken";
    await usePeople.getState().load();
    await usePeople.getState().load();
    expect(toasts.filter((t) => t.startsWith("People couldn't be read: "))).toHaveLength(1);
    expect(usePeople.getState().doc).toBeNull();
    usePeople.getState().setExclude(["x"]);
    await flushAll();
    expect(be.saved).toBeNull();
  });
});

describe("joining two people", () => {
  const home = (people: string[]): HomeDoc => ({ version: 1, blocks: [{ id: "b", type: "source", x: 0, y: 0, w: 6, h: 4, filter: { people } }], folders: { mode: "all", list: [] }, opensOn: "home" });

  it("turns 'not them' about the one joined into 'not them' about the other, without empty lists", async () => {
    be.disk = doc({ people: { a: { id: "a", name: "A", kind: "person", from: null, portrait: null, added: 1 }, b: { id: "b", name: "B", kind: "person", from: null, portrait: null, added: 1 } }, faces: { "3": { p: "b" } }, not: { "1": ["a"], "2": ["a", "b"], "3": ["a"] } });
    await usePeople.getState().load();
    usePeople.getState().merge("a", "b");
    // Face 1 and 2 are not B now (2 had both, once); face 3 is B's, so it is not "not B".
    expect(usePeople.getState().doc!.not).toEqual({ "1": ["b"], "2": ["b"] });
  });

  it("changes the Home's references in the same undoable change", async () => {
    be.disk = doc({ people: { a: { id: "a", name: "A", kind: "person", from: null, portrait: null, added: 1 }, b: { id: "b", name: "B", kind: "person", from: null, portrait: null, added: 1 } } });
    await usePeople.getState().load();
    useHome.setState({ doc: home(["a"]), docRoot: "/vol", arranging: false, history: [] });
    usePeople.getState().merge("a", "b");
    await vi.waitFor(() => expect(useHome.getState().doc!.blocks[0].filter).toMatchObject({ people: ["b"] }));
    await vi.waitFor(() => expect(usePeople.getState().undo?.home).toBeTypeOf("function"));
    usePeople.getState().revert();
    expect(useHome.getState().doc!.blocks[0].filter).toMatchObject({ people: ["a"] });
    expect(usePeople.getState().doc!.people.a).toBeTruthy();
  });
});

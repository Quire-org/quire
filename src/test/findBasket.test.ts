import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FindItem } from "../plugins/find";

/** Backend commands a test answers itself; the rest answer nothing. */
const be = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("../lib/api", () => ({
  api: new Proxy(be, { get: (t, k: string) => t[k] ?? (async () => null) }),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null) }));

const { useFind } = await import("../findStore");
const { useFinders } = await import("../plugins/find");
const { useStore } = await import("../store");

const work = (pages: number, more: Partial<FindItem> = {}): FindItem => ({ id: "w1", title: "W", author: { id: "", name: "", account: "" }, url: null, thumb: "https://img.example.org/w.jpg", width: 1, height: 1, pages, kind: "pages", tags: [], date: null, adult: true, ai: false, likes: 0, views: 0, ...more });
const entry = () => useFind.getState().baskets.p?.find((b) => b.id === "w1");

beforeEach(() => {
  useStore.setState({ root: "/vol" } as never);
  useFind.setState({ pluginId: "p", baskets: { p: [] }, basketsFor: "/vol" } as never);
});

describe("the basket, for a platform whose works are albums", () => {
  beforeEach(() => useFinders.setState({ finders: { p: { pluginId: "p", albums: true } as never } }));

  it("keeps a work's ticked pages, still an album unless said otherwise", async () => {
    const { importAsOf } = await import("../findStore");
    const f = useFind.getState();
    // Known from a list as one page; from its own page as thirty, with tags and its artist.
    f.toggleBasket(work(1));
    f.setPages(work(30, { tags: [{ name: "sea", translated: null }], author: { id: "kaze", name: "Kaze", account: "kaze" }, language: "ja" }), [4, 2]);
    expect(entry()).toMatchObject({ only: [2, 4], pages: 30, author: { id: "kaze" }, language: "ja" });
    expect(importAsOf(entry(), true)).toBe("album");
    // A list's say again (one page, no tags) doesn't undo what its own page said.
    f.setPages(work(1), [2, 4, 7]);
    expect(entry()).toMatchObject({ only: [2, 4, 7], pages: 30, tags: [{ name: "sea" }] });
    // Tick none: nothing kept while choosing; Tick all: every page again.
    f.setPages(work(30), []);
    expect(entry()?.only).toEqual([]);
    f.setPages(work(30), null);
    expect(entry()?.only).toBeUndefined();
  });

  it("comes in as an album, a series, or single pictures with series among them", async () => {
    const { importAsOf } = await import("../findStore");
    const f = useFind.getState();
    f.setImportAs(work(30), "singles");
    expect(importAsOf(entry(), true)).toBe("singles");
    f.setImportAs(work(30), "series");
    expect(importAsOf(entry(), true)).toBe("series");
    // Series marked among its pages: it comes in as single pictures, those series among them.
    f.setSeries(work(30), [[0, 1, 2], [5, 6], [9]]);
    expect(entry()).toMatchObject({ as: "singles", series: [[0, 1, 2], [5, 6]] });
    // A page left out leaves its series; a series of one is none.
    f.setPages(work(30), Array.from({ length: 30 }, (_, i) => i).filter((i) => i !== 6));
    expect(entry()?.series).toEqual([[0, 1, 2]]);
  });
});

describe("the basket, for any other platform", () => {
  beforeEach(() => useFinders.setState({ finders: { p: { pluginId: "p", albums: false } as never } }));

  it("keeps all of a work's pages unless some are left out, and leaves the album choice alone", () => {
    const f = useFind.getState();
    f.setPages(work(5), [0, 1, 2]);
    expect(entry()).toMatchObject({ only: [0, 1, 2] });
    expect(entry()?.album).toBeUndefined();
    f.setPages(work(5), [0, 1, 2, 3, 4]);
    expect(entry()?.only).toBeUndefined();
  });
});

describe("Find's data that can't be read", () => {
  it("stays unread: nothing is saved over it, said once, and the library can still close", async () => {
    const { flushAll } = await import("../lib/pending");
    // What earlier tests left waiting, written first.
    await flushAll();
    const saves: unknown[] = [];
    be.findStateLoad = async () => {
      throw new Error("the find file couldn't be read");
    };
    be.findStateSave = async (_root: string, data: unknown) => void saves.push(data);
    const toast = vi.fn();
    useStore.setState({ root: "/lib2", toast } as never);
    useFind.setState({ basketsFor: null, baskets: {} } as never);
    await useFind.getState().loadBaskets();
    await useFind.getState().loadBaskets();
    expect(useFind.getState().basketsFor).toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);
    // Nothing to keep a work in: not saved, and nothing waits to be.
    useFind.getState().toggleBasket(work(1));
    expect(await flushAll()).toEqual([]);
    expect(saves).toEqual([]);
    delete be.findStateLoad;
    delete be.findStateSave;
  });
});

describe("works taken out of the basket", () => {
  beforeEach(() => {
    useFinders.setState({ finders: { p: { pluginId: "p", platform: "gallery", albums: false } as never } });
    useFind.setState({ takenOut: {} });
  });

  it("are remembered, by platform, when the reader takes one out; put in again, it is off the list", () => {
    const toast = vi.fn();
    useStore.setState({ toast } as never);
    const f = useFind.getState();
    f.toggleBasket(work(3));
    expect(useFind.getState().takenOut).toEqual({});
    f.toggleBasket(work(3));
    expect(Object.keys(useFind.getState().takenOut.gallery)).toEqual(["w1"]);
    // Changed their mind: in again, and no longer marked.
    useFind.getState().toggleBasket(work(3));
    expect(useFind.getState().takenOut.gallery).toEqual({});
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^In the basket again: you took it out on/), "ok");
  });

  it("go off the list when a page of one is kept again (into the basket another way)", () => {
    useFind.setState({ takenOut: { gallery: { w1: 1 } } });
    useFind.getState().setPages(work(30), [4]);
    expect(useFind.getState().takenOut.gallery).toEqual({});
  });
});

describe("a comic", () => {
  it("of several pages comes in as an album unless said otherwise; of one page, as a picture", async () => {
    const { importAsOf } = await import("../findStore");
    expect(importAsOf(work(12, { comic: true }), false)).toBe("album");
    expect(importAsOf(work(1, { comic: true }), false)).toBe("singles");
    expect(importAsOf(work(12), false)).toBe("singles");
    expect(importAsOf({ ...work(12, { comic: true }), as: "singles" }, false)).toBe("singles");
  });
});

describe("an artist's page", () => {
  it("opens on the first kind of their work they have any of, and stays on a kind the reader chose", async () => {
    const { finder } = await import("../plugins/find");
    const kinds = [
      { value: "pictures", label: "Pictures" },
      { value: "comics", label: "Comics" },
    ];
    useFinders.setState({ finders: { p: { pluginId: "p", platform: "gallery", artistOptions: kinds, sections: [{ id: "new", label: "New", options: [] }] } as never } });
    // Only comics: no pictures at all.
    const list = vi.spyOn(finder, "list").mockImplementation(async (_id, a) => ({ items: a.option === "comics" ? [work(12, { comic: true })] : [], artists: [], artist: null, next: null, title: null, total: null }));
    useFind.getState().open({ section: "artist", author: { id: "7", name: "Kaze" } });
    await vi.waitFor(() => expect(useFind.getState().view.option).toBe("comics"));
    await vi.waitFor(() => expect(useFind.getState().items.map((i) => i.id)).toEqual(["w1"]));
    // Pictures chosen: shown, empty as they are.
    useFind.getState().open({ option: "pictures" });
    await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith("p", expect.objectContaining({ option: "pictures" })));
    await new Promise((r) => setTimeout(r, 10));
    expect(useFind.getState().view.option).toBe("pictures");
    list.mockRestore();
  });
});

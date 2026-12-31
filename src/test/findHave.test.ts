import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";
import type { FindItem } from "../plugins/find";

const be = vi.hoisted(() => ({ saved: [] as { root: string; baskets: unknown }[], downloads: 0, load: null as unknown }));

vi.mock("../lib/api", () => ({
  api: {
    findStateSave: vi.fn(async (root: string, data: { baskets: unknown }) => void be.saved.push({ root, baskets: data.baskets })),
    findStateLoad: vi.fn(async () => {
      if (be.load instanceof Error) throw be.load;
      return be.load;
    }),
    findDownload: vi.fn(async () => (be.downloads++, [])),
    findClear: vi.fn(async () => {}),
    artistsLoad: vi.fn(async () => null),
    artistsSave: vi.fn(async () => {}),
    saveLibrary: vi.fn(async () => {}),
  },
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null) }));
const found = vi.hoisted(() => ({ matches: [] as { item: MediaItem; why: string; score?: number }[] }));
vi.mock("../lib/findCheck", async (orig) => ({ ...(await orig<typeof import("../lib/findCheck")>()), findInLibrary: () => ({ matches: found.matches, pictures: 3, fingerprinted: 3 }) }));

const { useFind, BASKET } = await import("../findStore");
const { useFinders, finder } = await import("../plugins/find");
const { useStore } = await import("../store");
const { useDupes } = await import("../dupesStore");
const { useOnline } = await import("../lib/online");

const pic = (key: string) => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], name: key, kind: "image", dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false }) as unknown as MediaItem;
const work = (id: string): FindItem => ({ id, title: "W", author: { id: "", name: "", account: "" }, url: null, thumb: "https://img.example.org/w.jpg", width: 1, height: 1, pages: 1, kind: "image", tags: [], date: null, adult: false, ai: false, likes: 0, views: 0 });
const finderOf = (id: string, platform: string) => ({ pluginId: id, platform, name: platform, imageHeaders: {}, sections: [{ id: "new", options: [] }], artistOptions: [] }) as never;

beforeEach(() => {
  be.saved.length = 0;
  be.downloads = 0;
  be.load = null;
  found.matches = [];
  useStore.setState({ root: "/vol", loadAll: async () => {}, allItems: [], library: { sources: {} } } as never);
  useDupes.setState({ loadCache: async () => {}, cache: {} } as never);
  useOnline.setState({ settings: { ask: false, each: false, keep: false }, connected: { all: false, platforms: [] } } as never);
  useFinders.setState({ finders: { a: finderOf("a", "alpha"), b: finderOf("b", "beta") } });
  useFind.setState({ pluginId: "a", baskets: { a: [] }, basketsFor: "/vol", sigs: { "alpha:w1": { width: 1, height: 1 } as never }, checks: {}, loading: false });
});

describe("Do I have this?", () => {
  it("gives a source to copies surely the work, and shows the rest as hints only", async () => {
    const addSources = vi.fn();
    useStore.setState({ addSources } as never);
    found.matches = [
      { item: pic("imported.jpg"), why: "imported" },
      { item: pic("sure.jpg"), why: "picture", score: 0.95 },
      { item: pic("alike.jpg"), why: "picture", score: 0.6 },
      { item: pic("digits_1.jpg"), why: "name" },
    ];
    await useFind.getState().check(work("w1"));
    const c = useFind.getState().checks.w1;
    expect(c.state).toBe("done");
    // All four are shown; the picture less alike and the name with digits are not credited.
    expect(c.state === "done" && c.matches).toHaveLength(4);
    const credited = addSources.mock.calls.flatMap((x) => (x[0] as [string][]).map((p) => p[0]));
    expect(credited.sort()).toEqual(["imported.jpg", "sure.jpg"]);
  });

  it("gives a copy to no artist it was said not to be of, nor makes a removed one again", async () => {
    const { useArtists, linkedArtist } = await import("../artistsStore");
    useStore.setState({ addSources: vi.fn() } as never);
    await useArtists.getState().load();
    const by = (id: string): FindItem => ({ ...work("w1"), author: { id, name: "Kaze", account: "kaze" } });
    found.matches = [{ item: pic("sure.jpg"), why: "picture", score: 0.95 }];
    const kaze = useArtists.getState().create("Kaze", { platform: "alpha", id: "7", account: "kaze", url: null })!;
    useArtists.getState().unassign(["sure.jpg"], kaze);
    await useFind.getState().check(by("7"));
    expect(useFind.getState().checks.w1.state).toBe("done");
    expect(useArtists.getState().doc!.items).toEqual({});
    useArtists.getState().remove(kaze);
    await useFind.getState().check(by("7"));
    expect(linkedArtist(useArtists.getState().doc, "alpha", "7")).toBeNull();
    // Another account's is given as ever.
    await useFind.getState().check(by("8"));
    expect(useArtists.getState().doc!.items).toEqual({ "sure.jpg": [linkedArtist(useArtists.getState().doc, "alpha", "8")!.id] });
  });

  it("is dropped when another platform is chosen, so its answer never shows on another's work", async () => {
    useFind.setState({ checks: { w1: { state: "failed", error: "x" } } });
    useFind.getState().choose("b");
    expect(useFind.getState().checks).toEqual({});
    // An answer still on its way for the first platform lands nowhere.
    useFind.setState({ pluginId: "a" });
    const asking = useFind.getState().check(work("w1"));
    useFind.getState().choose("b");
    await asking;
    expect(useFind.getState().checks.w1).toBeUndefined();
  });
});

describe("Find's other fixes", () => {
  it("stops showing Loading when the basket is opened during a load", () => {
    useFind.setState({ loading: true });
    useFind.getState().open({ section: BASKET });
    expect(useFind.getState().loading).toBe(false);
  });

  it("writes the last library's pending save from what it held, then holds nothing of it", async () => {
    useFind.getState().toggleBasket(work("w1"));
    useFind.setState({ seen: { alpha: ["x"] }, saved: [{ id: "s" } as never], icons: { u: "data:image/png;base64,AA" } });
    useStore.setState({ root: "/other" } as never);
    const f = useFind.getState();
    expect([f.baskets, f.basketsFor, f.saved, f.seen, f.icons, f.seenBefore.size]).toEqual([{}, null, [], {}, {}, 0]);
    await vi.waitFor(() => expect(be.saved.length).toBeGreaterThan(0));
    expect(be.saved[0].root).toBe("/vol");
    expect(JSON.stringify(be.saved[0].baskets)).toContain("w1");
  });

  it("says when its data couldn't be read", async () => {
    const toast = vi.fn();
    useStore.setState({ toast, root: "/vol2" } as never);
    useFind.setState({ basketsFor: null });
    be.load = new Error("damaged");
    await useFind.getState().loadBaskets();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/Find's data couldn't be read: damaged/), "error");
  });

  it("asks the gate again right before a download", async () => {
    const toast = vi.fn();
    useStore.setState({ toast } as never);
    vi.spyOn(finder, "files").mockImplementation(async () => {
      // Disconnect comes while the files are asked for.
      useOnline.setState({ settings: { ask: true, each: false, keep: false }, connected: { all: false, platforms: [] } } as never);
      return { files: ["https://img.example.org/1.jpg"], folder: "f", source: {} } as never;
    });
    useFind.setState({ picks: [work("w1")] });
    await useFind.getState().pull();
    expect(be.downloads).toBe(0);
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/not connected/), "error");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Album, MediaItem } from "../lib/types";

const be = vi.hoisted(() => ({ at: {} as Record<string, string>, restored: [] as [string, string][][], deleted: [] as string[], onMove: null as null | ((n: number) => void), n: 0 }));
const media = (path: string): MediaItem => {
  const key = path.slice("/vol/".length);
  return { key, primary: path, files: [path], kind: "image", name: key.split("/").pop()!, dir: key.slice(0, key.lastIndexOf("/")), size: 10, modified: 0, hasRaw: false, hasVideo: false } as MediaItem;
};
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      scanDir: async () => ["/vol/Albums/Trip/2.jpg", "/vol/Albums/Trip/1.jpg"].map(media),
      listDir: async () => [],
      moveItem: async (_r: string, it: MediaItem, dest: string) => {
        be.onMove?.(++be.n);
        const to = `/vol/${dest}/${it.name}`;
        return { moved: [[it.primary, to]], item: media(to) };
      },
      restoreFiles: async (_moves: [string, string][]) => void be.restored.push(_moves),
      fsRemoveEmpty: async (_r: string, path: string) => void be.deleted.push(path),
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

const { useStore } = await import("../store");
const { useTags } = await import("../tagsStore");
const { useArtists } = await import("../artistsStore");
const { useJobs } = await import("../lib/jobs");
const { takeApart } = await import("../components/AlbumApart");

const family = { id: "f", name: "Family", path: "Family", hotkey: "1", bucket: true };
const trip = { key: "Albums/Trip", path: "/vol/Albums/Trip", name: "Trip", albumRoot: "Albums", count: 2, pdf: false } as Album;
const st = () => useStore.getState();

beforeEach(async () => {
  Object.assign(be, { restored: [], deleted: [], onMove: null, n: 0 });
  const pages = ["/vol/Albums/Trip/1.jpg", "/vol/Albums/Trip/2.jpg"].map((p) => ({ ...media(p), albumKey: trip.key }));
  useStore.setState({ root: "/vol", library: { version: 1, targets: [family], ratings: { "Albums/Trip/1.jpg": 8 }, ids: {}, trashDir: "_deleted", albumRoots: ["Albums"], albumRatings: { "Albums/Trip": 9 } }, allItems: pages, unsorted: [], queue: [], index: 0, viewed: {}, undoStack: [], busy: false, toasts: [], allLoaded: true } as never);
  await useTags.getState().load();
  await useArtists.getState().load();
  const artist = useArtists.getState().create("Ann")!;
  useArtists.getState().assign(["album:Albums/Trip"], artist);
  useTags.getState().addTag("General/beach");
  useTags.getState().setTag(["album:Albums/Trip"], "General/beach", true);
});

describe("an album taken apart", () => {
  it("files its pages as single pictures, each with the album's tags and artist, and one Undo puts them back", async () => {
    await takeApart(trip, family as never);
    const keys = st().allItems.map((i) => i.key).sort();
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => /^Family\/\d{4}\/.+\/[12]\.jpg$/.test(k))).toBe(true);
    expect(st().allItems.every((i) => !i.albumKey && i.targetId === "f")).toBe(true);
    expect(st().library!.ratings).toEqual({ [keys[0]]: 8 });
    for (const k of keys) {
      expect(useTags.getState().data!.tags[k]).toEqual(["General/beach"]);
      expect(useArtists.getState().doc!.items[k]).toEqual(useArtists.getState().doc!.items["album:Albums/Trip"]);
    }
    expect(be.deleted).toEqual(["/vol/Albums/Trip"]);
    expect(useJobs.getState().jobs).toEqual([]);
    expect(st().undoStack).toHaveLength(1);
    await st().undo();
    expect(be.restored[0]).toHaveLength(2);
    expect(st().allItems.map((i) => i.key).sort()).toEqual(["Albums/Trip/1.jpg", "Albums/Trip/2.jpg"]);
    expect(st().library!.ratings).toEqual({ "Albums/Trip/1.jpg": 8 });
    expect(st().library!.albumRatings).toEqual({ "Albums/Trip": 9 });
  });

  it("stopped halfway, says how far it came, and that much can be undone", async () => {
    be.onMove = () => {
      const stop = useJobs.getState().jobs[0].stop;
      if (typeof stop === "function") stop();
    };
    await takeApart(trip, family as never);
    expect(st().toasts.map((t) => t.text)).toContain("Stopped: 1 of 2 moved into Family");
    expect(be.deleted).toEqual([]);
    expect(st().undoStack[0]).toMatchObject({ type: "files", moves: [{}] });
  });

  it("does nothing to a library opened meanwhile", async () => {
    be.onMove = () => useStore.setState({ root: "/other", allItems: [], undoStack: [] } as never);
    await takeApart(trip, family as never);
    expect(be.n).toBe(1);
    expect([st().undoStack, st().allItems, be.deleted]).toEqual([[], [], []]);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { FindItem } from "../plugins/find";

const be = vi.hoisted(() => ({ asked: [] as unknown[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (t, k: string) =>
      t[k] ??
      (async (...args: unknown[]) => {
        if (k !== "findDownload") return null;
        be.asked.push(args[2]);
        // Each page downloaded to a file of its own, in the order asked.
        const works = args[2] as { key: string; files: { name: string }[] }[];
        return works.map((w) => ({ key: w.key, files: w.files.map((f) => `/cache/find/0/${f.name}`), error: null }));
      }),
  }),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
  setCurrentRoot: () => {},
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useFind } = await import("../findStore");
const { useFinders, finder } = await import("../plugins/find");
const { useStore } = await import("../store");

const work: FindItem = { id: "w1", title: "W", author: { id: "", name: "", account: "" }, url: null, thumb: "", width: 1, height: 1, pages: 6, kind: "pages", tags: [], date: null, adult: false, ai: false, likes: 0, views: 0 };

describe("an animation, imported from Find", () => {
  it("comes in though it has no pages to tick: only itself", async () => {
    const anim: FindItem = { ...work, id: "a1", pages: 1, kind: "animation" };
    useStore.setState({ root: "/vol", library: { version: 1, targets: [], trashDir: "_deleted", albumRoots: [], ratings: {}, ids: {} }, importOpen: null } as never);
    useFinders.setState({ finders: { p: { pluginId: "p", name: "P", platform: "p", albums: false, imageHeaders: {} } as never } });
    useFind.setState({ pluginId: "p", picks: [anim], baskets: { p: [anim] }, basketsFor: "/vol", pulling: false } as never);
    vi.spyOn(finder, "files").mockResolvedValue({ source: { platform: "p", id: "a1", url: "", title: "A", author: { id: "", name: "" }, tags: [], date: null, adult: false }, folder: "A", files: [], animation: { zip: "https://x/a.zip", name: "a1.mp4", frames: [{ file: "0.jpg", delay: 100 }] } } as never);
    be.asked.length = 0;
    await useFind.getState().pull();
    expect(be.asked[0]).toMatchObject([{ key: "a1", files: [], animation: { name: "a1.mp4" } }]);
    useStore.getState().importOpen?.closed?.();
  });
});

describe("a work's series, imported from Find", () => {
  it("makes the series marked among its kept pages, of the pages that came in", async () => {
    useStore.setState({ root: "/vol", library: { version: 1, targets: [], trashDir: "_deleted", albumRoots: [], ratings: {}, ids: {}, series: [] }, saveLibrary: vi.fn(), addSources: vi.fn() } as never);
    useFinders.setState({ finders: { p: { pluginId: "p", name: "P", platform: "p", albums: false, imageHeaders: {} } as never } });
    // Page 3 left out; 0 and 2 one series, 4 and 5 another; 1 alone.
    useFind.setState({ pluginId: "p", picks: [work], baskets: { p: [{ ...work, only: [0, 1, 2, 4, 5], as: "singles", series: [[0, 2], [4, 5]] }] }, basketsFor: "/vol", pulling: false } as never);
    vi.spyOn(finder, "files").mockResolvedValue({ source: { platform: "p", id: "w1", url: "", title: "W", author: { id: "", name: "" }, tags: [], date: null, adult: false }, folder: "W", files: [0, 1, 2, 3, 4, 5].map((i) => ({ url: `https://x/${i}`, name: `p${i}.jpg` })), animation: null } as never);
    be.asked.length = 0;
    await useFind.getState().pull();
    const asked = be.asked[0] as { files: { name: string }[] }[];
    expect(asked[0].files.map((f) => f.name)).toEqual(["p0.jpg", "p1.jpg", "p2.jpg", "p4.jpg", "p5.jpg"]);
    const open = useStore.getState().importOpen!;
    expect(open.works![0].album).toBe(false);
    // p5 didn't come in (stopped): its series of two is one picture, so none.
    open.placed!(
      ["p0", "p1", "p2", "p4"].map((n) => [`/cache/find/0/${n}.jpg`, `/vol/Private/2026/${n}.jpg`]),
      ["/cache/find/0/p5.jpg"],
    );
    expect(useStore.getState().library!.series).toEqual([["Private/2026/p0.jpg", "Private/2026/p2.jpg"]]);
    // Not all of it came in: it stays in the basket, to import again.
    expect(useFind.getState().baskets.p.map((b) => b.id)).toEqual(["w1"]);
  });
});

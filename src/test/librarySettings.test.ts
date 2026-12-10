import { afterAll, describe, expect, it, vi } from "vitest";

const saved: unknown[] = [];
vi.mock("../lib/api", () => ({
  api: new Proxy({ saveLibrary: async (_r: string, lib: unknown) => void saved.push(lib) } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (async () => null) }),
  setCurrentRoot: () => {},
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore } = await import("../store");
const { useOnline } = await import("../lib/online");
const { useSounds } = await import("../lib/sounds");
const { useUpdates } = await import("../lib/updates");
const { adoptSettings, followApp, leaveSettings } = await import("../lib/librarySettings");
const { flushAll } = await import("../lib/pending");

afterAll(() => vi.dynamicImportSettled());

const library = (settings?: object) => ({ version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ids: {}, ...(settings ? { settings } : {}) }) as never;
const settle = () => new Promise((r) => setTimeout(r, 20));

const full = {
  theme: "manga",
  mode: "light",
  sounds: { menus: true, sorting: false, volume: 0.5 },
  slideshow: { interval: 9, hideUi: false },
  pageTurns: true,
  seriesTogether: false,
  boardPictures: "link",
  boardFix: { kind: "tape", where: "all" },
  fit: "fill",
  online: { ask: true, each: true, keep: true },
  connected: { all: false, platforms: ["site-a"] },
  updates: { auto: false },
};
const open = (root: string, settings?: object) => {
  useStore.setState({ root, library: library(settings) } as never);
  saved.length = 0;
  adoptSettings();
};
const close = () => {
  useStore.setState({ root: null, library: null } as never);
  leaveSettings();
};
const here = (key: string) => localStorage.getItem(key);

describe("a library's settings and the app's own", () => {
  it("a library with none set shows the app's, and is given none", async () => {
    // No library open: these are the app's own.
    useStore.getState().setTheme("gallery");
    useStore.getState().setPageTurns(false);
    useOnline.getState().set({ ask: true, each: false, keep: false });
    expect([here("quire.theme"), here("quire.pageTurns")]).toEqual(["gallery", "0"]);
    open("/vol");
    await flushAll();
    const s = useStore.getState();
    expect([s.theme, s.pageTurns, useOnline.getState().settings.ask]).toEqual(["gallery", false, true]);
    expect(s.library!.settings).toBeUndefined();
    expect(saved).toHaveLength(0);
  });

  it("what is set there stays with it: the app's own are as they were, and the rest still follows them", async () => {
    useStore.getState().setTheme("cozy");
    await flushAll();
    expect(useStore.getState().library!.settings).toEqual({ theme: "cozy" });
    expect(here("quire.theme")).toBe("gallery");
    expect(saved.length).toBeGreaterThan(0);
    // Closed: the app's own show again. One changed now is the app's, and what that library shows for it.
    close();
    expect(useStore.getState().theme).toBe("gallery");
    useStore.getState().setPageTurns(true);
    open("/vol", { theme: "cozy" });
    expect([useStore.getState().theme, useStore.getState().pageTurns]).toEqual(["cozy", true]);
    expect(saved).toHaveLength(0);
    close();
    useStore.getState().setPageTurns(false);
  });

  it("a library's own win over the app's, without being written back or onto this computer", async () => {
    // This computer kept a connection for it (a library's file alone cannot say so).
    localStorage.setItem("quire.online.keptFor", JSON.stringify(["/other"]));
    open("/other", full);
    await flushAll();
    await settle();
    const s = useStore.getState();
    expect([s.theme, s.themeMode, s.pageTurns, s.seriesTogether, s.boardPictures, s.boardFix, s.fitMode, s.slideshow.interval, s.slideshow.hideUi]).toEqual(["manga", "light", true, false, "link", { kind: "tape", where: "all" }, "fill", 9, false]);
    expect(useSounds.getState()).toMatchObject({ menus: true, volume: 0.5 });
    expect(useOnline.getState().settings).toEqual({ ask: true, each: true, keep: true });
    expect(useOnline.getState().connected).toEqual({ all: false, platforms: ["site-a"] });
    expect(s.library!.settings).toEqual(full);
    expect(saved).toHaveLength(0);
    expect([here("quire.theme"), here("quire.pageTurns"), here("quire.fit")]).toEqual(["gallery", "0", null]);
    expect(JSON.parse(here("quire.online")!)).toEqual({ ask: true, each: false, keep: false });
  });

  it("a setting changed goes into the open library", async () => {
    saved.length = 0;
    useStore.getState().setSeriesTogether(true);
    useSounds.getState().set({ volume: 0.2 });
    useOnline.getState().connect("site-b");
    useOnline.getState().set({ ask: false });
    await flushAll();
    const kept = useStore.getState().library!.settings!;
    expect(kept.seriesTogether).toBe(true);
    expect(kept.sounds?.volume).toBe(0.2);
    expect(kept.online?.ask).toBe(false);
    expect(kept.connected?.platforms).toEqual(["site-a", "site-b"]);
    expect(saved.length).toBeGreaterThan(0);
    expect([here("quire.seriesTogether"), here("quire.sounds"), here("quire.online.connected")]).toEqual([null, null, null]);
    expect(JSON.parse(here("quire.online")!).ask).toBe(true);
  });

  it("one library opened straight after another: what it never had set is the app's, not the last one's", () => {
    open("/third", { fit: "fit" });
    const s = useStore.getState();
    expect([s.theme, s.pageTurns, s.fitMode, s.boardPictures]).toEqual(["gallery", false, "fit", "copy"]);
    expect(useOnline.getState().settings).toEqual({ ask: true, each: false, keep: false });
    // Nothing kept connected by the app: what the last library kept is not this one's.
    expect(useOnline.getState().connected).toEqual({ all: false, platforms: [] });
    expect(saved).toHaveLength(0);
  });

  it("a theme this build doesn't have shows as the app's", () => {
    open("/newer", { theme: "from-a-later-version", pageTurns: true });
    expect([useStore.getState().theme, useStore.getState().pageTurns]).toEqual(["gallery", true]);
  });

  it("closing a library shows the app's own again", async () => {
    open("/other", full);
    expect(useStore.getState().theme).toBe("manga");
    await useStore.getState().closeRoot();
    await settle();
    const s = useStore.getState();
    expect([s.library, s.theme, s.pageTurns, s.fitMode]).toEqual([null, "gallery", false, "fit"]);
    expect(useOnline.getState().settings).toEqual({ ask: true, each: false, keep: false });
  });

  it("a library told to follow the app uses the app's and changes them; its own come back when it is told not to", async () => {
    open("/other", full);
    followApp(true);
    await flushAll();
    let s = useStore.getState();
    expect([s.theme, s.pageTurns, s.fitMode]).toEqual(["gallery", false, "fit"]);
    expect(s.library!.settings).toEqual({ ...full, follow: true });
    // Changed here: the app's own, on this computer; the library's stay put aside.
    saved.length = 0;
    s.setTheme("midnight");
    useSounds.getState().set({ volume: 0.9 });
    await flushAll();
    expect(here("quire.theme")).toBe("midnight");
    expect(JSON.parse(here("quire.sounds")!).volume).toBe(0.9);
    expect(useStore.getState().library!.settings).toEqual({ ...full, follow: true });
    expect(saved).toHaveLength(0);
    // Opened again, it still follows.
    close();
    open("/other", { ...full, follow: true });
    expect(useStore.getState().theme).toBe("midnight");
    followApp(false);
    await flushAll();
    s = useStore.getState();
    expect([s.theme, s.pageTurns, s.fitMode]).toEqual(["manga", true, "fill"]);
    expect(JSON.parse(JSON.stringify(s.library!.settings))).toEqual(full);
    s.setTheme("paper");
    expect(useStore.getState().library!.settings!.theme).toBe("paper");
    expect(here("quire.theme")).toBe("midnight");
    close();
    expect(useStore.getState().theme).toBe("midnight");
  });

  it("looks for updates when the first library that asks for it opens", async () => {
    vi.useFakeTimers();
    const check = vi.fn(async () => {});
    useUpdates.setState({ check });
    useStore.setState({ library: library({ updates: { auto: true } }) } as never);
    adoptSettings();
    vi.advanceTimersByTime(6000);
    adoptSettings();
    vi.advanceTimersByTime(6000);
    vi.useRealTimers();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("a library can ask first but not stop the app's asking, and its kept connection stands only where this computer kept it", () => {
    close();
    useOnline.getState().set({ ask: true, each: false, keep: false });
    localStorage.removeItem("quire.online.keptFor");
    open("/hostile", { online: { ask: false, each: false, keep: true }, connected: { all: true, platforms: [] } });
    expect(useOnline.getState().settings.ask).toBe(true);
    expect(useOnline.getState().connected).toEqual({ all: false, platforms: [] });
    // With only the connection in its file, and the app not asking.
    close();
    useOnline.getState().set({ ask: false });
    open("/hostile", { connected: { all: true, platforms: [] } });
    expect(useOnline.getState().connected).toEqual({ all: false, platforms: [] });
    close();
    useOnline.getState().set({ ask: true });
  });

  it("Disconnect in a library using the app's online settings sticks, and the pair is the library's", async () => {
    close();
    useOnline.getState().set({ ask: true, each: false, keep: true });
    useOnline.getState().connect();
    expect(JSON.parse(here("quire.online.connected")!)).toEqual({ all: true, platforms: [] });
    open("/disc");
    // The app's kept connection shows, and ending it is the library's own.
    expect(useOnline.getState().connected.all).toBe(true);
    useOnline.getState().disconnect();
    await flushAll();
    expect(useStore.getState().library!.settings).toMatchObject({ connected: { all: false, platforms: [] }, online: { ask: true, each: false, keep: true } });
    expect(JSON.parse(here("quire.online.connected")!)).toEqual({ all: true, platforms: [] });
    close();
    open("/disc", useStore.getState().library?.settings ?? { online: { ask: true, each: false, keep: true }, connected: { all: false, platforms: [] } });
    expect(useOnline.getState().connected).toEqual({ all: false, platforms: [] });
    close();
    useOnline.getState().disconnect();
    useOnline.getState().set({ keep: false });
  });

  it("changing one field of a grouped setting keeps only that field with the library", async () => {
    close();
    useSounds.getState().set({ menus: false, sorting: false, volume: 0.35 });
    useStore.getState().setSlideshowInterval(5);
    useStore.getState().setSlideshowHideUi(false);
    open("/fields");
    useSounds.getState().set({ volume: 0.8 });
    // A caller that passes the whole group still keeps only what differs.
    useStore.getState().setSlideshowHideUi(true);
    await flushAll();
    expect(useStore.getState().library!.settings).toEqual({ sounds: { volume: 0.8 }, slideshow: { hideUi: true } });
    close();
    // The app's own: menu sounds change, nothing is open.
    useSounds.getState().set({ menus: true });
    useStore.getState().setSlideshowInterval(12);
    open("/fields", { sounds: { volume: 0.8 }, slideshow: { hideUi: true } });
    expect(useSounds.getState()).toMatchObject({ menus: true, volume: 0.8 });
    expect(useStore.getState().slideshow).toMatchObject({ interval: 12, hideUi: true });
    close();
  });
});

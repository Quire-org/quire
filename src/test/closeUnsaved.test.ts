import { beforeEach, describe, expect, it, vi } from "vitest";

// The backend: a library file that may refuse to be written, or be slow to, and what was asked of it in turn.
const be = vi.hoisted(() => ({ calls: [] as string[], failSave: false, failText: "the drive is full", loadError: null as string | null, slow: null as Promise<void> | null, saved: [] as unknown[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      saveLibrary: async (_r: string, lib: unknown) => {
        be.calls.push("save");
        if (be.slow) await be.slow;
        if (be.failSave) throw new Error(be.failText);
        be.saved.push(lib);
      },
      loadLibrary: async () => {
        if (be.loadError) throw new Error(be.loadError);
        return library();
      },
      vaultLock: async () => void be.calls.push("lock"),
      libraryRelease: async () => void be.calls.push("release"),
      libraryClaim: async (root: string) => void be.calls.push(`claim ${root}`),
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useStore } = await import("../store");
const { useOnline } = await import("../lib/online");
const { cancelAll, clearStale, flushAll } = await import("../lib/pending");
// Loaded as the app has it by the time a library closes (closing shows the app's settings again).
await import("../lib/librarySettings");

const library = (patch = {}) => ({ version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ...patch }) as never;
const toasts = () => useStore.getState().toasts.map((t) => t.text);

beforeEach(() => {
  cancelAll();
  clearStale();
  be.calls = [];
  be.failSave = false;
  be.failText = "the drive is full";
  be.loadError = null;
  be.slow = null;
  be.saved = [];
  useStore.setState({ root: "/vol", library: library(), vault: null, toasts: [], screen: "browse" });
});

describe("closing a library with a change still to be written", () => {
  it("that can't be written keeps the library open and says so; closed again, it is written and closes", async () => {
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    be.failSave = true;
    expect(await useStore.getState().closeRoot()).toBe(false);
    expect(useStore.getState().root).toBe("/vol");
    expect(toasts().some((t) => t.startsWith("Not saved: the library file. The library stays open"))).toBe(true);
    expect(be.calls).not.toContain("release");
    be.failSave = false;
    expect(await useStore.getState().closeRoot()).toBe(true);
    expect(be.saved).toEqual([expect.objectContaining({ ratings: { "a.jpg": 7 } })]);
    expect(useStore.getState().root).toBeNull();
    expect(be.calls.indexOf("save")).toBeLessThan(be.calls.indexOf("release"));
  });

  it("waits for a write under way and for the change queued behind it, before letting go", async () => {
    let done!: () => void;
    be.slow = new Promise<void>((r) => (done = r));
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    // Its write starts and takes a while; a second change waits behind it; then Close.
    const first = flushAll();
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 8 } });
    const closing = useStore.getState().closeRoot();
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().root).toBe("/vol");
    done();
    await first;
    expect(await closing).toBe(true);
    expect(be.saved[be.saved.length - 1]).toMatchObject({ ratings: { "a.jpg": 8 } });
    expect(useStore.getState().root).toBeNull();
  });

  it("opening another one keeps this one open when its change can't be written", async () => {
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    be.failSave = true;
    await useStore.getState().openRoot("/other");
    expect(useStore.getState().root).toBe("/vol");
    expect(be.calls).not.toContain("claim /other");
    expect(toasts().some((t) => t.startsWith("Not saved: the library file. This library stays open"))).toBe(true);
  });
});

describe("a library changed on another device while it was open here", () => {
  beforeEach(() => {
    useStore.setState({ stale: false });
  });

  it("is flagged by the first refused save, not saved again, and closing, locking and reopening go through without it", async () => {
    be.failSave = true;
    be.failText = "the library was changed on another device since it was opened here";
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    await flushAll();
    expect(useStore.getState().stale).toBe(true);
    expect(toasts()).toEqual([]);
    const saves = () => be.calls.filter((c) => c === "save").length;
    expect(saves()).toBe(1);
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 8 } });
    expect(await flushAll()).toEqual([]);
    expect(saves()).toBe(1);
    // Open it again: closed without saving, and the same folder claimed again.
    await useStore.getState().reopenStale();
    expect(saves()).toBe(1);
    expect(be.calls.indexOf("release")).toBeGreaterThan(-1);
    expect(be.calls).toContain("claim /vol");
    expect(useStore.getState().stale).toBe(false);
  });

  it("closeRoot and lockVault don't wait on the save that can never be written", async () => {
    be.failSave = true;
    be.failText = "the library was changed on another device since it was opened here";
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    await flushAll();
    expect(await useStore.getState().closeRoot()).toBe(true);
    expect(useStore.getState().root).toBeNull();
    expect(useStore.getState().stale).toBe(false);
    useStore.setState({ root: "/vol", library: library(), vault: { exists: true, unlocked: true } as never, toasts: [] });
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    await flushAll();
    await useStore.getState().lockVault();
    expect(be.calls).toContain("lock");
    expect(useStore.getState().root).toBeNull();
  });
});

describe("opening a library made by a newer Quire", () => {
  it("says so on the start card, leaves nothing open and lets go of its hold", async () => {
    useStore.setState({ root: null, library: null, screen: "welcome" });
    be.loadError = "the library file was made by a newer Quire (version 9): update Quire to open it";
    await useStore.getState().openRoot("/new");
    const st = useStore.getState();
    expect(st.root).toBeNull();
    expect(st.openProblem).toBe("This library was last opened with a newer Quire: update Quire to open it.");
    expect(toasts()).toEqual([]);
    expect(be.calls).toContain("release");
    // Tried again: the message goes at once, whatever comes of it.
    be.loadError = "another problem";
    await useStore.getState().openRoot("/new");
    expect(useStore.getState().openProblem).toBeNull();
    expect(toasts()).toEqual(["Error: another problem"]);
  });
});

describe("locking the vault", () => {
  beforeEach(() => {
    useOnline.setState({ connected: { all: true, platforms: [] } });
    useStore.setState({ vault: { exists: true, unlocked: true } as never });
  });

  it("ends a kept connection in the library before it is written and locked", async () => {
    const disconnect = vi.fn(() => void be.calls.push("disconnect"));
    const real = useOnline.getState().disconnect;
    useOnline.setState({ disconnect });
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    await useStore.getState().lockVault();
    useOnline.setState({ disconnect: real });
    expect(be.calls.slice(0, 3)).toEqual(["disconnect", "save", "lock"]);
    expect(useStore.getState().root).toBeNull();
  });

  it("doesn't lock while a change can't be written; asked again, it locks without it, and says so", async () => {
    useStore.getState().setLibraryField({ ratings: { "a.jpg": 7 } });
    be.failSave = true;
    await useStore.getState().lockVault();
    expect(be.calls).not.toContain("lock");
    expect(useStore.getState().root).toBe("/vol");
    expect(toasts().some((t) => t.startsWith("Not locked yet: the library file couldn't be saved. Lock again"))).toBe(true);
    await useStore.getState().lockVault();
    expect(be.calls).toContain("lock");
    expect(useStore.getState().root).toBeNull();
    expect(toasts()).toContain("Vault locked. Not saved: the library file");
  });

  it("closing the library with its vault open ends a kept connection while the library is there to note it", async () => {
    const seen: (string | null)[] = [];
    const real = useOnline.getState().disconnect;
    useOnline.setState({ disconnect: () => void seen.push(useStore.getState().root) });
    await useStore.getState().closeRoot();
    useOnline.setState({ disconnect: real });
    expect(seen[0]).toBe("/vol");
  });
});

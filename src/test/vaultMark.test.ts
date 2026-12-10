import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const be = vi.hoisted(() => ({ calls: [] as string[], unmarked: 0, missing: 0 }));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      vaultStatus: async () => (be.calls.push("status"), { exists: true, unlocked: true, unmarked: be.unmarked }),
      loadLibrary: async () => ({ version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ids: {} }),
      scanUnsorted: async () => [],
      scanAll: async () => [],
      vaultUnsharded: async () => (be.calls.push("unsharded?"), false),
      vaultMark: async (n: number) => (be.calls.push(`mark ${n}`), { marked: n, missing: be.missing }),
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

/** A fresh app, as on a computer or on a phone or tablet. */
async function app(mobile = false) {
  vi.resetModules();
  vi.doMock("../lib/platform", async (original) => ({ ...(await original<typeof import("../lib/platform")>()), IS_MOBILE: mobile }));
  const { useStore } = await import("../store");
  const { useJobs } = await import("../lib/jobs");
  useStore.setState({ toasts: [], root: null, loading: null } as never);
  return { useStore, useJobs };
}

/** Everything opening started has had its turn. */
const settled = () => new Promise((r) => setTimeout(r, 20));
const marks = () => be.calls.filter((c) => c.startsWith("mark"));

afterAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  be.calls = [];
  be.unmarked = 0;
  be.missing = 0;
});

describe("the vault's encrypted files given their fingerprints", () => {
  it("starts once when some have none, quietly", async () => {
    const { useStore } = await app();
    be.unmarked = 7;
    await useStore.getState().openRoot("/vol");
    await vi.waitFor(() => expect(marks()).toEqual(["mark 7"]));
    expect(useStore.getState().toasts.map((t) => t.text)).toEqual(["0 unsorted items"]);
  });

  it("doesn't start twice for the same library in one run", async () => {
    const { useStore } = await app();
    be.unmarked = 7;
    await Promise.all([useStore.getState().openRoot("/vol"), useStore.getState().openRoot("/vol")]);
    await useStore.getState().openRoot("/vol");
    await settled();
    expect(marks()).toEqual(["mark 7"]);
  });

  it("doesn't start when every file has one", async () => {
    const { useStore } = await app();
    await useStore.getState().openRoot("/vol");
    await settled();
    expect(be.calls.filter((c) => c === "status")).toHaveLength(2);
    expect(marks()).toEqual([]);
  });

  it("doesn't start on a phone or tablet", async () => {
    const { useStore } = await app(true);
    be.unmarked = 7;
    await useStore.getState().openRoot("/vol");
    await settled();
    expect(be.calls).toContain("unsharded?");
    expect(marks()).toEqual([]);
  });

  it("waits for another vault job, and looks again the next time the library opens", async () => {
    const { useStore, useJobs } = await app();
    be.unmarked = 7;
    useJobs.setState({ jobs: [{ id: "j", source: "Vault" }] } as never);
    await useStore.getState().openRoot("/vol");
    await settled();
    expect(marks()).toEqual([]);
    useJobs.setState({ jobs: [] });
    await useStore.getState().openRoot("/vol");
    await vi.waitFor(() => expect(marks()).toEqual(["mark 7"]));
  });

  it("says when some are missing from the vault", async () => {
    const { useStore } = await app();
    be.unmarked = 7;
    be.missing = 2;
    await useStore.getState().openRoot("/vol");
    await vi.waitFor(() => expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ text: "2 encrypted files are missing from the vault: see Drive health", tone: "warn" })));
  });
});

describe("a read the vault refused as not its own file", () => {
  it("is said plainly", async () => {
    const { useStore } = await app();
    useStore.getState().toast("Error: 2f/2f9a.qv: fingerprint mismatch, swapped or damaged", "error");
    expect(useStore.getState().toasts[0].text).toBe("This encrypted file isn't the one the vault put here: it was swapped or damaged on the drive.");
  });
});

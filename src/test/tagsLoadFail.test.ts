import { describe, expect, it, vi } from "vitest";

const be = vi.hoisted(() => ({ fail: true as boolean, saved: [] as unknown[] }));
vi.mock("../lib/api", () => ({
  api: {
    loadTags: vi.fn(async () => {
      if (be.fail) throw new Error("the index is broken");
      return { version: 1, types: ["motives"], tags: { "a.jpg": ["motives/cat"] } };
    }),
    saveTags: vi.fn(async (_r: string, d: unknown) => void be.saved.push(d)),
    tagsIndexLoad: vi.fn(async () => null),
  },
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));

const { useTags } = await import("../tagsStore");
const { useStore } = await import("../store");
const { flushAll } = await import("../lib/pending");

describe("tags that cannot be loaded", () => {
  it("stay not loaded, are said once, and nothing empty is saved over the real ones", async () => {
    const toasts: string[] = [];
    useStore.setState({ root: "/vol", toast: (m: string) => void toasts.push(m) } as never);
    await useTags.getState().load();
    await useTags.getState().load();
    expect(useTags.getState().data).toBeNull();
    expect(useTags.getState().loaded).toBe(false);
    expect(toasts.filter((t) => t.startsWith("Could not load tags"))).toHaveLength(1);
    useTags.getState().save();
    await flushAll();
    expect(be.saved).toEqual([]);
    // Readable again: loaded as it is.
    be.fail = false;
    await useTags.getState().load();
    expect(useTags.getState().loaded).toBe(true);
    expect(useTags.getState().data!.tags["a.jpg"]).toEqual(["motives/cat"]);
  });
});

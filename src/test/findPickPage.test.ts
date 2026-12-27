import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FindItem } from "../plugins/find";

vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (async () => null) }),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useFind, pagesPicked } = await import("../findStore");
const { useFinders } = await import("../plugins/find");
const { useStore } = await import("../store");

const work = (pages = 200): FindItem => ({ id: "w1", title: "W", author: { id: "", name: "", account: "" }, url: null, thumb: "https://img.example.org/w.jpg", width: 1, height: 1, pages, kind: "pages", tags: [], date: null, adult: true, ai: false, likes: 0, views: 0 });
const entry = () => useFind.getState().baskets.p?.find((b) => b.id === "w1");
const chosen = () => useFind.getState().picks.some((p) => p.id === "w1");

beforeEach(() => {
  useStore.setState({ root: "/vol" } as never);
  useFinders.setState({ finders: { p: { pluginId: "p", albums: true } as never } });
  useFind.setState({ pluginId: "p", baskets: { p: [] }, basketsFor: "/vol", picks: [] } as never);
});

describe("picking pages while reading a work", () => {
  it("makes the first page picked the only one, adds the next, and has none left when the last is taken out", () => {
    expect(pagesPicked(undefined, 6)).toEqual([6]);
    expect(pagesPicked([6], 8)).toEqual([6, 8]);
    expect(pagesPicked([6, 8], 6)).toEqual([8]);
    expect(pagesPicked([8], 8)).toBeNull();
  });

  it("puts a work into the basket and chooses it; the last page taken out undoes both", () => {
    const f = useFind.getState();
    f.pickPage(work(), 6);
    expect(entry()).toMatchObject({ only: [6], picked: { into: true, chose: true } });
    expect(chosen()).toBe(true);
    f.pickPage(work(), 6);
    expect(entry()).toBeUndefined();
    expect(chosen()).toBe(false);
  });

  it("leaves a work that was in the basket there, chosen only if it was, and the whole work again", () => {
    const f = useFind.getState();
    f.toggleBasket(work());
    f.pickPage(work(), 3);
    f.pickPage(work(), 9);
    expect(entry()).toMatchObject({ only: [3, 9], picked: { into: false, chose: true } });
    f.pickPage(work(), 3);
    f.pickPage(work(), 9);
    expect(entry()).toBeDefined();
    expect(entry()?.only).toBeUndefined();
    expect(entry()?.picked).toBeUndefined();
    expect(chosen()).toBe(false);
    // Chosen before picking: still chosen after.
    f.togglePick(work());
    f.pickPage(work(), 1);
    f.pickPage(work(), 1);
    expect(chosen()).toBe(true);
  });

  it("doesn't take pages left out in the grid for pages picked: the first pick starts from that page", () => {
    const f = useFind.getState();
    f.setPages(work(5), [0, 1, 2, 4]);
    expect(entry()?.picked).toBeUndefined();
    f.pickPage(work(5), 2);
    expect(entry()).toMatchObject({ only: [2], picked: { into: false } });
    // Every page kept in the grid again: no longer pages picked.
    f.setPages(work(5), null);
    expect(entry()?.picked).toBeUndefined();
  });

  it("refuses a work when the basket is full, and keeps every work in it", () => {
    const toast = vi.fn();
    useStore.setState({ toast } as never);
    const full = Array.from({ length: 1000 }, (_, i) => ({ ...work(), id: `o${i}` }));
    useFind.setState({ baskets: { p: full } } as never);
    useFind.getState().pickPage(work(), 1);
    useFind.getState().toggleBasket(work());
    expect(useFind.getState().baskets.p).toHaveLength(1000);
    expect(entry()).toBeUndefined();
    expect(chosen()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(2);
  });
});

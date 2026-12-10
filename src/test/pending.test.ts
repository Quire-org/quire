import { describe, expect, it, vi } from "vitest";
import { cancelAll, clearStale, debounced, flushAll, isStale, sayFailedSaves, whenStale } from "../lib/pending";

describe("saves that wait a moment", () => {
  it("write once after the last change, for the library the change belonged to, and at once on flush", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const save = debounced("t1", 100, async (root) => void writes.push(root), "t1");
    save.schedule("/a");
    save.schedule("/a");
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(100);
    await Promise.resolve();
    expect(writes).toEqual(["/a"]);
    save.schedule("/b");
    await save.flush();
    expect(writes).toEqual(["/a", "/b"]);
    // Nothing waiting: a flush writes nothing.
    await save.flush();
    expect(writes).toEqual(["/a", "/b"]);
    vi.useRealTimers();
  });

  it("writes in order, never a later save before an earlier one still under way", async () => {
    const order: string[] = [];
    let release: (() => void) | null = null;
    const save = debounced("t2", 10, async (root) => {
      if (root === "/slow") await new Promise<void>((r) => (release = r));
      order.push(root);
    }, "t2");
    save.schedule("/slow");
    const first = save.flush();
    save.schedule("/fast");
    const second = save.flush();
    expect(order).toEqual([]);
    release!();
    await first;
    await second;
    expect(order).toEqual(["/slow", "/fast"]);
  });

  it("starts the first write at once on flush (what a job reads right after is written)", async () => {
    let written = false;
    const save = debounced("t3", 10, async () => void (written = true), "t3");
    save.schedule("/a");
    void save.flush();
    expect(written).toBe(true);
  });

  it("flushes every store's pending save together, and cancel drops them unwritten", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const a = debounced("fa", 50, async (root) => void writes.push(`a:${root}`), "fa");
    const b = debounced("fb", 50, async (root) => void writes.push(`b:${root}`), "fb");
    a.schedule("/x");
    b.schedule("/x");
    await flushAll();
    expect(writes.sort()).toEqual(["a:/x", "b:/x"]);
    a.schedule("/y");
    cancelAll();
    vi.advanceTimersByTime(100);
    await Promise.resolve();
    expect(writes).toHaveLength(2);
    vi.useRealTimers();
  });

  it("a write that fails is kept and tried again by the next flush, and flushAll names it", async () => {
    let fail = true;
    const writes: string[] = [];
    const save = debounced("t4", 10, async (root) => {
      if (fail) throw new Error("disk full");
      writes.push(root);
    }, "t4");
    save.schedule("/a");
    expect(await save.flush()).toBe(false);
    expect(await flushAll()).toContain("t4");
    fail = false;
    expect(await flushAll()).not.toContain("t4");
    expect(writes).toEqual(["/a"]);
    // Nothing waits now: nothing more is written.
    expect(await save.flush()).toBe(true);
    expect(writes).toEqual(["/a"]);
    cancelAll();
  });

  it("a change made while a write is under way is written after it, and a flush waits for both", async () => {
    const order: string[] = [];
    let release: (() => void) | null = null;
    let n = 0;
    const save = debounced("t5", 10, async (root) => {
      const k = ++n;
      if (k === 1) await new Promise<void>((r) => (release = r));
      order.push(`${root}#${k}`);
    }, "t5");
    save.schedule("/a");
    void save.flush();
    save.schedule("/a");
    const all = flushAll();
    release!();
    expect(await all).toEqual([]);
    expect(order).toEqual(["/a#1", "/a#2"]);
  });

  it("a failing save is said once, not at every retry, and again only after it worked in between", async () => {
    const said: string[] = [];
    sayFailedSaves((t) => said.push(t));
    let fail = true;
    const save = debounced("t6", 10, async () => {
      if (fail) throw new Error("disk full");
    }, "The Home");
    // Two saves of one document share their words: one toast for both.
    const other = debounced("t7", 10, async () => {
      if (fail) throw new Error("disk full");
    }, "The Home");
    save.schedule("/a");
    other.schedule("/a");
    await flushAll();
    expect(await flushAll()).toEqual(expect.arrayContaining(["t6", "t7"]));
    expect(said).toEqual(["The Home couldn't be saved: Error: disk full. It is tried again."]);
    fail = false;
    expect(await flushAll()).toEqual([]);
    fail = true;
    save.schedule("/a");
    expect(await save.flush()).toBe(false);
    expect(said).toHaveLength(2);
    cancelAll();
    sayFailedSaves(() => {});
  });
});

describe("a save refused because the library changed on another device", () => {
  it("sets the flag once, is not tried again or said again, and what closes isn't held back", async () => {
    clearStale();
    const said: string[] = [];
    sayFailedSaves((t) => said.push(t));
    const heard = vi.fn();
    whenStale(heard);
    const attempts: string[] = [];
    const a = debounced("sa", 10, async (root) => {
      attempts.push(`a:${root}`);
      throw new Error("the library was changed on another device since it was opened here");
    }, "Doc A");
    const b = debounced("sb", 10, async (root) => void attempts.push(`b:${root}`), "Doc B");
    a.schedule("/x");
    // Not kept for a retry: flushAll names nothing, so a close or a quit goes through.
    expect(await a.flush()).toBe(true);
    expect(isStale()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(said).toEqual([]);
    b.schedule("/x");
    a.schedule("/x");
    expect(await flushAll()).toEqual([]);
    expect(attempts).toEqual(["a:/x"]);
    expect(heard).toHaveBeenCalledTimes(1);
    // The next library starts fresh.
    clearStale();
    b.schedule("/y");
    await b.flush();
    expect(attempts).toEqual(["a:/x", "b:/y"]);
    whenStale(() => {});
    sayFailedSaves(() => {});
  });
});

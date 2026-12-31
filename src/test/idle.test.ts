import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const boards = vi.hoisted(() => ({ open: false }));
vi.mock("../scrapbook/boardWindow", () => ({ boardOpen: () => boards.open, closeBoardWindows: async () => {}, openBoardWindow: async () => {} }));

// First, as in main.tsx: its listeners are the window's first.
const { isCovered, lockPlace, uncover, whenShown } = await import("../lib/covered");
const heard = vi.fn();
for (const t of ["keydown", "paste"]) window.addEventListener(t, heard, true);

const { api } = await import("../lib/api");
const pending = await import("../lib/pending");
const { useStore } = await import("../store");
const { useJobs } = await import("../lib/jobs");
const { useLock } = await import("../mobile/lifecycle");
const { awaySetting, comeBack, goIdle, lockBehind, useIdle, watchAway } = await import("../idle");
const { useBurstPick } = await import("../burstsStore");
const { useScrapbook } = await import("../scrapbook/store");
const { ask } = await import("../components/Confirm");
const { IdleLock } = await import("../components/IdleLock");

const vault = { exists: true, unlocked: true, hasRecovery: true, plaintextFiles: 0, plaintextBytes: 0, encryptedFiles: 0, quickMethod: "touchid", quickRemembered: false };
const real = useStore.getState();
let unsaved: string[] = [];
pending.registerPending("test", { flush: async () => !unsaved.length, cancel: () => {} });

const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  unsaved = [];
  heard.mockClear();
  vi.spyOn(api, "vaultIdle").mockImplementation(async () => void calls.push("idle"));
  vi.spyOn(api, "vaultLock").mockImplementation(async () => void calls.push("lock"));
  vi.spyOn(api, "vaultStatus").mockResolvedValue(vault as never);
  vi.spyOn(api, "vaultUnlock").mockImplementation(async (_r, p) => {
    if (p !== "right") throw new Error("wrong passphrase");
    calls.push("unlock");
    return 0;
  });
  useJobs.setState({ jobs: [] });
  useStore.setState({ root: "/vol", vault, library: { version: 1, targets: [], ratings: {}, settings: {} }, toasts: [], vaultCode: null, vaultOpen: false, lockVault: real.lockVault } as never);
});
afterEach(() => {
  uncover();
  useIdle.setState({ on: false });
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const key = (at: EventTarget, k = "b") => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  at.dispatchEvent(e);
  return e;
};

describe("the vault idle", () => {
  it("covers all there is and all that comes, holds the keys, and gives it back as it was", async () => {
    const app = document.createElement("div");
    const field = document.createElement("input");
    app.append(field);
    const already = document.createElement("div");
    already.setAttribute("inert", "");
    document.body.append(app, already);
    field.focus();

    await goIdle();
    expect(calls).toEqual(["idle"]);
    expect(app.hasAttribute("inert")).toBe(true);
    const dialog = document.createElement("div");
    document.body.append(dialog);
    await Promise.resolve();
    expect(dialog.hasAttribute("inert")).toBe(true);
    expect(lockPlace().hasAttribute("inert")).toBe(false);

    // Outside the lock a key does nothing at all; in it, it types, and no screen hears it.
    expect(key(field).defaultPrevented).toBe(true);
    const pass = document.createElement("input");
    lockPlace().append(pass);
    expect(key(pass).defaultPrevented).toBe(false);
    pass.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    expect(heard).not.toHaveBeenCalled();
    pass.remove();

    await expect(comeBack("passphrase", "wrong")).rejects.toThrow("wrong passphrase");
    expect(isCovered()).toBe(true);
    await comeBack("passphrase", "right");
    expect(isCovered()).toBe(false);
    expect(app.hasAttribute("inert") || dialog.hasAttribute("inert")).toBe(false);
    expect(already.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(field);
    key(field);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("does nothing without an open vault", async () => {
    useStore.setState({ vault: { ...vault, unlocked: false } } as never);
    await goIdle();
    expect(isCovered()).toBe(false);
  });

  it("locks for good behind the cover, but not over what isn't saved, and loads again what failed", async () => {
    await goIdle();
    unsaved = ["test"];
    await lockBehind();
    expect(calls).toEqual(["idle"]);
    unsaved = [];
    await lockBehind();
    expect(calls).toEqual(["idle", "lock"]);
    const before = useLock.getState().generation;
    await comeBack("passphrase", "right");
    expect(useLock.getState().generation).toBe(before + 1);
    // Nothing is locked once the app shows.
    await lockBehind();
    expect(calls).toEqual(["idle", "lock", "unlock"]);
  });

  it("doesn't lock under an unlock begun meanwhile", async () => {
    await goIdle();
    const going = lockBehind();
    await comeBack("passphrase", "right");
    await going;
    expect(calls).toEqual(["idle", "unlock"]);
  });

  it("waits for the backend to know before it unlocks", async () => {
    let told = () => {};
    vi.spyOn(api, "vaultIdle").mockImplementation(() => new Promise<void>((r) => (told = () => (calls.push("idle"), r()))));
    void goIdle();
    const back = comeBack("passphrase", "right");
    await Promise.resolve();
    expect(calls).toEqual([]);
    told();
    await back;
    expect(calls).toEqual(["idle", "unlock"]);
  });

  it("doesn't let the page be loaded again from the lock's field", async () => {
    await goIdle();
    const pass = document.createElement("input");
    lockPlace().append(pass);
    const ctrlR = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true });
    pass.dispatchEvent(ctrlR);
    expect(ctrlR.defaultPrevented && key(pass, "F5").defaultPrevented).toBe(true);
    expect(key(pass, "r").defaultPrevented).toBe(false);
    pass.remove();
  });

  it("asks for a new passphrase after the recovery code", async () => {
    vi.spyOn(api, "vaultUnlockRecovery").mockResolvedValue(0);
    await goIdle();
    await comeBack("recovery", "CODE");
    expect(useStore.getState()).toMatchObject({ needsNewPassphrase: true, vaultOpen: true });
    // Come back by the passphrase after all: it isn't forgotten.
    await goIdle();
    await comeBack("passphrase", "right");
    expect(useStore.getState().needsNewPassphrase).toBe(false);
  });

  it("keeps what is said meanwhile to be read after", async () => {
    vi.useFakeTimers();
    await goIdle();
    useStore.getState().toast("Imported 3 files", "ok");
    vi.advanceTimersByTime(60_000);
    expect(useStore.getState().toasts.map((t) => t.text)).toContain("Imported 3 files");
    uncover();
    vi.advanceTimersByTime(60_000);
    expect(useStore.getState().toasts).toEqual([]);
    const now = vi.fn();
    whenShown(now);
    expect(now).toHaveBeenCalled();
  });

  it("shows how much runs, never what, and says when it doesn't open", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const job = { id: "j", title: "Editing beach.jpg", source: "Edit", done: 1, total: 4, items: [], started: 0, updated: 0, pausedFor: 0, paused: false, stopping: false, pause: () => {}, stop: () => {} };
    useJobs.setState({ jobs: [job] });
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(IdleLock)));
    expect(lockPlace().textContent).toBe("");
    await act(async () => goIdle());
    expect(lockPlace().textContent).toContain("1 activity still running · 25%");
    expect(lockPlace().textContent).not.toContain("beach");
    const input = lockPlace().querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "wrong");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      lockPlace().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r));
    });
    expect(lockPlace().querySelector('[role="alert"]')!.textContent).toContain("wrong passphrase");
    await act(async () => root.unmount());
  });
});

describe("with nobody there", () => {
  let stop = () => {};
  const set = (away: unknown) => useStore.setState({ library: { version: 1, targets: [], ratings: {}, settings: { away } } } as never);
  const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
  beforeEach(() => {
    vi.useFakeTimers();
    stop = watchAway();
  });
  afterEach(() => stop());

  it("stays open unless told otherwise", async () => {
    await minutes(30);
    expect(isCovered()).toBe(false);
    set({ do: "idle", after: 0 });
    expect(awaySetting()).toBeNull();
  });

  it("goes idle after the minutes set, said half a minute before, counted from the last key", async () => {
    set({ do: "idle", after: 10 });
    await minutes(9);
    key(document.body);
    await minutes(9.4);
    expect(useStore.getState().toasts).toEqual([]);
    await minutes(0.2);
    expect(useStore.getState().toasts.map((t) => t.text)).toEqual(["Nobody here? The vault goes idle in 30 seconds."]);
    // Someone after all: it goes, and the minutes start again.
    key(document.body);
    expect(useStore.getState().toasts).toEqual([]);
    await minutes(9.9);
    expect(isCovered()).toBe(false);
    await minutes(0.2);
    expect(isCovered()).toBe(true);
    expect(calls).toEqual(["idle"]);
  });

  it("takes only a pointer that moved for someone being there", async () => {
    set({ do: "idle", after: 10 });
    const move = (screenX: number) => window.dispatchEvent(Object.assign(new Event("pointermove"), { screenX, screenY: 5 }));
    move(1);
    await minutes(9);
    move(1);
    await minutes(1.1);
    expect(isCovered()).toBe(true);
    uncover();
    await minutes(9);
    move(2);
    await minutes(9);
    expect(isCovered()).toBe(false);
  });

  it("counts no time while a board is open in its own window, when boards are excluded", async () => {
    boards.open = true;
    set({ do: "idle", after: 10, exceptBoards: true });
    await minutes(30);
    expect(isCovered()).toBe(false);
    boards.open = false;
    await minutes(9);
    expect(isCovered()).toBe(false);
    await minutes(1.1);
    expect(isCovered()).toBe(true);
    uncover();
    // Not excluded: a board beside another app is nobody there.
    boards.open = true;
    set({ do: "idle", after: 10 });
    await minutes(10.1);
    expect(isCovered()).toBe(true);
    boards.open = false;
  });

  it("goes the moment the computer wakes, whatever wakes it", async () => {
    set({ do: "idle", after: 10 });
    await minutes(1);
    // Asleep: the clock goes on, the timers don't.
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    key(document.body);
    expect(isCovered()).toBe(true);
  });

  it("lets a video play through once", async () => {
    set({ do: "idle", after: 10 });
    const v = document.createElement("video");
    Object.defineProperties(v, { paused: { value: false, configurable: true }, duration: { value: 40 * 60 } });
    v.pause = () => {};
    document.body.append(v);
    await minutes(39);
    expect(isCovered()).toBe(false);
    await minutes(1.1);
    expect(isCovered()).toBe(true);
  });

  it("locks and closes, or goes idle when that would lose something", async () => {
    const lockVault = vi.fn(async () => useStore.setState({ root: null, vault: null }));
    useStore.setState({ lockVault } as never);
    set({ do: "lock", after: 1 });
    await minutes(1.1);
    expect(lockVault).toHaveBeenCalledTimes(1);
    expect(isCovered()).toBe(false);

    useStore.setState({ root: "/vol", vault } as never);
    unsaved = ["test"];
    await minutes(1.1);
    expect(lockVault).toHaveBeenCalledTimes(1);
    expect(isCovered()).toBe(true);
  });

  it("goes idle in place of closing over anything unfinished", async () => {
    const lockVault = vi.fn(async () => {});
    useStore.setState({ lockVault } as never);
    set({ do: "lock", after: 1 });
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    for (const [open, close] of [
      [() => useStore.setState({ importOpen: {} }), () => useStore.setState({ importOpen: null })],
      [() => useStore.setState({ editMode: true }), () => useStore.setState({ editMode: false })],
      [() => useScrapbook.setState({ studio: {} }), () => useScrapbook.setState({ studio: null })],
      [() => useBurstPick.setState({ burst: [] }), () => useBurstPick.setState({ burst: null })],
      [() => document.body.append(backdrop), () => backdrop.remove()],
    ]) {
      open();
      await minutes(1.1);
      expect(isCovered(), String(open)).toBe(true);
      close();
      uncover();
      useIdle.setState({ on: false });
    }
    expect(lockVault).not.toHaveBeenCalled();
  });
});

describe("a library closed", () => {
  it("takes what shows its pictures with it, and answers an open question no", async () => {
    useBurstPick.setState({ burst: [] });
    useScrapbook.setState({ studio: {} });
    const asked = ask({ title: "Sure?", message: "", confirm: "Yes" });
    useStore.setState({ root: null });
    expect(await asked).toBe(false);
    expect([useBurstPick.getState().burst, useScrapbook.getState().studio]).toEqual([null, null]);
  });
});

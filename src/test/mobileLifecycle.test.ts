import { beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];
const flushed = vi.fn<() => Promise<string[]>>(async () => (order.push("flush"), []));
const api = {
  iosFlushed: vi.fn(async () => void order.push("iosFlushed")),
  iosKeepAwake: vi.fn(async () => {}),
  vaultLock: vi.fn(async () => void order.push("vaultLock")),
  vaultStatus: vi.fn(async () => ({ exists: true, unlocked: true })),
};
vi.mock("../lib/api", async (original) => ({ ...(await original<typeof import("../lib/api")>()), api: { ...(await original<typeof import("../lib/api")>()).api, ...api } }));
vi.mock("../lib/pending", async (original) => ({ ...(await original<typeof import("../lib/pending")>()), flushAll: () => flushed() }));
vi.mock("../lib/stats", async (original) => ({ ...(await original<typeof import("../lib/stats")>()), statsClosing: () => void order.push("stats") }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { useStore } = await import("../store");
const { useJobs } = await import("../lib/jobs");
const { leaveScreen, lockNow, opened, returnToScreen, useLock } = await import("../mobile/lifecycle");

const toast = vi.fn();
beforeEach(() => {
  order.length = 0;
  vi.clearAllMocks();
  flushed.mockImplementation(async () => (order.push("flush"), []));
  useLock.setState({ locked: false, cameBack: false, generation: 0 });
  useStore.setState({ root: "/vol", vault: { exists: true, unlocked: true } as never, toast, slideshow: { playing: false, interval: 5, hideUi: true, hidByShow: false } } as never);
  useJobs.setState({ jobs: [] } as never);
});

describe("leaving the screen", () => {
  it("writes what waits, and only then lets the backend lock the vault", async () => {
    await leaveScreen();
    expect(order).toEqual(["stats", "flush", "iosFlushed"]);
    expect(useLock.getState().locked).toBe(true);
  });

  it("pauses a video and stops a slideshow and the screen being kept awake", async () => {
    const v = document.createElement("video");
    const pause = vi.spyOn(v, "pause").mockImplementation(() => {});
    document.body.appendChild(v);
    const toggle = vi.fn();
    useStore.setState({ slideshow: { playing: true, interval: 5, hideUi: true, hidByShow: false }, toggleSlideshow: toggle } as never);
    await leaveScreen();
    expect(pause).toHaveBeenCalled();
    expect(toggle).toHaveBeenCalled();
    expect(api.iosKeepAwake).toHaveBeenCalledWith(false);
    v.remove();
  });

  it("keeps a save that failed: said when the app is back, and written again once the vault is open", async () => {
    flushed.mockImplementationOnce(async () => ["tags"]);
    await leaveScreen();
    api.vaultStatus.mockResolvedValueOnce({ exists: true, unlocked: false });
    await returnToScreen();
    expect(toast).toHaveBeenCalledWith("Some changes weren't saved before the vault locked: saving them now", "warn");
    expect(useLock.getState()).toMatchObject({ locked: true, cameBack: true });
    order.length = 0;
    await opened();
    expect(order).toEqual(["flush"]);
    // Saved now: opening again writes nothing more.
    await opened();
    expect(order).toEqual(["flush"]);
  });
});

describe("coming back", () => {
  it("does not go on with the jobs when it can't tell whether the vault is open", async () => {
    const pause = vi.fn();
    useJobs.setState({ jobs: [{ id: "j", paused: false, pause }] } as never);
    await leaveScreen();
    pause.mockClear();
    api.vaultStatus.mockRejectedValueOnce(new Error("no answer"));
    await returnToScreen();
    expect(pause).not.toHaveBeenCalled();
    expect(useLock.getState().locked).toBe(true);
  });

  it("still goes on with a job after leaving twice before coming back", async () => {
    const pause = vi.fn((on: boolean) => useJobs.setState({ jobs: [{ id: "j", paused: on, pause }] } as never));
    useJobs.setState({ jobs: [{ id: "j", paused: false, pause }] } as never);
    await leaveScreen();
    await leaveScreen();
    pause.mockClear();
    await returnToScreen();
    expect(pause).toHaveBeenCalledWith(false);
  });

  it("counts each unlock, for what failed to load while it was locked", async () => {
    await opened();
    await opened();
    expect(useLock.getState().generation).toBe(2);
  });
});

describe("Lock now", () => {
  it("is the same as leaving, then the lock", async () => {
    await lockNow();
    expect(order).toEqual(["stats", "flush", "vaultLock"]);
    expect(useLock.getState().locked).toBe(true);
  });
});

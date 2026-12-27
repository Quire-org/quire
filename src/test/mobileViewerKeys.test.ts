import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/platform", async (original) => ({ ...(await original<typeof import("../lib/platform")>()), IS_MOBILE: true, HOME_DEVICE: "phone" }));
vi.mock("../lib/api", async (original) => ({
  ...(await original<typeof import("../lib/api")>()),
  api: new Proxy({} as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (async () => null) }),
  setCurrentRoot: () => {},
  mediaUrl: (i: { primary: string }) => `media:${i.primary}`,
  thumbUrl: (_r: string, i: { primary: string }) => `thumb:${i.primary}`,
  canThumb: () => true,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
for (const name of ["ResizeObserver", "IntersectionObserver"])
  (globalThis as Record<string, unknown>)[name] = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
Object.assign(HTMLMediaElement.prototype, { pause: () => {}, load: () => {}, play: async () => {} });

const { useStore } = await import("../store");
const { useLock } = await import("../mobile/lifecycle");
const { MobileViewer } = await import("../mobile/Viewer");
const { pickFolder } = await import("../lib/api");

const pic = { key: "a.jpg", primary: "/vol/a.jpg", files: ["/vol/a.jpg"], name: "a.jpg", kind: "image", dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false } as never;
const key = (k: string) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));

describe("a tablet's keyboard in the viewer", () => {
  let root: Root;
  const trash = vi.fn(async () => {});
  const move = vi.fn(async () => {});
  const close = vi.fn();
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    trash.mockClear();
    move.mockClear();
    close.mockClear();
    useLock.setState({ locked: false });
    useStore.setState({
      root: "/vol",
      screen: "viewer",
      queue: [pic],
      index: 0,
      source: { kind: "browse" },
      library: { version: 1, targets: [{ id: "t1", name: "Cats", path: "/vol/cats", hotkey: "c" }], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} },
      trashCurrent: trash,
      moveCurrent: move,
      closeViewer: close,
    } as never);
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(createElement(MobileViewer)));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    useLock.setState({ locked: false });
  });

  it("files, trashes and closes with nothing over the picture", async () => {
    await key("c");
    await key("Backspace");
    await key("Escape");
    expect(move).toHaveBeenCalledWith("t1");
    expect(trash).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("leaves the picture alone under Settings, a dialog or the lock", async () => {
    // Settings on a phone or tablet marks itself as lying over the screen.
    const over = document.body.appendChild(document.createElement("div"));
    over.className = "settings-screen";
    over.setAttribute("data-layer", "");
    await key("c");
    await key("Backspace");
    await key("Escape");
    over.remove();
    await act(async () => useLock.setState({ locked: true }));
    await key("c");
    await key("Backspace");
    await key("5");
    expect(move).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

describe("choosing a folder on a phone", () => {
  it("is refused: the phone's picker would take the library's own folder's place", async () => {
    await expect(pickFolder("Choose where to write the copies")).rejects.toThrow("computer only");
  });
});

import { createElement, createRef } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/platform", async (original) => ({ ...(await original<typeof import("../lib/platform")>()), IS_MOBILE: true, HOME_DEVICE: "phone" }));
vi.mock("../lib/api", async (original) => ({
  ...(await original<typeof import("../lib/api")>()),
  mediaUrl: (i: { primary: string }) => `media:${i.primary}`,
  thumbUrl: (_r: string, i: { primary: string }) => `thumb:${i.primary}`,
  canThumb: () => true,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
for (const name of ["ResizeObserver", "IntersectionObserver"])
  (globalThis as Record<string, unknown>)[name] = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

// jsdom has no media playback.
Object.assign(HTMLMediaElement.prototype, { pause: () => {}, load: () => {}, play: async () => {} });

const { api } = await import("../lib/api");
const { useStore } = await import("../store");
const { MediaStage } = await import("../components/MediaStage");
const { useLock } = await import("../mobile/lifecycle");
const { stretched } = await import("../components/FitImage");

const item = (kind: string) => ({ key: "a", primary: "/vol/a.jpg", files: ["/vol/a.jpg"], name: "a.jpg", kind, dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false }) as never;
const mount = async (el: ReturnType<typeof createElement>) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { root, host };
};

describe("the viewer's picture and video", () => {
  it("a picture that failed while the vault was locked is asked for again once it is open", async () => {
    useStore.setState({ root: "/vol" } as never);
    const { root, host } = await mount(createElement(MediaStage, { item: item("image"), videoRef: createRef<HTMLVideoElement | null>() }));
    // A screen-sized copy first; when that can't be had, the original; when that can't either, nothing to show.
    const img = () => host.querySelector("img.stage-media") as HTMLImageElement;
    expect(img().getAttribute("src")).toBe("thumb:/vol/a.jpg");
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(img().getAttribute("src")).toBe("media:/vol/a.jpg");
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(host.textContent).toContain("Cannot display");
    await act(async () => useLock.setState((l) => ({ generation: l.generation + 1 })));
    expect(host.textContent).not.toContain("Cannot display");
    expect(img().getAttribute("src")).toBe("thumb:/vol/a.jpg");
    root.unmount();
  });

  it("keeps to the screen-sized copy as the reader rests on it, and reads the original once zoomed", async () => {
    vi.useFakeTimers();
    const decode = vi.fn(async () => {});
    Object.assign(HTMLImageElement.prototype, { decode });
    useStore.setState({ root: "/vol", zoom: { ...useStore.getState().zoom, level: 0 } } as never);
    const { root, host } = await mount(createElement(MediaStage, { item: item("image"), videoRef: createRef<HTMLVideoElement | null>() }));
    const img = () => host.querySelector("img.stage-media") as HTMLImageElement;
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(decode).not.toHaveBeenCalled();
    expect(img().getAttribute("src")).toBe("thumb:/vol/a.jpg");
    await act(async () => useStore.setState({ zoom: { ...useStore.getState().zoom, level: 2 } }));
    expect(decode).toHaveBeenCalledTimes(1);
    expect(img().getAttribute("src")).toBe("media:/vol/a.jpg");
    await act(async () => useStore.setState({ zoom: { ...useStore.getState().zoom, level: 0 } }));
    root.unmount();
    vi.useRealTimers();
  });

  it("counts a copy as stretched only when the screen shows it noticeably bigger than it is", () => {
    // 2048 across shown 932 points wide on a 3x screen: 2796 pixels, soft.
    expect(stretched({ width: 932 }, { w: 2048, h: 1365 }, 3)).toBe(true);
    // The same copy upright, 2097 pixels across: close enough.
    expect(stretched({ width: 699 }, { w: 2048, h: 2730 }, 3)).toBe(false);
    expect(stretched(null, { w: 2048, h: 1365 }, 3)).toBe(false);
    expect(stretched({ width: 932 }, null, 3)).toBe(false);
  });

  it("a video that failed plays again once it is open", async () => {
    useStore.setState({ root: "/vol" } as never);
    const { root, host } = await mount(createElement(MediaStage, { item: item("video"), videoRef: createRef<HTMLVideoElement | null>() }));
    await act(async () => void host.querySelector("video")!.dispatchEvent(new Event("error")));
    expect(host.textContent).toContain("Cannot display");
    await act(async () => useLock.setState((l) => ({ generation: l.generation + 1 })));
    expect(host.querySelector("video")).not.toBeNull();
    root.unmount();
  });

  it("an encrypted picture or video that can't be loaded says what is wrong with its file, asked once", async () => {
    useStore.setState({ root: "/vol" } as never);
    const said = "This encrypted file isn't the one the vault put here: it was swapped or damaged on the drive.";
    const asked = vi.spyOn(api, "vaultProblem").mockResolvedValue(said);
    const encrypted = (kind: string) => ({ ...(item(kind) as object), vaultId: "v1" }) as never;
    const picture = await mount(createElement(MediaStage, { item: encrypted("image"), videoRef: createRef<HTMLVideoElement | null>() }));
    const img = () => picture.host.querySelector("img.stage-media") as HTMLImageElement;
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(asked).not.toHaveBeenCalled();
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(picture.host.textContent).toContain(said);
    expect(picture.host.textContent).not.toContain("cannot decode");
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledWith("/vol", "/vol/a.jpg");
    picture.root.unmount();

    const video = await mount(createElement(MediaStage, { item: encrypted("video"), videoRef: createRef<HTMLVideoElement | null>() }));
    await act(async () => void video.host.querySelector("video")!.dispatchEvent(new Event("error")));
    expect(video.host.textContent).toContain(said);
    expect(asked).toHaveBeenCalledTimes(2);
    video.root.unmount();
    asked.mockRestore();
  });

  it("keeps the webview's reason when nothing is wrong with the file, the file isn't encrypted, or the backend can't say", async () => {
    useStore.setState({ root: "/vol" } as never);
    const asked = vi.spyOn(api, "vaultProblem").mockResolvedValue(null);
    const fail = async (it: never) => {
      const { root, host } = await mount(createElement(MediaStage, { item: it, videoRef: createRef<HTMLVideoElement | null>() }));
      await act(async () => void host.querySelector("video")!.dispatchEvent(new Event("error")));
      const text = host.textContent;
      root.unmount();
      return text;
    };
    const encrypted = { ...(item("video") as object), vaultId: "v1" } as never;
    expect(await fail(encrypted)).toContain("The webview cannot play this video codec.");
    expect(await fail(item("video"))).toContain("The webview cannot play this video codec.");
    expect(asked).toHaveBeenCalledTimes(1);
    asked.mockRejectedValue(new Error("Command vault_problem not found"));
    expect(await fail(encrypted)).toContain("The webview cannot play this video codec.");
    asked.mockRestore();
  });
});

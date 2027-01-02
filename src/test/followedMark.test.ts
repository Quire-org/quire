// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (async () => null) }),
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useFinders, finder } = await import("../plugins/find");
const { useOnline } = await import("../lib/online");
const { FollowedMark } = await import("../components/FollowedMark");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Following, by an artist's name", () => {
  let root: Root;
  let host: HTMLElement;
  const show = (props: { artistId: string; followed?: boolean }) => act(async () => root.render(createElement(FollowedMark, { pluginId: "a", name: "Ann", ...props })));
  beforeEach(() => {
    useFinders.setState({ finders: { a: { pluginId: "a", platform: "a", name: "A", follows: true } } } as never);
    useOnline.setState({ settings: { ask: false, each: false, keep: false }, connected: { all: false, platforms: [] } });
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
  });

  it("goes by what came with the work, asking nothing more", async () => {
    const artist = vi.spyOn(finder, "artist");
    await show({ artistId: "1", followed: true });
    expect(host.textContent).toContain("Following");
    await show({ artistId: "2", followed: false });
    expect(host.textContent).toBe("");
    expect(artist).not.toHaveBeenCalled();
  });

  it("asks the platform when the work didn't say, and an answer for the last artist isn't shown by the next", async () => {
    const answers: Record<string, (followed: boolean) => void> = {};
    vi.spyOn(finder, "artist").mockImplementation((_, a) => new Promise((r) => (answers[a.id!] = (followed) => r({ followed } as never))));
    await show({ artistId: "1" });
    await show({ artistId: "2" });
    await act(async () => answers["1"](true));
    expect(host.textContent).toBe("");
    await act(async () => answers["2"](true));
    expect(host.textContent).toContain("Following");
  });

  it("asks nothing before Connect, nor where artists can't be followed", async () => {
    const artist = vi.spyOn(finder, "artist").mockResolvedValue({ followed: true } as never);
    useOnline.setState({ settings: { ask: true, each: false, keep: false } });
    await show({ artistId: "1" });
    useOnline.setState({ settings: { ask: false, each: false, keep: false } });
    useFinders.setState({ finders: { a: { pluginId: "a", platform: "a", name: "A", follows: false } } } as never);
    await show({ artistId: "2" });
    expect(artist).not.toHaveBeenCalled();
    expect(host.textContent).toBe("");
  });
});

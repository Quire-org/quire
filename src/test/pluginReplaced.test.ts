import { beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const be = vi.hoisted(() => ({ replaces: null as string | null, calls: [] as [string, unknown][] }));
const manifest = { id: "ann", name: "Ann", version: "1.0.0", permissions: ["storage"], settings: [] };
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      pluginInspect: async () => ({ manifest, kind: "github", location: "https://github.com/ann/b", commit: "c1", replaces: be.replaces }),
      pluginInstall: async (source: string, found: { commit: string }, drop: boolean) => (be.calls.push(["install", [source, found.commit, drop]]), manifest),
      pluginLibraryForget: async (id: string) => void be.calls.push(["forget", id]),
      pluginList: async () => [],
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  pickFolder: async () => null,
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { useStore } = await import("../store");
const { usePlugins } = await import("../plugins/store");
const { PluginsDialog } = await import("../screens/PluginsDialog");

const button = (text: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === text)!;

async function add(untick: boolean) {
  usePlugins.setState({ list: [{ id: "ann", manifest, dir: "", state: { enabled: true, allowVault: true, granted: ["storage"], source: "https://github.com/ann/a", installedAt: 0 } }] } as never);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(PluginsDialog)));
  const input = document.querySelector<HTMLInputElement>(".plugin-add input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://github.com/ann/b");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Add").click());
  const text = document.body.textContent ?? "";
  if (untick) await act(async () => Array.from(document.querySelectorAll("label")).find((l) => l.textContent?.includes("Give it that one's"))!.querySelector("input")!.click());
  await act(async () => button("Install").click());
  await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
  act(() => root.unmount());
  host.remove();
  return text;
}

beforeEach(() => {
  be.calls = [];
  useStore.setState({ root: "/vol", toast: () => {} } as never);
});

it("a plugin in place of one from elsewhere says so, and has what that one kept only when it is left ticked", async () => {
  be.replaces = "https://github.com/ann/a";
  expect(await add(false)).toContain("It takes the place of the one from https://github.com/ann/a");
  expect(be.calls).toEqual([["install", ["https://github.com/ann/b", "c1", false]]]);
  be.calls = [];
  await add(true);
  expect(be.calls).toEqual([["install", ["https://github.com/ann/b", "c1", true]], ["forget", "ann"]]);
});

it("the same one again asks nothing of its data", async () => {
  be.replaces = null;
  expect(await add(false)).not.toContain("takes the place");
});

import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const plan = {
  mount: "/Volumes/CARD",
  fileSystem: "exfat",
  totalBytes: 64e9,
  freeBytes: 60e9,
  wholeRefused: null as string | null,
  keepVaultRefused: null as string | null,
  goneFiles: 3,
  goneBytes: 2e6,
  goneTop: [".Spotlight-V100", ".fseventsd", "._x.jpg"],
  goneMore: 0,
  keptTop: [".quire.json", ".vault"],
  journaled: false,
};
const be = vi.hoisted(() => ({ calls: [] as string[], plan: null as unknown, wiped: [] as unknown[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) => async (...args: unknown[]) => {
      be.calls.push(k);
      if (k === "wipePlan") return be.plan;
      if (k === "wipeDrive") {
        be.wiped.push(args);
        return { mount: "/Volumes/CARD", deleted: 3, written: 60e9, stopped: false, left: [] };
      }
      return null;
    },
  }),
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null) }));

const { useStore } = await import("../store");
const { WipeSection } = await import("../screens/DriveWipe");

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const button = (text: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement | undefined;
const type = (el: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
async function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(WipeSection, { root: "/Volumes/CARD" })));
  await act(settle);
  return root;
}

describe("wiping the library's drive", () => {
  it("offers nothing for a folder on a drive", async () => {
    const no = "The library is a folder on this drive, not the whole drive";
    be.plan = { ...plan, wholeRefused: no, keepVaultRefused: no };
    const root = await mount();
    expect(document.body.textContent).not.toContain("Before you give it away");
    root.unmount();
  });

  it("sends to the vault while some of the library isn't in it yet", async () => {
    be.plan = { ...plan, keepVaultRefused: "2 files of the library aren't in the vault yet: encrypt them first (Vault, Encrypt new files)" };
    const root = await mount();
    expect(button("Wipe all but the vault")).toBeUndefined();
    expect(button("Open the vault")).toBeDefined();
    expect(button("Wipe the whole drive")!.disabled).toBe(false);
    root.unmount();
  });

  it("asks for the word, closes the library and locks the vault first, then opens it again", async () => {
    be.plan = plan;
    be.calls.length = 0;
    be.wiped.length = 0;
    const toast = vi.fn();
    useStore.setState({ root: "/Volumes/CARD", toast } as never);
    const root = await mount();
    await act(async () => button("Wipe all but the vault…")!.click());
    const go = Array.from(document.querySelectorAll<HTMLButtonElement>(".wipe-confirm button")).find((b) => b.textContent === "Wipe all but the vault")!;
    expect(go.disabled).toBe(true);
    expect(document.body.textContent).toContain("Stays: .quire.json, .vault");
    await act(async () => type(document.querySelector<HTMLInputElement>(".wipe-confirm input")!, "Wipe"));
    expect(go.disabled).toBe(false);
    await act(async () => go.click());
    await act(settle);
    expect(be.wiped).toEqual([["/Volumes/CARD", false, "SD CARD"]]);
    expect(be.calls.indexOf("libraryRelease")).toBeLessThan(be.calls.indexOf("vaultLock"));
    expect(be.calls.indexOf("vaultLock")).toBeLessThan(be.calls.indexOf("wipeDrive"));
    // Its library open again afterwards.
    expect(be.calls.lastIndexOf("libraryClaim")).toBeGreaterThan(be.calls.indexOf("wipeDrive"));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("Wiped all but the vault: 3 files deleted"), "ok");
    root.unmount();
  });
});

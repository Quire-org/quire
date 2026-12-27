import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/platform", async (original) => ({ ...(await original<typeof import("../lib/platform")>()), IS_MOBILE: true, HOME_DEVICE: "phone" }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { api } = await import("../lib/api");
const { useStore } = await import("../store");
const { useLock, returnToScreen } = await import("../mobile/lifecycle");
const { MobileLock } = await import("../mobile/Lock");
const { VaultUnlock } = await import("../screens/VaultUnlock");
const { ProofPicker, useProof } = await import("../components/VaultProof");

const status = (over: object) => ({ exists: true, unlocked: false, hasRecovery: true, plaintextFiles: 0, plaintextBytes: 0, encryptedFiles: 0, quickMethod: "faceid", quickRemembered: false, ...over }) as never;
const mount = async (el: ReturnType<typeof createElement>) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { root, host };
};

describe("the phone's lock", () => {
  it("goes up at once on coming back, and the cover comes off only once it is drawn", async () => {
    const order: string[] = [];
    vi.spyOn(api, "vaultStatus").mockImplementation(async () => (order.push("status"), status({})));
    vi.spyOn(api, "iosUncover").mockImplementation(async () => void order.push("uncover"));
    useStore.setState({ root: "/vol", vault: status({ unlocked: true }) } as never);
    useLock.setState({ locked: false, cameBack: false });
    const back = returnToScreen();
    // Before anything is asked of the backend.
    expect(useLock.getState().locked).toBe(true);
    await back;
    expect(order).toEqual(["uncover", "status"]);
    expect(useLock.getState()).toMatchObject({ locked: true, cameBack: true });
    vi.restoreAllMocks();
  });

  it("takes the keys when Face ID isn't offered, opens with the recovery code, and says wrong tries", async () => {
    useStore.setState({ root: "/vol", vault: status({}), toasts: [] } as never);
    useLock.setState({ locked: true, cameBack: false });
    const recovery = vi.spyOn(api, "vaultUnlockRecovery").mockResolvedValue(2);
    vi.spyOn(api, "vaultStatus").mockResolvedValue(status({ unlocked: true }));
    const { root, host } = await mount(createElement(MobileLock));
    const lock = host.querySelector(".m-lock")!;
    // A layer: what lies behind leaves the keys alone.
    expect(lock.hasAttribute("data-layer")).toBe(true);
    expect(document.activeElement).toBe(host.querySelector("input"));
    const useCode = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("recovery code"))!;
    await act(async () => useCode.click());
    const input = host.querySelector("input") as HTMLInputElement;
    expect(input.placeholder).toBe("Recovery code");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ABCD-EFGH");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(recovery).toHaveBeenCalledWith("/vol", "ABCD-EFGH");
    // Open, and on to a new passphrase.
    expect(useLock.getState().locked).toBe(false);
    expect(useStore.getState()).toMatchObject({ needsNewPassphrase: true, vaultOpen: true });
    expect(JSON.stringify(useStore.getState().toasts)).toContain("2 wrong tries on this device since the last unlock");
    root.unmount();
    vi.restoreAllMocks();
  });
});

describe("unlocking as a library opens on the phone", () => {
  it("asks for Face ID at once when the vault is remembered, with no keyboard raised", async () => {
    const quick = vi.spyOn(api, "vaultUnlockQuick").mockImplementation(() => new Promise(() => {}));
    useStore.setState({ root: null, pendingRoot: "/vol", vault: status({ quickRemembered: true }) } as never);
    const { root } = await mount(createElement(VaultUnlock));
    expect(quick).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.tagName).not.toBe("INPUT");
    root.unmount();
    vi.restoreAllMocks();
  });
});

describe("showing it's you before the passphrase changes", () => {
  it("offers Face ID only where it alone can show it", async () => {
    const Picker = ({ proves }: { proves: boolean }) => createElement(ProofPicker, { p: useProof(status({ unlocked: true, quickRemembered: true, quickProves: proves })) });
    const { root, host } = await mount(createElement(Picker, { proves: false }));
    expect(host.textContent).not.toContain("Face ID");
    await act(async () => root.render(createElement(Picker, { proves: true })));
    expect(host.textContent).toContain("Face ID");
    root.unmount();
  });
});

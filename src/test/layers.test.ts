import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { dialogOpen, isEnter, VIEWER_KEYS } from "../lib/hotkeys";
import { exactTag, enterPicks } from "../lib/tagPick";
import { pushLayer } from "../components/layers";

vi.mock("../lib/sounds", () => ({ useOpenSound: () => {}, cue: () => {} }));
const { Modal } = await import("../components/Modal");
const { ContextMenu } = await import("../components/ContextMenu");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => (document.body.innerHTML = ""));

describe("layers open over the screen", () => {
  it("the topmost one is the last opened, and the one below is top again when it goes", () => {
    const a = pushLayer();
    const b = pushLayer();
    expect([a.isTop(), b.isTop()]).toEqual([false, true]);
    b.remove();
    expect(a.isTop()).toBe(true);
    a.remove();
  });

  it("Esc closes the menu opened inside a dialog first, then the dialog", async () => {
    const closeModal = vi.fn();
    const closeMenu = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    // The dialog's listener is added first, the menu's after: the order that used to lose Esc.
    await act(async () => root.render(createElement(Modal, { title: "T", onClose: closeModal, children: null })));
    await act(async () => root.render(createElement(Modal, { title: "T", onClose: closeModal, children: createElement(ContextMenu, { at: { x: 1, y: 1 }, items: [], onClose: closeMenu }) })));
    const esc = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await act(async () => void esc());
    expect(closeMenu).toHaveBeenCalledTimes(1);
    expect(closeModal).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(Modal, { title: "T", onClose: closeModal, children: null })));
    await act(async () => void esc());
    expect(closeModal).toHaveBeenCalledTimes(1);
    root.unmount();
  });

  it("a dialog gives focus back to what had it, and Tab stays inside", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Modal, { title: "T", onClose: () => {}, children: [createElement("button", { id: "one", key: 1 }, "1"), createElement("button", { id: "two", key: 2 }, "2")] })));
    const last = document.querySelector<HTMLElement>("#two")!;
    last.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => void window.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(true);
    // The header's close button comes first.
    expect(document.activeElement).toBe(document.querySelector(".modal-head button"));
    await act(async () => root.unmount());
    expect(document.activeElement).toBe(opener);
  });
});

describe("dialogOpen", () => {
  it("sees the panels that mark themselves, and the check panel in Find", () => {
    expect(dialogOpen()).toBe(false);
    for (const html of ['<div data-layer></div>', '<div class="find-check-pop"></div>', '<div class="modal-backdrop"></div>']) {
      document.body.innerHTML = html;
      expect(dialogOpen(), html).toBe(true);
    }
  });

  it("leaves out the layer that asks, but not what is open over it", () => {
    document.body.innerHTML = '<div id="own" data-layer><div class="pop"></div></div>';
    const own = document.getElementById("own");
    expect(dialogOpen(own)).toBe(true);
    own!.innerHTML = "";
    expect(dialogOpen(own)).toBe(false);
    expect(dialogOpen()).toBe(true);
  });
});

describe("Enter in a text field", () => {
  it("is not Enter while an IME conversion is being confirmed", () => {
    expect(isEnter({ key: "Enter" })).toBe(true);
    expect(isEnter({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(false);
    expect(isEnter({ key: "Enter", isComposing: true })).toBe(false);
    expect(isEnter({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(isEnter({ key: "a" })).toBe(false);
  });
});

describe("the viewer's keys in Help", () => {
  it("lists L, K and ?", () => {
    const keys = VIEWER_KEYS.flatMap((k) => k.keys);
    for (const k of ["L", "K", "?"]) expect(keys).toContain(k);
  });
});

describe("the tag Enter takes", () => {
  const all = ["animal/cat", "animal/catalog", "animal/caterpillar", "place/cat", ...Array.from({ length: 10 }, (_, i) => `a/cat${i}`)].sort();
  it("is the exact match, found in the whole list and not only the eight shown", () => {
    const shown = all.filter((id) => id.includes("cat")).slice(0, 8);
    expect(shown).not.toContain("place/cat");
    expect(enterPicks(all, shown, "place/cat")).toBe("place/cat");
    expect(enterPicks(all, shown, "Cat")).toBe("animal/cat");
    expect(exactTag(all, "cat", "place")).toBe("place/cat");
  });
  it("is the top entry when nothing is named so, and nothing for an empty box", () => {
    expect(enterPicks(all, ["animal/catalog"], "catal")).toBe("animal/catalog");
    expect(exactTag(all, "  ")).toBeNull();
    expect(enterPicks(all, [], "zzz")).toBeNull();
  });
});

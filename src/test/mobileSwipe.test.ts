import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/platform", async (original) => ({ ...(await original<typeof import("../lib/platform")>()), IS_MOBILE: true, HOME_DEVICE: "phone" }));
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (async () => null) }),
  setCurrentRoot: () => {},
  mediaUrl: (i: { primary: string }) => `media:${i.primary}`,
  thumbUrl: (_r: string, i: { primary: string }) => `thumb:${i.primary}`,
  faceUrl: () => "face:",
  canThumb: () => true,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));
for (const name of ["ResizeObserver", "IntersectionObserver"])
  (globalThis as Record<string, unknown>)[name] = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
HTMLCanvasElement.prototype.getContext = (() => null) as never;

const { useStore } = await import("../store");
const { usePeople } = await import("../peopleStore");
const { SwipeDeck } = await import("../mobile/SwipeDeck");
const { useLock } = await import("../mobile/lifecycle");
const { MobilePeople } = await import("../mobile/People");

const pic = (key: string) => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], name: key, kind: "image", dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false }) as never;
const mount = async (el: ReturnType<typeof createElement>) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return root;
};
const tap = (label: string) => act(async () => (document.body.querySelector(`.swipe-deck button[aria-label="${label}"]`) as HTMLButtonElement).click());
const drag = async (by: number) => {
  const card = document.body.querySelector(".swipe-card:not(.next):not(.off)") as HTMLElement;
  const fire = (type: string, x: number) => act(async () => void card.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 })));
  await fire("pointerdown", 100);
  await fire("pointermove", 100 + by);
  await fire("pointerup", 100 + by);
};

describe("suggestions swiped on a phone", () => {
  it("right is a yes, left a no, a little way neither; the last answer is taken back", async () => {
    useStore.setState({ root: "/vol" } as never);
    const said: [string, boolean][] = [];
    const undone: [string, boolean][] = [];
    const cards = ["a", "b", "c"].map((id) => ({ id, item: pic(`${id}.jpg`), caption: `Is this ${id}?` }));
    const close = vi.fn();
    const root = await mount(createElement(SwipeDeck, { title: "Rin", cards, onAnswer: (id, yes) => void said.push([id, yes]), onUndo: (id, yes) => void undone.push([id, yes]), onClose: close }));
    const count = () => document.body.querySelector(".swipe-head .mono")?.textContent;
    expect(count()).toBe("1 of 3");
    await drag(30);
    expect(said).toEqual([]);
    // A tap on the picture puts away what lies over it, another brings it back; neither is an answer.
    const bare = () => document.body.querySelector(".swipe-deck")!.classList.contains("bare");
    await drag(0);
    expect(bare()).toBe(true);
    await drag(2);
    expect(bare()).toBe(false);
    expect(said).toEqual([]);
    await drag(140);
    expect(said).toEqual([["a", true]]);
    await drag(-140);
    expect(said).toEqual([["a", true], ["b", false]]);
    expect(count()).toBe("3 of 3");
    // The no to b taken back: b is asked again.
    await tap("Undo");
    expect(undone).toEqual([["b", false]]);
    expect(count()).toBe("2 of 3");
    await tap("Yes");
    await tap("No");
    expect(said.slice(2)).toEqual([["b", true], ["c", false]]);
    expect(document.body.querySelector(".swipe-done")?.textContent).toContain("That was all of them");
    await tap("Close");
    expect(close).toHaveBeenCalled();
    root.unmount();
  });

  it("a held key, or a second finger, is not a second answer", async () => {
    useStore.setState({ root: "/vol" } as never);
    const said: [string, boolean][] = [];
    const cards = ["a", "b", "c"].map((id) => ({ id, item: pic(`${id}.jpg`), caption: `Is this ${id}?` }));
    const root = await mount(createElement(SwipeDeck, { title: "Rin", cards, onAnswer: (id, yes) => void said.push([id, yes]), onUndo: () => {}, onClose: () => {} }));
    const key = (repeat: boolean) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", repeat, bubbles: true })));
    await key(false);
    await key(true);
    await key(true);
    expect(said).toEqual([["a", true]]);
    // The next key is for the next card, which the listener bound once still finds.
    await key(false);
    expect(said).toEqual([["a", true], ["b", true]]);
    // A second finger down while the first drags is ignored: lifting it does not answer.
    const card = document.body.querySelector(".swipe-card:not(.next):not(.off)") as HTMLElement;
    const fire = (type: string, x: number, id: number) => act(async () => void card.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 }), { pointerId: id })));
    await fire("pointerdown", 100, 1);
    await fire("pointerdown", 100, 2);
    await fire("pointermove", 260, 2);
    await fire("pointerup", 260, 2);
    expect(said).toHaveLength(2);
    await fire("pointermove", 260, 1);
    await fire("pointerup", 260, 1);
    expect(said).toEqual([["a", true], ["b", true], ["c", true]]);
    root.unmount();
  });

  it("doesn't answer the keys while a dialog or the lock is over it", async () => {
    useStore.setState({ root: "/vol" } as never);
    const said: [string, boolean][] = [];
    const close = vi.fn();
    const cards = ["a", "b"].map((id) => ({ id, item: pic(`${id}.jpg`), caption: `Is this ${id}?` }));
    const root = await mount(createElement(SwipeDeck, { title: "Rin", cards, onAnswer: (id, yes) => void said.push([id, yes]), onUndo: () => {}, onClose: close }));
    const key = (k: string) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.className = "modal-backdrop";
    await key("ArrowRight");
    await key("Escape");
    dialog.remove();
    await act(async () => useLock.setState({ locked: true }));
    await key("ArrowLeft");
    await key("Escape");
    expect(said).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    await act(async () => useLock.setState({ locked: false }));
    await key("ArrowRight");
    expect(said).toEqual([["a", true]]);
    root.unmount();
  });

  it("a person's page offers their suggested faces: a yes makes one theirs, a no keeps it from them", async () => {
    const face = (id: number) => ({ id, key: `in/${id}.jpg`, kind: "photo" as const, bbox: [0.1, 0.1, 0.3, 0.3] as [number, number, number, number], score: 0.9, size: 200 });
    const faces = [face(1), face(2), face(3), face(4)];
    useStore.setState({ root: "/vol", screen: "people", allItems: faces.map((f) => pic(f.key)), albums: [], library: { version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} } } as never);
    usePeople.setState({
      // 2 was given her with a group, and looks like none of her others; 3 and 4 look like her.
      doc: { version: 1, people: { pe1: { id: "pe1", name: "Kaze", kind: "person", from: null, portrait: null, added: 0 } }, faces: { "1": { p: "pe1", ok: true }, "2": { p: "pe1" } }, no: [], not: {}, exclude: [], converted: null },
      docRoot: "/vol",
      faces,
      byId: new Map(faces.map((f) => [f.id, f])),
      sorted: { matches: [{ face: 3, person: "pe1", score: 0.5 }, { face: 4, person: "pe1", score: 0.7 }], doubts: [{ face: 2, person: "pe1", score: 0.1 }], groups: [] },
      open: null,
    } as never);
    const st = usePeople.getState();
    const load = vi.spyOn(st, "load").mockImplementation(async () => {});
    const sort = vi.spyOn(st, "sort").mockImplementation(async () => {});
    const root = await mount(createElement(MobilePeople));
    const person = document.body.querySelector(".m-person") as HTMLElement;
    expect(person.textContent).toContain("3 to review");
    await act(async () => person.click());
    const review = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.includes("Review 3 suggestions")) as HTMLButtonElement;
    await act(async () => review.click());
    // The one given her first, then the surest.
    const caption = () => document.body.querySelector(".swipe-foot .swipe-caption")?.textContent;
    expect(caption()).toContain("like none of their other faces");
    await tap("Yes");
    expect(usePeople.getState().doc!.faces["2"]).toEqual({ p: "pe1", ok: true });
    expect(caption()).toContain("70% like");
    await tap("No");
    expect(usePeople.getState().doc!.not).toEqual({ "4": ["pe1"] });
    await tap("Yes");
    expect(usePeople.getState().doc!.faces["3"]).toEqual({ p: "pe1", ok: true });
    // The last yes taken back.
    await tap("Undo");
    expect(usePeople.getState().doc!.faces["3"]).toBeUndefined();
    load.mockRestore();
    sort.mockRestore();
    root.unmount();
  });
});

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";

// A folder with a picture shot as RAW + JPEG, a folder of twelve files and a note.
const be = vi.hoisted(() => ({
  entries: [
    { name: "IMG_1.CR2", path: "/vol/Docs/IMG_1.CR2", isDir: false, size: 10, modified: 0, count: 0, encrypted: false },
    { name: "IMG_1.JPG", path: "/vol/Docs/IMG_1.JPG", isDir: false, size: 10, modified: 0, count: 0, encrypted: false },
    { name: "Trip", path: "/vol/Docs/Trip", isDir: true, size: 10, modified: 0, count: 12, encrypted: false },
    { name: "note.txt", path: "/vol/Docs/note.txt", isDir: false, size: 10, modified: 0, count: 0, encrypted: false },
  ],
  moved: [] as [string[], string][],
  deleted: [] as string[][],
}));
vi.mock("../lib/api", () => ({
  api: new Proxy(
    {
      listDir: async () => be.entries,
      fsMove: async (_r: string, paths: string[], dest: string) => {
        be.moved.push([paths, dest]);
        return paths.map((p) => `${dest}/${p.split("/").pop()}`);
      },
      fsDelete: async (_r: string, paths: string[]) => {
        be.deleted.push(paths);
        return 14;
      },
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => null) },
  ),
  setCurrentRoot: () => {},
  pickFolder: async () => null,
  fileSrc: (p: string) => p,
  mediaUrl: (i: { primary: string }) => `media:${i.primary}`,
  thumbUrl: (_r: string, i: { primary: string }) => `thumb:${i.primary}`,
  faceUrl: () => "face:",
  canThumb: () => true,
  rawPreviewUrl: async () => "",
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));
for (const name of ["ResizeObserver", "IntersectionObserver"])
  (globalThis as Record<string, unknown>)[name] = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

const { Files } = await import("../screens/Files");
const { ConfirmHost } = await import("../components/Confirm");
const { useStore } = await import("../store");

afterAll(() => vi.dynamicImportSettled());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const wait = (ms = 0) => act(async () => await new Promise((r) => setTimeout(r, ms)));
const at = (name: string) => document.querySelector(`[data-path="/vol/Docs/${name}"]`) as HTMLElement;
const click = (el: Element, keys: { metaKey?: boolean } = {}) => act(async () => void el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ...keys })));
const press = (key: string, keys: { altKey?: boolean; metaKey?: boolean } = {}) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...keys })));

let unmount = () => {};
beforeEach(async () => {
  unmount();
  be.moved = [];
  be.deleted = [];
  localStorage.setItem("quire.filesView", "list");
  useStore.setState({ root: "/vol", screen: "files", filesShow: null, allItems: [], allLoaded: true, allStale: false, albums: [], undoStack: [], busy: false, toasts: [], library: { version: 1, targets: [], ratings: {}, ids: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {} } } as never);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Fragment, null, createElement(Files), createElement(ConfirmHost))));
  // Into the folder of the made-up files.
  await act(async () => void useStore.setState({ filesShow: "/vol/Docs/note.txt" }));
  await wait(10);
  unmount = () => (root.unmount(), host.remove());
});

describe("Files: Delete", () => {
  it("puts into the trash, a picture's RAW with its JPEG, noted for Restore and on the undo list", async () => {
    await click(at("IMG_1.JPG"));
    await press("Backspace");
    await wait();
    expect(be.deleted).toEqual([]);
    expect(be.moved).toEqual([[["/vol/Docs/IMG_1.JPG", "/vol/Docs/IMG_1.CR2"], "/vol/_deleted"]]);
    // Restore knows the picture by the file it is shown by.
    expect(useStore.getState().library!.trashFrom).toEqual({ "_deleted/IMG_1.JPG": "Docs/IMG_1.JPG" });
    expect(useStore.getState().undoStack).toEqual([
      { type: "files", label: "Move 1 item to the trash", moves: [{ from: "/vol/Docs/IMG_1.JPG", to: "/vol/_deleted/IMG_1.JPG", dir: false }, { from: "/vol/Docs/IMG_1.CR2", to: "/vol/_deleted/IMG_1.CR2", dir: false }] },
    ]);
  });

  it("with ⌥, deletes for good once asked, saying how many files are inside the folders", async () => {
    await click(at("Trip"));
    await click(at("note.txt"), { metaKey: true });
    await press("Backspace", { altKey: true });
    await wait();
    expect(document.body.textContent).toContain("2 items (13 files, counting what is in the folder) will be deleted permanently");
    const yes = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Delete for good")!;
    await click(yes);
    await wait();
    expect(be.deleted).toEqual([["/vol/Docs/Trip", "/vol/Docs/note.txt"]]);
    expect(be.moved).toEqual([]);
  });
});

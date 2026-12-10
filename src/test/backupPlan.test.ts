import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

/** A plan of `n` new files: which answer is shown is told by its count. */
const planOf = (n: number) => ({ copy: Array.from({ length: n }, (_, i) => ({ rel: `${i}.jpg`, size: 1 })), update: [], moves: [], extra: [], unchanged: 0, unchangedBytes: 0, bytesToCopy: n, sourceFiles: n, sourceBytes: n });
const be = vi.hoisted(() => ({ asked: [] as { skipTrash: boolean; answer: (p: unknown) => void }[] }));
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) =>
      k === "backupPlan"
        ? (_root: string, _dest: string, _library: unknown, skipTrash: boolean) => new Promise((answer) => be.asked.push({ skipTrash, answer }))
        : async () => null,
  }),
  pickFolder: async () => null,
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null) }));

const { useStore } = await import("../store");
const { Backup } = await import("../screens/Backup");

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("the backup's plan", () => {
  it("made for Skip trash as it was, and come after it changed, is dropped for the one made since", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useStore.setState({ root: "/vol", library: { version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, ids: {}, backupDest: "/backup" } } as never);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Backup)));
    await act(settle);
    expect(be.asked.map((a) => a.skipTrash)).toEqual([true]);
    // Skip trash turned off while the first comparison is still on its way.
    const skip = Array.from(document.querySelectorAll("label")).find((l) => l.textContent?.includes("Skip trash"))!.querySelector("input")!;
    await act(async () => skip.click());
    await act(settle);
    expect(be.asked.map((a) => a.skipTrash)).toEqual([true, false]);
    await act(async () => be.asked[1].answer(planOf(3)));
    await act(async () => be.asked[0].answer(planOf(7)));
    await act(settle);
    expect(document.body.textContent).toContain("Run backup (3 operations)");
    root.unmount();
  });
});

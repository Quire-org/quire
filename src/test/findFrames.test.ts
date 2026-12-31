import { beforeEach, describe, expect, it, vi } from "vitest";
import { unpackFrames } from "../lib/frames";

const asked = vi.hoisted(() => ({ zips: [] as string[], fail: false }));
const pack = (frames: number[][]) => {
  const out = new Uint8Array(4 + frames.length * 4 + frames.flat().length);
  const view = new DataView(out.buffer);
  view.setUint32(0, frames.length, true);
  frames.forEach((f, i) => view.setUint32(4 + i * 4, f.length, true));
  out.set(frames.flat(), 4 + frames.length * 4);
  return out.buffer;
};
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) => async (_id: string, zip: string) => {
      if (k !== "findFrames") return null;
      asked.zips.push(zip);
      if (asked.fail) throw new Error("refused");
      return pack([[1, 2], [3]]);
    },
  }),
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
  setCurrentRoot: () => {},
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { findFrames } = await import("../findStore");
const { useFinders, finder } = await import("../plugins/find");

const bytes = (b: Blob) => new Promise<number[]>((done) => {
  const r = new FileReader();
  r.onload = () => done([...new Uint8Array(r.result as ArrayBuffer)]);
  r.readAsArrayBuffer(b);
});

describe("an animation played in Find", () => {
  beforeEach(() => {
    asked.zips = [];
    asked.fail = false;
    useFinders.setState({ finders: { p: { pluginId: "p", name: "P", platform: "p", imageHeaders: {} } as never } });
    vi.spyOn(finder, "files").mockImplementation(async (_p, id) => ({ files: [], animation: { zip: `https://example.com/${id}.zip`, name: "a.gif", frames: [{ file: "0.jpg", delay: 80 }, { file: "1.jpg", delay: 1200 }] } }) as never);
  });

  it("gives each frame with its own time, and is fetched once", async () => {
    const got = await findFrames("p", "a", "A");
    expect(await Promise.all(got.pictures.map(bytes))).toEqual([[1, 2], [3]]);
    expect(got.delays).toEqual([80, 1200]);
    await findFrames("p", "a", "A");
    expect(asked.zips).toEqual(["https://example.com/a.zip"]);
  });

  it("keeps the last few only, and asks again for one that failed", async () => {
    for (const id of ["b", "c", "d", "e"]) await findFrames("p", id, "A");
    await findFrames("p", "e", "A");
    await findFrames("p", "b", "A");
    expect(asked.zips.map((z) => z.slice(-5, -4)).join("")).toBe("bcdeb");
    asked.fail = true;
    await expect(findFrames("p", "f", "A")).rejects.toThrow("refused");
    asked.fail = false;
    expect((await findFrames("p", "f", "A")).pictures).toHaveLength(2);
  });

  it("refuses frames cut short", () => {
    expect(() => unpackFrames(pack([[1, 2], [3]]).slice(0, -1))).toThrow("damaged");
  });
});

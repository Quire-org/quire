import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string, protocol = "asset") => `${protocol}://localhost/${encodeURIComponent(p)}`, invoke: vi.fn(async () => null), Channel: class {} }));

const { mediaUrl } = await import("../lib/api");

describe("an item's address", () => {
  it("changes when its file is saved over itself, and stays the same otherwise", () => {
    for (const vaultId of [undefined, "v1"]) {
      const before = { primary: "/vol/Clips/a.mp4", vaultId, modified: 1000 };
      expect(mediaUrl(before)).toBe(mediaUrl({ ...before }));
      expect(mediaUrl({ ...before, modified: 2000 })).not.toBe(mediaUrl(before));
    }
  });

  it("keeps the path whole and its time in a query the protocols leave aside", () => {
    expect(mediaUrl({ primary: "/vol/a?b.jpg", modified: 5 })).toBe("asset://localhost/%2Fvol%2Fa%3Fb.jpg?v=5");
    expect(mediaUrl({ primary: "/vol/a.jpg", vaultId: "ab12", modified: 5 })).toBe("vault://localhost/ab12?v=5");
  });
});

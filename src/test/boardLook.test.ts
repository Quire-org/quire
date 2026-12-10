import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, { get: () => async () => null }),
  setCurrentRoot: () => {},
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
  fileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

describe("a board in a window of its own", () => {
  it("starts in its library's look, not the app's, so the system turning light or dark keeps it", async () => {
    localStorage.setItem("quire.theme", "cp2077");
    // As its opener hands it over (scrapbook/boardWindow).
    history.replaceState(null, "", "/?board=b1&root=%2Fvol&theme=cozy&mode=light");
    const { useStore } = await import("../store");
    const s = useStore.getState();
    expect([s.theme, s.themeMode, s.mode]).toEqual(["cozy", "light", "light"]);
  });
});

import { describe, expect, it, vi } from "vitest";

const be = vi.hoisted(() => ({ models: null as null | (() => Promise<unknown>) }));
vi.mock("../lib/api", () => ({
  api: {
    engineModels: () => be.models!(),
    engineStoreGet: async () => ({ path: "/Volumes/Gone/Quire models", default: "/app/engine" }),
    engineStoreSet: vi.fn(async () => {}),
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null), Channel: class {} }));

const { useEngine } = await import("../plugins/engine");
const { useStore } = await import("../store");

describe("the catalogue of local models", () => {
  it("that can't be read says why and still knows where the models are kept, so the folder can be switched", async () => {
    be.models = async () => {
      throw new Error("the models folder isn't there");
    };
    await useEngine.getState().refresh();
    const e = useEngine.getState();
    expect(e.catalog).toBeNull();
    expect(e.catalogError).toBe("the models folder isn't there");
    expect(e.store?.path).toBe("/Volumes/Gone/Quire models");
    expect(useStore.getState().toasts.length).toBe(1);
    // The default folder again: read, and the error goes.
    be.models = async () => ({ available: true, models: [], used: 0, downloading: false, chosen: "" });
    await useEngine.getState().setStore(null);
    expect(useEngine.getState().catalogError).toBeNull();
    expect(useEngine.getState().catalog?.available).toBe(true);
  });
});

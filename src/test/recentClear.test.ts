import { expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

vi.mock("../lib/api", () => ({ api: {}, pickFolder: vi.fn(), fileSrc: (p: string) => p, mediaUrl: () => "", thumbUrl: () => "", canThumb: () => false }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => null) }));
localStorage.setItem("quire.recentRoots", JSON.stringify(["/vol/one", "/vol/two"]));
localStorage.setItem("quire.recentKinds", JSON.stringify({ "/vol/one": "usb" }));

it("Clear empties the recent list, for the next start too", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { Welcome } = await import("../screens/Welcome");
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Welcome)));
  expect(host.querySelectorAll(".recent li")).toHaveLength(2);
  const clear = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Clear")!;
  await act(async () => clear.click());
  expect(host.querySelector(".recent")).toBeNull();
  expect(host.textContent).not.toContain("Recent");
  expect(localStorage.getItem("quire.recentRoots")).toBeNull();
  expect(localStorage.getItem("quire.recentKinds")).toBeNull();
  await act(async () => root.unmount());
});

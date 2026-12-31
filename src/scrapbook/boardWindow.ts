import type { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useStore } from "../store";
import { pageOf, type ScrapDoc } from "./model";

/** The preview in a plain browser (`?mock`, or the web demo), which has no windows of its own to open. */
const inPreview = () => (import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) || !!import.meta.env.VITE_DEMO;

/** The boards' windows open now, by label. */
const windows = new Set<string>();
export const boardOpen = () => windows.size > 0;
function watch(win: WebviewWindow) {
  if (windows.has(win.label)) return;
  windows.add(win.label);
  void win.once("tauri://destroyed", () => windows.delete(win.label));
}

/**
 * A board in a window of its own (BoardWindow), above other apps at first: a reference beside the
 * drawing app. One window a board: asked again, the one open comes forward.
 */
export async function openBoardWindow(doc: ScrapDoc): Promise<void> {
  const { root, theme, themeMode } = useStore.getState();
  if (!root) return;
  if (inPreview()) return void useStore.getState().toast("A board opens in its own window in the app", "info");
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = `board-${doc.id}`;
  const open = await WebviewWindow.getByLabel(label);
  if (open) {
    watch(open);
    return void (await open.setFocus());
  }
  // As large as the board in its shape, within most of the screen.
  const { w, h } = pageOf(doc);
  const k = Math.min(1, (screen.availWidth * 0.6) / w, (screen.availHeight * 0.7) / h);
  const win = new WebviewWindow(label, {
    // With the look showing here: the library's may not be the app's own, which a window starts in.
    url: `index.html?board=${encodeURIComponent(doc.id)}&root=${encodeURIComponent(root)}&theme=${encodeURIComponent(theme)}&mode=${themeMode}`,
    title: doc.name || "Board",
    width: Math.max(320, Math.round(w * k)),
    height: Math.max(240, Math.round(h * k) + 36),
    alwaysOnTop: true,
  });
  watch(win);
  void win.once("tauri://error", (e) => {
    windows.delete(label); useStore.getState().toast(`Could not open the board's window: ${String(e.payload)}`, "error");
  });
}

/** Every board's window closed: when the library closes or its vault locks, and with the main window. */
export async function closeBoardWindows(): Promise<void> {
  if (inPreview()) return;
  const { getAllWebviewWindows } = await import("@tauri-apps/api/webviewWindow");
  await Promise.all((await getAllWebviewWindows()).filter((w) => w.label.startsWith("board-")).map((w) => w.destroy()));
}

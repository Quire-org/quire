// First: the saved settings get Quire's names before any module reads them.
import "./lib/formerly";
// Then the first listeners on the window, which hold its keys while the vault is idle.
import "./lib/covered";
import React from "react";
import ReactDOM from "react-dom/client";
import "./look";
import App from "./App";
import { showMoon } from "./themes/moon";
import { applyLook, startLook } from "./themes";

async function bootstrap() {
  // `?mock` on the Vite dev server runs the UI in a plain browser (see docs/development.md); the web
  // demo, a build made with VITE_DEMO (demo/web.mjs), always does, on the example library.
  if ((import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) || import.meta.env.VITE_DEMO) {
    await import("./dev/mock");
  }
  const q = new URLSearchParams(location.search);
  applyLook(...startLook(q));
  showMoon();

  // The app is keyboard driven; the browser context menu only gets in the way.
  document.addEventListener("contextmenu", (e) => e.preventDefault());

  // A board in a window of its own (scrapbook/boardWindow) shows only the board.
  const board = q.get("board");
  const { BoardWindow } = board ? await import("./screens/BoardWindow") : { BoardWindow: null };
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>{BoardWindow && board ? <BoardWindow id={board} root={q.get("root") ?? ""} /> : <App />}</React.StrictMode>,
  );
}

void bootstrap();

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
/**
 * The fonts come in two formats, the newer listed first and always the one taken (every webview the
 * app runs in reads it). The older is left out of the app: half the font files it would carry.
 */
const woff2Only = {
  name: "woff2-only",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!/@fontsource\/.*\.css$/.test(id.split("?")[0])) return null;
    return { code: code.replace(/,\s*url\([^)]*\.woff\)\s*format\(['"]woff['"]\)/g, ""), map: null };
  },
};

export default defineConfig(() => ({
  plugins: [woff2Only, react()],

  // Two pages: the computer's, and the phone's and tablet's.
  build: {
    // Small pictures stay files of their own (not written into the code as text): the app reads
    // its code whole at every start, and its files only when one is shown.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: { main: "index.html", mobile: "mobile.html" },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));

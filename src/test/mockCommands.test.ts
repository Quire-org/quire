import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * The dev mock (?mock, and the end-to-end run) answers every command the backend has: one it lacks
 * answers nothing, and what is tested is then a different app. Tests run from the project root.
 */
function handlers(rust = readFileSync("src-tauri/src/lib.rs", "utf8")): string[] {
  const start = rust.indexOf("generate_handler![") + "generate_handler![".length;
  // The list ends at the first `]` that opens a line (its `#[cfg(..)]` attributes close in the middle of one).
  const end = start + rust.slice(start).search(/\n\s*\]/);
  return rust
    .slice(start, end)
    .replace(/#\[[^\]]*\]/g, "")
    .replace(/\/\/.*/g, "")
    .split(",")
    // A command given by its module's path (`vault::vault_mark`) is known by its own name.
    .map((n) => n.trim().split("::").pop()!.trim())
    .filter(Boolean);
}

describe("the dev mock", () => {
  it("reads the backend's commands by their own names, bare or by their module's path", () => {
    const rust = `tauri::generate_handler![
            load_library,
            vault::vault_mark,
            #[cfg(target_os = "ios")]
            crate::ios::ios_close_folder, // the phone's
            quit_now
        ]))`;
    expect(handlers(rust)).toEqual(["load_library", "vault_mark", "ios_close_folder", "quit_now"]);
  });

  it("has an answer for every command the backend has", () => {
    const names = handlers();
    expect(names.length).toBeGreaterThan(100);
    const mock = readFileSync("src/dev/mock.ts", "utf8");
    const cases = new Set([...mock.matchAll(/case "([a-z_0-9]+)"/g)].map((m) => m[1]));
    expect(names.filter((n) => !cases.has(n))).toEqual([]);
  });
});

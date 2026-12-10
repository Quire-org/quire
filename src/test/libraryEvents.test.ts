import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { mover, type MovePair } from "../lib/moves";

type Events = typeof import("../lib/libraryEvents");

/** The register afresh for each test (it is kept by its module), with what it says collected. */
let ev: Events;
let said: string[];
beforeEach(async () => {
  vi.resetModules();
  ev = await import("../lib/libraryEvents");
  said = [];
  ev.partsAre([], (text) => said.push(text));
});

const pairs: MovePair[] = [["Trips", "Travel"]];
const moved = (here = () => true) => ({ pairs, move: mover(pairs), root: "/vol", here });
const forgotten = (here = () => true) => ({ keys: ["a.jpg"], folders: ["Old"], gone: (k: string) => k === "a.jpg", here, unlinked: Promise.resolve() });

describe("the register of library parts", () => {
  it("tells every part that signed up, each with what moved or went", async () => {
    const seen: string[] = [];
    ev.onLibrary({ name: "Tags", moved: (m) => void seen.push(`tags ${m.move("Trips/a.jpg")}`), forgotten: (f) => void seen.push(`tags ${f.gone("a.jpg")}`) });
    ev.onLibrary({ name: "The Home", moved: ({ pairs }) => void seen.push(`home ${pairs[0][1]}`) });
    ev.onLibrary({ name: "Versions", forgotten: ({ keys, folders }) => void seen.push(`versions ${keys} ${folders}`) });
    await ev.emitMoved(moved());
    await ev.emitForgotten(forgotten());
    expect(seen).toEqual(["tags Travel/a.jpg", "home Travel", "tags true", "versions a.jpg Old"]);
    expect(said).toEqual([]);
  });

  it("loads the parts not loaded yet first, so one opened lazily still hears of it", async () => {
    const seen: string[] = [];
    // As a store's module does when it is read: it signs up.
    const load = vi.fn(async () => ev.onLibrary({ name: "People", moved: () => void seen.push("people") }));
    ev.partsAre([load], (text) => said.push(text));
    await ev.emitMoved(moved());
    expect(load).toHaveBeenCalledOnce();
    expect(seen).toEqual(["people"]);
  });

  it("a part read again (a hot reload) takes its own place, not another", async () => {
    let calls = 0;
    ev.onLibrary({ name: "Artists", moved: () => void calls++ });
    ev.onLibrary({ name: "Artists", moved: () => void (calls += 10) });
    await ev.emitMoved(moved());
    expect(calls).toBe(10);
  });

  it("one part failing leaves the others to do theirs, and is said once while it keeps failing", async () => {
    const seen: string[] = [];
    let fail = true;
    ev.onLibrary({ name: "Tags", moved: async () => (fail ? Promise.reject(new Error("disk full")) : undefined) });
    ev.onLibrary({ name: "Artists", moved: () => void seen.push("artists") });
    ev.onLibrary({ name: "People", forgotten: () => void seen.push("people") });
    await ev.emitMoved(moved());
    await ev.emitMoved(moved());
    await ev.emitForgotten(forgotten());
    expect(seen).toEqual(["artists", "artists", "people"]);
    expect(said).toEqual(["Tags didn't follow the move: Error: disk full"]);
    // Working again, then failing again: said again.
    fail = false;
    await ev.emitMoved(moved());
    fail = true;
    await ev.emitMoved(moved());
    expect(said).toEqual(["Tags didn't follow the move: Error: disk full", "Tags didn't follow the move: Error: disk full"]);
  });

  it("a part inside another (the tag index in the tags) is caught and said by itself", async () => {
    ev.onLibrary({ name: "Tags", moved: ({ also }) => also("The tag index", () => Promise.reject(new Error("locked"))) });
    await ev.emitMoved(moved());
    await vi.waitFor(() => expect(said).toEqual(["The tag index didn't follow the move: Error: locked"]));
  });

  it("a part that can't be loaded is said, and the others are told all the same", async () => {
    const seen: string[] = [];
    ev.onLibrary({ name: "The Home", forgotten: () => void seen.push("home") });
    ev.partsAre([() => Promise.reject(new Error("no such chunk"))], (text) => said.push(text));
    await ev.emitForgotten(forgotten());
    expect(seen).toEqual(["home"]);
    expect(said).toEqual(["A part of the app didn't forget what is gone: Error: no such chunk"]);
  });

  it("leaves a part out when another library has opened since, each looked at as it is told", async () => {
    const seen: string[] = [];
    let open = "/vol";
    const here = () => open === "/vol";
    ev.onLibrary({ name: "The scrapbook", moved: () => void seen.push("scrapbook"), forgotten: () => void seen.push("scrapbook") });
    // People, loaded for the move, comes in after another library has opened.
    ev.partsAre([async () => ((open = "/other"), ev.onLibrary({ name: "People", moved: () => void seen.push("people") }))], (text) => said.push(text));
    await ev.emitMoved(moved(here));
    expect(seen).toEqual(["scrapbook"]);
    // Opened since the files went: nothing of the last library is let go in this one.
    await ev.emitForgotten(forgotten(here));
    expect(seen).toEqual(["scrapbook"]);
    expect(said).toEqual([]);
  });
});

/*
 * Every part that keeps things by key is loaded before a move is told (lib/libraryParts), or one not
 * opened yet misses it and what it keeps stays behind under the old keys. Tests run from the project root.
 */
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "test" ? [] : sources(`${dir}/${e.name}`)) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : []));

/** Stores with a `follow` or `forget` method that is not about a picture's or folder's key. */
const NOT_BY_KEY: Record<string, string> = {
  "src/lib/online.ts": "forgets a plugin's kept connection",
};

describe("the parts loaded before a move", () => {
  const files = sources("src").map((f) => [f, readFileSync(f, "utf8")] as const);
  const listText = readFileSync("src/lib/libraryParts.ts", "utf8");
  const listed = [...listText.matchAll(/import\("\.\.\/([^"]+)"\)/g)].map((m) => files.find(([f]) => f === `src/${m[1]}.ts` || f === `src/${m[1]}.tsx`)?.[0] ?? m[1]);

  it("are every part that signs up, and each signs up", () => {
    expect(listed.length).toBeGreaterThan(5);
    const signing = files.filter(([, text]) => /^onLibrary\(/m.test(text)).map(([f]) => f);
    expect([...signing].sort()).toEqual([...listed].sort());
  });

  it("include every store that follows or forgets keys", () => {
    const keeping = files
      .filter(([f, text]) => /from "zustand"/.test(text) && /^\s+(async\s+)?(follow|forget|forgetKeys)\([^)]*\)\s*\{/m.test(text) && !NOT_BY_KEY[f])
      .map(([f]) => f);
    expect(keeping.length).toBeGreaterThan(4);
    expect(keeping.filter((f) => !listed.includes(f))).toEqual([]);
  });
});

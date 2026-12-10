/**
 * Where a setting that changes is kept. The app has settings of its own, on this computer: they show
 * while no library is open, and stand in for whatever an open library has never had set. A library
 * keeps the ones set while it was open, and those win whenever it is; one told to follow the app
 * keeps none, and what is changed in it changes the app's (see librarySettings).
 *
 * Imports nothing of the app, so every setting's store can ask it.
 */
import type { LibrarySettings, ShownSettings } from "./types";

let home: "app" | "library" = "app";
let quiet = false;
/** The app's own, as the stores had them before the first library's were shown, and as changed since. */
let app: ShownSettings | null = null;
let toLibrary: (patch: Partial<LibrarySettings>) => void = () => {};
/** The open library's folder, for what this computer notes about it (a connection kept for it). */
let root: string | null = null;
/** What shows now, and what the open library keeps of it: a grouped setting is kept by the fields that differ, not whole. */
let shown: Record<string, unknown> = {};
let kept: Record<string, unknown> = {};

/** The settings that are several fields, each of which the library may have set or not. */
const GROUPED = ["sounds", "slideshow", "online"];

/** Whether a setting changing now is the app's own, to be written on this computer. */
export const keptByApp = () => !quiet && home === "app";

export function changesGoTo(where: "app" | "library") {
  home = where;
}

/** Which library is open (none: null). */
export function libraryIs(folder: string | null) {
  root = folder;
}

/** The library a change is being kept with, if it is one (not when the app's own change). */
export const keptWith = () => (home === "library" ? root : null);

/** What now shows, and what the library has of it itself, so a change keeps only the fields it changed. */
export function showing(now: ShownSettings, own: LibrarySettings) {
  shown = { ...now };
  kept = { ...own };
}

/** Settings shown, not changed (a library's as it opens, the app's as it closes): kept nowhere. */
export function quietly(run: () => void) {
  quiet = true;
  try {
    run();
  } finally {
    quiet = false;
  }
}

/** Every setting's setter says so, after writing it on this computer when `keptByApp`. */
export function settingChanged(patch: Partial<ShownSettings>) {
  if (quiet) return;
  if (home === "library") toLibrary(onlyChanged(patch));
  else if (app) app = { ...app, ...patch };
}

/**
 * A grouped setting arrives whole (volume with the menus' and sorting's switches); only the fields
 * that differ from what showed before are kept with the library, so the rest go on following the
 * app. A connection kept travels with its asking, whole: the pair is the library's own.
 */
function onlyChanged(patch: Partial<ShownSettings>): Partial<LibrarySettings> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    const whole = k === "online" && !!patch.connected;
    if (GROUPED.includes(k) && v && typeof v === "object" && !whole) {
      const before = (shown[k] ?? {}) as Record<string, unknown>;
      const group = { ...(kept[k] as object | undefined) };
      for (const [f, x] of Object.entries(v)) if (x !== before[f]) (group as Record<string, unknown>)[f] = x;
      if (Object.keys(group).length) out[k] = group;
    } else out[k] = v;
    if (GROUPED.includes(k)) shown[k] = v;
    if (k in out) kept[k] = out[k];
  }
  return out as Partial<LibrarySettings>;
}

/** The store's way of keeping a setting with the open library. */
export function libraryKeeps(keep: (patch: Partial<LibrarySettings>) => void) {
  toLibrary = keep;
}

/** The app's own settings; `now` reads them off the stores the first time, before a library's show. */
export function appSettings(now: () => ShownSettings): ShownSettings {
  return (app ??= now());
}

/**
 * What happens to a library's files that every part keeping something by their keys has to hear of:
 * files and folders moved (in the app, or found moved in Finder), and things gone for good. The
 * main store says so here; each part (tags, artists, people, the Home…) signs up in its own file, so
 * the main store names none of them. They are listed once, in lib/libraryParts, and loaded for each
 * event when they aren't yet: one not opened yet still hears of a move, else what it keeps stays
 * behind under the old keys.
 * Nothing of the app is imported here, so any store can sign up without a cycle.
 */
import type { MovePair, Mover } from "./moves";

/** Files and folders moved (see the store's `followMoves`). */
export interface Moved {
  /** Each a file's key and where it went, or a folder's and everything under it. */
  pairs: MovePair[];
  /** A key's new key, or null when it didn't move (`keys`: every pair is a single file). */
  move: Mover;
  /** The library they moved in. */
  root: string | null;
  /** Whether that library is still the one open: asked again after anything awaited. */
  here: () => boolean;
  /** Another part's following inside this one's (the tag index's, inside the tags'), caught and said by itself. */
  also: (part: string, run: () => unknown) => void;
}

/** Things gone for good (see the store's `forgetGone`). */
export interface Forgotten {
  keys: string[];
  folders: string[];
  /** Whether a key (an item's, an album's, a folder's) is one of what is gone, or under it. */
  gone: (key: string) => boolean;
  /** Whether the library they went from is still the one open: asked again after anything awaited. */
  here: () => boolean;
  /** Album translations whose original went, unlinked: what an album keeps on its original's key waits for it. */
  unlinked: Promise<unknown>;
}

/** A part of the app keeping things by key. `name` is said when it fails: "Tags didn't follow the move: …". */
export interface LibraryPart {
  name: string;
  moved?(m: Moved): unknown;
  forgotten?(f: Forgotten): unknown;
}

const parts: LibraryPart[] = [];

/** A part signs up (as its module is read). Read again (a hot reload), it takes its own place, not another. */
export function onLibrary(part: LibraryPart) {
  const at = parts.findIndex((p) => p.name === part.name);
  if (at >= 0) parts[at] = part;
  else parts.push(part);
}

let loaders: (() => Promise<unknown>)[] = [];
let say: (text: string) => void = () => {};

/** The parts to load for each event when they aren't yet (lib/libraryParts), and where a part failing is said. */
export function partsAre(load: (() => Promise<unknown>)[], sayFailure: (text: string) => void) {
  loaders = load;
  say = sayFailure;
}

/** Parts of the app failing now to follow moves (or to forget): each said when it starts failing, not once a file. */
const failing = new Set<string>();

/** A part following a move or forgetting, caught and said: what it keeps stayed as it was. */
function told(part: string, doing: string, run: () => unknown): Promise<void> {
  const key = `${part}|${doing}`;
  return Promise.resolve()
    .then(run)
    .then(
      () => void failing.delete(key),
      (e) => {
        if (failing.has(key)) return;
        failing.add(key);
        say(`${part} didn't ${doing}: ${String(e)}`);
      },
    );
}

/**
 * Every part told, each by itself: one failing leaves the others to do theirs. Those loaded are told
 * at once, the rest as each comes in (none waits for another's loading; one that can't be loaded is
 * said as a part of the app failing). A part is left out when another library has opened since
 * (`here`): what it keeps is of the one open.
 */
async function tell(doing: string, here: () => boolean, run: (p: LibraryPart) => (() => unknown) | undefined): Promise<void> {
  const done = new Set<string>();
  const tellNew = () =>
    Promise.all(
      parts
        .filter((p) => !done.has(p.name))
        .map((p) => {
          done.add(p.name);
          const act = run(p);
          return act ? told(p.name, doing, () => (here() ? act() : undefined)) : undefined;
        }),
    );
  const now = tellNew();
  const later = told("A part of the app", doing, async () => {
    const loaded = await Promise.allSettled(loaders.map((load) => load().then(tellNew)));
    const failed = loaded.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  });
  await Promise.all([now, later]);
}

/** Files and folders moved: every part's own follows. Done when all of them are (or have failed). */
export function emitMoved(m: Omit<Moved, "also">): Promise<void> {
  const doing = "follow the move";
  const moved: Moved = { ...m, also: (part, run) => void told(part, doing, run) };
  return tell(doing, m.here, (p) => p.moved && (() => p.moved!(moved)));
}

/** Things gone for good: every part forgets what it kept of them. Done when all of them are (or have failed). */
export function emitForgotten(f: Forgotten): Promise<void> {
  return tell("forget what is gone", f.here, (p) => p.forgotten && (() => p.forgotten!(f)));
}

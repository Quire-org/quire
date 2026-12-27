import { IS_WINDOWS } from "./platform";

/**
 * Keys follow their files. Everything the app keeps about a file or folder is kept under its path
 * relative to the opened folder (its key). When files or folders move, a pair [old, new] says so:
 * for a file its key, for a folder its key and that of everything under it.
 */
export type MovePair = [string, string];

/**
 * What `mover` makes. `keys`, when the moves were of single files only: the keys that moved, so what
 * is kept by key is looked up by them instead of passed over whole (one file sorted needn't cost a
 * pass over every rating, tag and fingerprint). `made`: moves the app made itself, each onto a name
 * that was free on the drive, so whatever is still kept under a new key is of a file gone since (an
 * Empty trash stopped half way, a file deleted in Finder): what moved there takes its place.
 */
export type Mover = ((key: string) => string | null) & { keys?: string[]; made?: boolean };

/**
 * A key's new key after some moves, or null when it didn't move. Looked up by the key itself and
 * each folder above it, so thousands of moves cost no more per key than one. `files`: every pair is
 * a file (not a folder), so only the keys themselves move.
 */
export function mover(pairs: MovePair[], files = false, made = false): Mover {
  const to = new Map<string, string>();
  for (const [a, b] of pairs) {
    const from = a.replace(/\/+$/, "");
    const dest = b.replace(/\/+$/, "");
    if (from && dest && from !== dest && !to.has(from)) to.set(from, dest);
  }
  if (!to.size) return Object.assign(() => null, { keys: [], made });
  // A PDF's pages are keyed under it ("book.pdf#3"): one among them needs the whole look.
  if (files && ![...to.keys()].some((k) => /\.pdf$/i.test(k))) return Object.assign((key: string) => to.get(key) ?? null, { keys: [...to.keys()], made });
  const look = (key: string): string | null => {
    const own = to.get(key);
    if (own != null) return own;
    for (let cut = key.lastIndexOf("/"); cut > 0; cut = key.lastIndexOf("/", cut - 1)) {
      const dir = to.get(key.slice(0, cut));
      if (dir != null) return dir + key.slice(cut);
    }
    return null;
  };
  return Object.assign(
    (key: string) => {
      const found = look(key);
      if (found != null) return found;
      // A PDF's page is keyed "book.pdf#3": it goes where its PDF went.
      const page = /^(.+\.pdf)(#\d+)$/i.exec(key);
      if (!page) return null;
      const pdf = look(page[1]);
      return pdf == null ? null : pdf + page[2];
    },
    { made },
  );
}

/**
 * A record with its moved keys under their new ones, or null when none moved. What the new key has
 * already stays (a file looked at again since it moved keeps that), or is merged with what moved
 * (`merge`: tags, both kept); the old entry goes either way. Moves the app made itself (`move.made`)
 * went onto names free on the drive: what the new key has is of a file gone since, and what moved
 * takes its place.
 */
export function rekeyRecord<T>(rec: Record<string, T>, move: Mover, merge?: (here: T, moved: T) => T): Record<string, T> | null {
  const moved: [string, string, T][] = [];
  for (const k of move.keys ?? Object.keys(rec)) {
    if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
    const to = move(k);
    if (to != null) moved.push([k, to, rec[k]]);
  }
  if (!moved.length) return null;
  const out = { ...rec };
  for (const [k] of moved) delete out[k];
  for (const [, to, v] of moved) {
    if (!(to in out) || move.made) out[to] = v;
    else if (merge) out[to] = merge(out[to], v);
  }
  return out;
}

/** Whether a record has a key of its own (not one every object has, such as "constructor"). */
export const has = (rec: object, k: string) => Object.prototype.hasOwnProperty.call(rec, k);

/** The folder of a key ("" at the top). */
export const dirOf = (key: string) => (key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "");

/**
 * A path as the backend gave it, with `/` between its parts. On Windows the backend's paths have
 * `\`, where keys and the app's own paths have `/`; elsewhere a `\` is a letter a name may have.
 */
export const slashed = (path: string, windows = IS_WINDOWS) => (windows ? path.replace(/\\/g, "/") : path);

/** The key of a path the backend gave, under the library's folder (the path itself when outside it). */
export function keyAt(root: string, path: string, windows = IS_WINDOWS): string {
  const r = slashed(root, windows).replace(/\/+$/, "");
  const p = slashed(path, windows).replace(/\/+$/, "");
  return p === r ? "" : p.startsWith(`${r}/`) ? p.slice(r.length + 1) : p;
}

/** The folder a path the backend gave is in, and its name. */
export function splitPath(path: string, windows = IS_WINDOWS): { dir: string; name: string } {
  const p = slashed(path, windows).replace(/\/+$/, "");
  const cut = p.lastIndexOf("/");
  return { dir: cut < 0 ? "" : p.slice(0, cut), name: p.slice(cut + 1) };
}

/**
 * What went of files listed before (by key), from those still there after: their keys, and the
 * folders below `top` that none of them is left in (an album trashed whole, emptied with its pages).
 */
export function wentOf(before: Iterable<string>, after: Iterable<string>, top = ""): { keys: string[]; folders: string[] } {
  const still = new Set(after);
  const keys = [...new Set(before)].filter((k) => !still.has(k));
  const below = (d: string) => !!d && d !== top && (!top || d.startsWith(`${top}/`));
  const kept = new Set<string>();
  for (const k of still) for (let d = dirOf(k); below(d); d = dirOf(d)) kept.add(d);
  const folders = new Set<string>();
  for (const k of keys) for (let d = dirOf(k); below(d) && !kept.has(d); d = dirOf(d)) folders.add(d);
  return { keys, folders: [...folders].sort() };
}

/**
 * Folders moved as a whole, read from the files found moved: every file found from one folder went
 * to the same other folder. Their keys (an album's rating, language, tags, a sort target, an album
 * folder) then follow too. Folders above them as well, as far as the paths agree from the end:
 * "Phone/Trip/a.jpg" found at "Private/Earlier/Trip/a.jpg" says "Phone/Trip" went to
 * "Private/Earlier/Trip", and "Phone" to "Private/Earlier", if everything found from it says the same.
 *
 * A few files are never enough: a folder counts as moved only when the last look (`known`, its keys)
 * knew at least two files in it, every one of them found moved went under the new folder (the rest
 * are there by the same path, or gone), and nothing is left at the old one (`present`: what this look
 * found, and what it couldn't see). Two files dragged out of a sort target don't take it with them.
 */
export function folderMoves(moves: MovePair[], present: Iterable<string>, known: Iterable<string>): MovePair[] {
  const to = new Map<string, string | null>();
  const say = (from: string, dest: string) => {
    if (!from || from === dest) return;
    const had = to.get(from);
    to.set(from, had === undefined || had === dest ? dest : null);
  };
  for (const [a, b] of moves) {
    say(dirOf(a), dirOf(b));
    // Up through the folders both paths end in alike.
    const x = a.split("/");
    const y = b.split("/");
    for (let k = 1; k < x.length - 1 && k < y.length - 1 && x[x.length - 1 - k] === y[y.length - 1 - k]; k++) say(x.slice(0, x.length - 1 - k).join("/"), y.slice(0, y.length - 1 - k).join("/"));
  }
  const here = new Set(present);
  const left = new Set<string>();
  for (const k of here) for (let d = dirOf(k); d; d = dirOf(d)) left.add(d);
  const sure = new Map<string, string>();
  for (const [from, dest] of to) if (dest && !left.has(from)) sure.set(from, dest);
  if (!sure.size) return [];
  // What became of each file the last look knew there: how many, and whether all went the same way.
  const went = new Map(moves);
  const tally = new Map<string, { n: number; ok: boolean }>();
  for (const k of known)
    for (let d = dirOf(k); d; d = dirOf(d)) {
      const dest = sure.get(d);
      if (dest == null) continue;
      const t = tally.get(d) ?? { n: 0, ok: true };
      // Not found moved: there by the same path, or gone (still here, the folder isn't vacated).
      const moved = went.get(k);
      tally.set(d, { n: t.n + 1, ok: t.ok && (moved == null || moved.startsWith(`${dest}/`)) });
    }
  return [...sure].filter(([from]) => {
    const t = tally.get(from);
    return !!t && t.ok && t.n >= 2;
  });
}

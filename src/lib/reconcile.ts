import type { MediaItem } from "./types";
import { dirOf } from "./moves";

/**
 * Finding files again after they were moved outside the app (in Finder, say). Everything the app
 * keeps is kept by a file's path, so a move loses it unless the file is recognised at its new path.
 *
 * What is known: a snapshot of the library at the last full look (each file's size, modified time
 * and the look it was first seen at there), the files that went missing with something kept (since
 * when, and the look they were last seen at), and older records (a rated file's identity, the tag
 * index's and the duplicate scanner's). A missing file is matched to a file that turned up after it
 * was last seen, by size and time (a moved file keeps both), then by name, the folders its
 * neighbours went to, and content.
 */

/** What we remember about a file so it can be found after being moved or renamed. */
export interface Identity {
  /** size in bytes */
  s: number;
  /** modified, ms since epoch */
  m: number;
  /** file name of the primary file */
  n: string;
  /** content fingerprint (lazily filled) */
  f?: string;
}

export function identityOf(item: MediaItem): Identity {
  return { s: item.size, m: item.modified, n: item.primary.split(/[/\\]/).pop() ?? item.name };
}

const fileName = (key: string) => key.split(/[/\\]/).pop() ?? key;

/** What reconciling reads of a file there now (an item; a PDF album's file too). */
export type Present = Pick<MediaItem, "key" | "dir" | "size" | "modified" | "primary">;

/* ---------------- the snapshot ---------------- */

/**
 * [size, modified ms, first seen at this key ms, the look it was first seen at]. The look's number
 * is what "turned up after" is judged by: times are written by whichever computer looked, and their
 * clocks needn't agree. Snapshots from before looks were counted have no number.
 */
type Seen = [number, number, number, number?];
/**
 * [size, modified ms, missing since ms, the last look it was seen at]. Without the look's number (a
 * snapshot from before they were counted) the time is when it was last seen.
 */
type Gone = [number, number, number, number?];

export interface Snapshot {
  version: 1;
  /** When it was taken (ms). */
  at: number;
  /** Which look at the library this is, counted up (absent in snapshots from before). */
  scan?: number;
  /** The files there then, by folder and name. */
  files: Record<string, Record<string, Seen>>;
  /** Files that went missing with something kept, until found again or nothing is kept for them. */
  gone: Record<string, Gone>;
}

export function readSnapshot(raw: unknown): Snapshot | null {
  const s = raw as Partial<Snapshot> | null;
  return s && s.version === 1 && typeof s.at === "number" && s.files && s.gone ? (s as Snapshot) : null;
}

/** A file in the snapshot: [size, modified, first seen], if it was there. */
export function seenIn(snap: Snapshot | null, key: string): Seen | undefined {
  return snap?.files[dirOf(key)]?.[fileName(key)];
}

/** When a file was first seen at its key, by the snapshot: the look's number (when counted) and time. */
export function firstSeenIn(snap: Snapshot, key: string): { scan?: number; at: number } {
  const seen = seenIn(snap, key);
  // Not there last time: it turned up at this look, after everything the snapshot knew.
  if (!seen) return { scan: Infinity, at: Infinity };
  return { scan: seen[3] ?? (snap.scan != null ? 0 : undefined), at: seen[2] };
}

export interface NextOptions {
  /** Keys this look couldn't see (a folder it couldn't read, a drive not there): kept exactly as they were. */
  unseen?: (key: string) => boolean;
  /** Keys whose file is another picture now (the name reused): first seen at this look. */
  renewed?: Set<string>;
}

/**
 * The snapshot after a look at the library: the files there now (each keeping when it was first
 * seen, if it was there before), and the missing files with something kept (`kept`): those there
 * last time join, missing from now (their month counted from the look that missed them, not from
 * whenever the snapshot last changed), and with the last look they were seen at; those found again
 * (or with nothing kept any more) leave. What this look couldn't see stays as the last one had it.
 */
export function nextSnapshot(prev: Snapshot | null, items: Present[], kept: (key: string) => boolean, now: number, opts: NextOptions = {}): Snapshot {
  const unseen = opts.unseen ?? (() => false);
  const scan = (prev?.scan ?? 0) + 1;
  // Before looks were counted, what was there counts as seen at look 0.
  const before = prev?.scan ?? 0;
  const files: Snapshot["files"] = {};
  const present = new Set<string>();
  for (const it of items) {
    present.add(it.key);
    // Changed in place (an edit) it is still the file that was there; a reused name isn't.
    const was = opts.renewed?.has(it.key) ? undefined : seenIn(prev, it.key);
    (files[it.dir] ??= {})[fileName(it.key)] = was ? [it.size, it.modified, was[2], was[3] ?? before] : [it.size, it.modified, now, scan];
  }
  const gone: Snapshot["gone"] = {};
  for (const [k, g] of Object.entries(prev?.gone ?? {})) if (!present.has(k) && (unseen(k) || kept(k))) gone[k] = g;
  if (prev)
    for (const [dir, names] of Object.entries(prev.files))
      for (const [name, seen] of Object.entries(names)) {
        const k = dir ? `${dir}/${name}` : name;
        if (present.has(k)) continue;
        if (unseen(k)) (files[dir] ??= {})[name] = seen;
        else if (kept(k)) gone[k] = [seen[0], seen[1], now, before];
      }
  return { version: 1, at: now, scan, files, gone };
}

/** A short sign of a snapshot's content (not its time): unchanged, it needn't be written again. */
export function snapshotSig(s: Snapshot): string {
  let h = 0x811c9dc5;
  const add = (x: string) => {
    for (let i = 0; i < x.length; i++) h = Math.imul(h ^ x.charCodeAt(i), 0x01000193);
  };
  let n = 0;
  for (const dir of Object.keys(s.files).sort())
    for (const [name, [size, m]] of Object.entries(s.files[dir]).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      add(`${dir}/${name}|${size}|${m};`);
      n++;
    }
  for (const k of Object.keys(s.gone).sort()) add(`gone:${k};`);
  return `${n}:${(h >>> 0).toString(36)}`;
}

/* ---------------- finding moved files ---------------- */

/**
 * A missing file: what is known of it, and the look it was last seen at (`lastScan`), or when
 * (`lastSeen`, from before looks were counted); neither: from before snapshots. `byName`: with
 * nothing else known, a name one of a kind on both sides is enough (a rating from before files had
 * identities); else only the same name where its neighbours went.
 */
export type Orphan = Partial<Identity> & { lastSeen?: number; lastScan?: number; byName?: boolean };

/** What a snapshot's record of a missing file says of it. */
export const goneOrphan = (g: Gone): Orphan => (g[3] != null ? { s: g[0], m: g[1], lastScan: g[3] } : { s: g[0], m: g[1], lastSeen: g[2] });

export interface MoveSearch {
  /** Keys something is kept under whose file isn't there any more. */
  orphans: Map<string, Orphan>;
  /** The files there now. */
  items: Present[];
  /** When a file was first seen at its key (see `firstSeenIn`); unknown for files from before snapshots. */
  firstSeen: (key: string) => { scan?: number; at: number } | undefined;
  /** Files with something of their own kept (a rating, your tags). */
  taken: Set<string>;
  fingerprint: (path: string) => Promise<string>;
  /** Before each missing file is looked at closely (by content): false to stop there. */
  pass?: (done: number, total: number) => Promise<boolean>;
}

/** Modified times a copy to another drive can round (FAT's two seconds). */
const SLACK = 2000;

/**
 * Files still at their key that are another picture now: the size and the time both changed since
 * the last look, and a file new at this look has the old size and time. The picture moved away and
 * its name was given to another; it is looked for as a missing file (by its own key; `findMoves`
 * never takes a key for itself). An edit in place changes a file too, but nothing like what it was
 * turns up elsewhere, so it stays the same picture. `wanted`: files with something kept.
 */
export function reusedKeys(snap: Snapshot, files: Present[], wanted: (it: Present) => boolean): Map<string, Orphan> {
  const out = new Map<string, Orphan>();
  let fresh: Map<number, Present[]> | null = null;
  for (const it of files) {
    const was = seenIn(snap, it.key);
    if (!was || was[0] === it.size || was[1] === it.modified || !wanted(it)) continue;
    // Built only when some file changed both ways.
    if (!fresh) {
      fresh = new Map();
      for (const f of files)
        if (!seenIn(snap, f.key)) {
          const list = fresh.get(f.size);
          if (list) list.push(f);
          else fresh.set(f.size, [f]);
        }
    }
    if ((fresh.get(was[0]) ?? []).some((f) => Math.abs(f.modified - was[1]) <= SLACK)) out.set(it.key, { s: was[0], m: was[1], n: fileName(it.key), lastSeen: snap.at, lastScan: snap.scan });
  }
  return out;
}

/**
 * Files moved outside the app: [old key, new key]. A file can only be where a missing one went if it
 * turned up after that one was last seen there (so a copy that was there all along never takes a
 * trashed twin's things); where that isn't known, only if it has nothing of its own kept.
 *
 * 1. Same size and modified time, or same name and modified time (sidecars change a size), or
 *    either within FAT's two seconds: one such file, wanted by no other missing file: it.
 * 2. Several: the one with the same name; else in the folder the missing file's neighbours went to;
 *    else the one with the same content, when that is known.
 * 3. Nothing known but the key (things kept before files had identities): the same name in the
 *    folder its neighbours went to; for an old rating, also a name one of a kind on both sides.
 */
export async function findMoves(input: MoveSearch): Promise<[string, string][]> {
  const claimed = new Set<string>();
  const moves: [string, string][] = [];
  const done = new Set<string>();
  const may = (it: Present, o: Orphan) => {
    if (claimed.has(it.key)) return false;
    const first = input.firstSeen(it.key);
    if (first?.scan != null && o.lastScan != null) return first.scan > o.lastScan;
    if (first != null && o.lastSeen != null) return first.at > o.lastSeen;
    return !input.taken.has(it.key);
  };
  const take = (from: string, to: Present) => {
    claimed.add(to.key);
    done.add(from);
    moves.push([from, to.key]);
  };
  // A file's content read once a look, however many missing files it could be.
  const prints = new Map<string, Promise<string>>();
  const fingerprint = (path: string) => {
    let p = prints.get(path);
    if (!p) prints.set(path, (p = input.fingerprint(path)));
    return p;
  };
  const push = <K, V>(map: Map<K, V[]>, k: K, v: V) => {
    const list = map.get(k);
    if (list) list.push(v);
    else map.set(k, [v]);
  };
  const bySize = new Map<number, Present[]>();
  const byFileName = new Map<string, Present[]>();
  const byKey = new Map<string, Present>();
  for (const i of input.items) {
    push(bySize, i.size, i);
    push(byFileName, fileName(i.key), i);
    byKey.set(i.key, i);
  }
  // What it could be, best first: the same size and time; the same name and time (a file's size here
  // is its sidecars' too, a video's .THM, .LRV or .SRT, and those get tidied away: its own time, to the
  // millisecond, and name stay); then either with the time rounded by another drive.
  const bySizeTime = (o: Orphan, key: string) => {
    const name = o.n ?? fileName(key);
    // Never itself (a name reused: the old picture is looked for elsewhere).
    const sized = (bySize.get(o.s!) ?? []).filter((i) => i.key !== key && may(i, o));
    const named = (byFileName.get(name) ?? []).filter((i) => i.key !== key && may(i, o));
    for (const list of [sized.filter((i) => i.modified === o.m), named.filter((i) => i.modified === o.m), sized.filter((i) => Math.abs(i.modified - o.m!) <= SLACK), named.filter((i) => Math.abs(i.modified - o.m!) <= SLACK)]) if (list.length) return list;
    return [];
  };

  // 1. One of a kind both ways: the only such file, and no other missing file could be it.
  const cands = new Map<string, Present[]>();
  for (const [key, o] of input.orphans) if (o.s != null && o.m != null) cands.set(key, bySizeTime(o, key));
  const wanted = new Map<string, number>();
  for (const list of cands.values()) for (const i of list) wanted.set(i.key, (wanted.get(i.key) ?? 0) + 1);
  for (const [key, list] of cands) if (list.length === 1 && wanted.get(list[0].key) === 1) take(key, list[0]);

  // Where the folders went, from the files found so far: a folder's files mostly went to one other.
  const dirMap = () => {
    const votes = new Map<string, Map<string, number>>();
    for (const [a, b] of moves) {
      const from = dirOf(a);
      const v = votes.get(from) ?? new Map<string, number>();
      v.set(dirOf(b), (v.get(dirOf(b)) ?? 0) + 1);
      votes.set(from, v);
    }
    const best = new Map<string, string>();
    for (const [from, v] of votes) {
      const [to, n] = [...v].sort((x, y) => y[1] - x[1])[0];
      const total = [...v.values()].reduce((a, b) => a + b, 0);
      if (n * 2 > total) best.set(from, to);
    }
    // A folder none of whose files was found: where its parent went, with its own name.
    const of = (dir: string): string | undefined => {
      if (best.has(dir)) return best.get(dir);
      if (!dir) return undefined;
      const up = of(dirOf(dir));
      return up == null ? undefined : `${up ? `${up}/` : ""}${fileName(dir)}`;
    };
    return of;
  };

  // 2. Several alike: by name, by where the neighbours went, by content; taken only when no other
  // missing file still comes down to the same one. Twice, as each find tells more. Stopped part way,
  // a round takes nothing (another missing file not looked at yet might come down to the same one).
  const total = input.orphans.size * 2;
  for (let round = 0; round < 2; round++) {
    const to = dirMap();
    const narrowed = new Map<string, Present[]>();
    let i = 0;
    for (const [key, o] of input.orphans) {
      if (input.pass && !(await input.pass(round * input.orphans.size + i++, total))) return moves;
      if (done.has(key) || o.s == null || o.m == null) continue;
      let list = bySizeTime(o, key);
      if (list.length > 1) {
        const name = o.n ?? fileName(key);
        const sameName = list.filter((i) => fileName(i.key) === name);
        if (sameName.length) list = sameName;
      }
      if (list.length > 1) {
        const dir = to(dirOf(key));
        const there = dir == null ? [] : list.filter((i) => dirOf(i.key) === dir);
        if (there.length) list = there;
      }
      if (list.length > 1 && o.f) {
        const hits: Present[] = [];
        for (const i of list) {
          try {
            if ((await fingerprint(i.primary)) === o.f) hits.push(i);
          } catch {
            /* unreadable: not a match */
          }
        }
        list = hits;
      }
      narrowed.set(key, list);
    }
    const wants = new Map<string, number>();
    for (const list of narrowed.values()) for (const i of list) wants.set(i.key, (wants.get(i.key) ?? 0) + 1);
    for (const [key, list] of narrowed) if (list.length === 1 && wants.get(list[0].key) === 1 && !claimed.has(list[0].key)) take(key, list[0]);
  }

  // 3. Nothing known but the key: the same name where its neighbours went, or one of a kind both sides.
  const to = dirMap();
  const free = input.items.filter((i) => !claimed.has(i.key));
  const names = new Map<string, Present[]>();
  for (const i of free) push(names, fileName(i.key), i);
  const orphanNames = new Map<string, number>();
  for (const key of input.orphans.keys()) if (!done.has(key)) orphanNames.set(fileName(key), (orphanNames.get(fileName(key)) ?? 0) + 1);
  for (const [key, o] of input.orphans) {
    if (done.has(key) || (o.s != null && o.m != null)) continue;
    const name = o.n ?? fileName(key);
    const dir = to(dirOf(key));
    const there = dir == null ? undefined : byKey.get(dir ? `${dir}/${name}` : name);
    if (there && may(there, o)) {
      take(key, there);
      continue;
    }
    if (!o.byName) continue;
    const c = (names.get(name) ?? []).filter((i) => may(i, o));
    if (c.length === 1 && orphanNames.get(fileName(key)) === 1) take(key, c[0]);
  }
  return moves;
}

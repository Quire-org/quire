import { useEffect, type RefObject } from "react";
import { create } from "zustand";
import { api } from "./api";
import { isCovered } from "./covered";
import { standings, type Pair, type Standing } from "./duels";
import { registerPending } from "./pending";
import type { MediaItem } from "./types";
import { useStore } from "../store";

/**
 * What is looked at, and how: kept with the library (in its vault when it has one), for whatever is
 * made of it later (what to show next, a score to suggest).
 *
 * Two things are kept, and they say the same:
 *
 * - **The log** (`stats.<yyyy-mm>`, a file a month): every event, only ever added to. A batch is
 *   written every quarter minute at the most: `{ t, v }`, `t` its first event's time (seconds) and
 *   `v` its events, each `[seconds after t, what, …]`. A picture or album is a number in it, not its
 *   path: `n`/`N` names one the first time (`[dt, "n", id, key]`), and a move renames it, so nothing
 *   said of it before has to be found and rewritten, and a thing looked at a thousand times costs its
 *   path once.
 *     - `s`: tiles seen in a list: `[dt, "s", where, ids]`, the ids in runs (`[5, -9]` is 5 to 9).
 *     - `v`: shown in the viewer: `[dt, "v", id, from, by, ms, video?]`. `from`: the screen it was
 *       opened from ("sort" for the queue); `by`: picked there, come to by next or prev, a jump, or
 *       the slideshow (auto); `ms`: how long it was looked at; a video: `[at, of, played, seeks, ends]`.
 *     - `r`: an album read in, and left: `[dt, "r", id, pages, seen, furthest, at, ms]`.
 *     - `m`: a picture moved (`[dt, "m", from, to]`); `M`: a folder, with all in it.
 *     - `x`: a picture gone for good; `X`: a folder.
 *     - `C`: a sitting of comparing begun (lib/duels): `[dt, "C", session, filter, order]`, the
 *       Browse filter it ran over as it was; `c`: one answer in it: `[dt, "c", session, shown, last,
 *       result]` (1: the one shown was better than the one before it, -1 worse, 0 about the same);
 *       `u`: that sitting's last answer taken back. These are kept whether the viewing statistics
 *       are on or off (they are answers given, not something noted), and through a clearing.
 * - **The summary** (`stats`): what the log adds up to, by picture, album and day. The screens read
 *   only this; it is changed as things happen and saved when the library closes (and after ten quiet
 *   minutes). It counts how many of each month's batches it holds (`through`), so that after a
 *   sitting that ended without saving it (the backend leaves a note when one begins to write), only
 *   the batches it lacks are read; lost altogether, it is made again from the logs.
 */

/** A picture or video in the summary: its number, tiles seen and when last, times opened and when last, how long on show, from where how often, and a video's place. Times in seconds. */
type ItemRow = [id: number, seen: number, lastSeen: number, opens: number, lastOpen: number, ms: number, from?: Record<string, number>, video?: VideoRow];
/** Where a video was last stopped, the furthest it was stopped at, its length, seconds played in all, skips, and times it reached its end. */
type VideoRow = [at: number, furthest: number, of: number, played: number, seeks: number, ends: number];
/** An album: its number, times read in and when last, how long, its pages then, the furthest page reached and the one last left on (from 1). */
type AlbumRow = [id: number, reads: number, lastRead: number, ms: number, pages: number, furthest: number, at: number];

export interface StatsDoc {
  version: 2;
  /** The next number to give a picture or album. */
  next: number;
  /** Month → how many of its log's batches are in here. */
  through: Record<string, number>;
  /** How much was written to the logs. */
  bytes: number;
  items: Record<string, ItemRow>;
  albums: Record<string, AlbumRow>;
  /** Day (`yyyymmdd`, as the reader's clock had it) → ms on show. */
  days: Record<string, number>;
  /** Pictures compared two at a time: every answer, and the sittings they were given in. */
  duels?: Duels;
}

interface Duels {
  /** The next sitting's number. */
  next: number;
  /** Sitting → when it began (seconds), the Browse filter it ran over, and its order. */
  sessions: Record<string, [t: number, filter: unknown, order: string]>;
  pairs: Pair[];
}

type By = "pick" | "next" | "prev" | "jump" | "auto";
type Video = { at: number; of: number; played: number; seeks: number; ends: number };
/** What happened, as the app says it. */
export type StatEvent =
  | { e: "seen"; k: string; in: string }
  | { e: "view"; k: string; from: string; by: By; ms: number; video?: Video }
  | { e: "read"; k: string; pages: number; seen: number; furthest: number; at: number; ms: number }
  | { e: "duel"; s: number; filter: unknown; order: string; a: string; b: string; r: 1 | 0 | -1 }
  | { e: "duel-undo"; s: number }
  | { e: "moved"; pairs: [string, string][] }
  | { e: "gone"; keys: string[]; folders: string[] };

/** An event as the log has it, less its time. */
type Logged =
  | [e: "n" | "N", id: number, key: string]
  | [e: "s", where: string, ids: number[]]
  | [e: "v", id: number, from: string, by: By, ms: number, video?: [at: number, of: number, played: number, seeks: number, ends: number]]
  | [e: "r", id: number, pages: number, seen: number, furthest: number, at: number, ms: number]
  | [e: "C", session: number, filter: unknown, order: string]
  | [e: "c", session: number, shown: number, last: number, result: number]
  | [e: "u", session: number]
  | [e: "m" | "M", from: string, to: string]
  | [e: "x" | "X", key: string];

/** On unless the library says otherwise (Settings). */
export const statsOn = () => useStore.getState().library?.settings?.stats !== false;

const fresh = (): StatsDoc => ({ version: 2, next: 1, through: {}, bytes: 0, items: {}, albums: {}, days: {} });
const pad = (n: number) => String(n).padStart(2, "0");
const monthOf = (sec: number) => ((d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`)(new Date(sec * 1000));
export const dayOf = (ms: number) => ((d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`)(new Date(ms));

/* ---------- numbers in runs ---------- */

/** Numbers in order, three or more in a row as their first and (negative) last: `[5, 6, 7, 9]` is `[5, -7, 9]`. */
export function runs(ids: number[]): number[] {
  const sorted = [...ids].sort((a, b) => a - b);
  const out: number[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    if (j - i >= 2) out.push(sorted[i], -sorted[j]);
    else out.push(...sorted.slice(i, j + 1));
    i = j + 1;
  }
  return out;
}

/** `runs`, undone. */
export function unruns(list: number[]): number[] {
  const out: number[] = [];
  for (const n of list) {
    if (n < 0 && out.length) for (let v = out[out.length - 1] + 1; v <= -n; v++) out.push(v);
    else out.push(n);
  }
  return out;
}

/* ---------- the summary, changed by an event ---------- */

/** The summary of the open library with what finds a picture or album by its number, and what waits to be written to the log (each with its time, seconds). */
interface Open {
  root: string;
  doc: StatsDoc;
  items: Map<number, string>;
  albums: Map<number, string>;
  out: [t: number, ...Logged][];
  /** Nothing added to the log since the summary was saved: the next batch is the first. */
  first: boolean;
  /** The summary has what its saved copy hasn't. */
  dirty: boolean;
  /** The saved summary is a later version's: it is never saved over (the log still takes what happens). */
  newer: boolean;
  /** This sitting's comparing: when each began (ms) → its number in the log. */
  sessions: Map<number, number>;
  /** Counts up as the comparisons change: what is worked out from them is worked out again. */
  duelRev: number;
  /** Which pictures have been set against each other, by the numbers they have (`a b`, both ways): added to as answers come, made again (null) after anything else. */
  met: Set<string> | null;
}

const duelsOf = (d: StatsDoc): Duels => (d.duels ??= { next: 1, sessions: {}, pairs: [] });

const under = (key: string, folder: string) => key === folder || key.startsWith(`${folder}/`);

function mergeItems(into: ItemRow, from: ItemRow): ItemRow {
  const where = { ...into[6] };
  for (const [f, n] of Object.entries(from[6] ?? {})) where[f] = (where[f] ?? 0) + n;
  // A video's place is the later one's; what was played adds up.
  const [a, b] = into[4] >= from[4] ? [into[7], from[7]] : [from[7], into[7]];
  const video: VideoRow | undefined = a && b ? [a[0], Math.max(a[1], b[1]), a[2], a[3] + b[3], a[4] + b[4], a[5] + b[5]] : (a ?? b);
  const row: ItemRow = [into[0], into[1] + from[1], Math.max(into[2], from[2]), into[3] + from[3], Math.max(into[4], from[4]), into[5] + from[5]];
  if (Object.keys(where).length || video) row.push(where);
  if (video) row.push(video);
  return row;
}
const mergeAlbums = (into: AlbumRow, from: AlbumRow): AlbumRow => {
  const last = into[2] >= from[2] ? into : from;
  return [into[0], into[1] + from[1], last[2], into[3] + from[3], last[4], Math.max(into[5], from[5]), last[6]];
};

/** A row under a new key: what the number it had finds from now on; one there already takes it in. */
function rekey<R extends ItemRow | AlbumRow>(rows: Record<string, R>, byId: Map<number, string>, from: string, to: string, merge: (into: R, from: R) => R, merged?: (from: number, into: number) => void) {
  const row = rows[from];
  if (!row || from === to) return;
  delete rows[from];
  if (rows[to]) merged?.(row[0], rows[to][0]);
  rows[to] = rows[to] ? merge(rows[to], row) : row;
  byId.set(row[0], to);
}

/** One event of the log, taken into the summary. */
function apply(o: Open, t: number, ev: Logged) {
  const d = o.doc;
  // Two pictures that became one (one moved onto the other): what was said of either is said of it.
  const asOne = (from: number, into: number) => {
    for (const p of d.duels?.pairs ?? []) ((p[2] = p[2] === from ? into : p[2]), (p[3] = p[3] === from ? into : p[3]));
    o.duelRev++;
    o.met = null;
  };
  switch (ev[0]) {
    case "C": {
      const duels = duelsOf(d);
      duels.sessions[ev[1]] = [t, ev[2], ev[3]];
      duels.next = Math.max(duels.next, ev[1] + 1);
      break;
    }
    case "c":
      duelsOf(d).pairs.push([t, ev[1], ev[2], ev[3], ev[4]]);
      o.met?.add(`${ev[2]} ${ev[3]}`).add(`${ev[3]} ${ev[2]}`);
      o.duelRev++;
      break;
    case "u": {
      const pairs = d.duels?.pairs;
      if (pairs?.length && pairs[pairs.length - 1][1] === ev[1]) (pairs.pop(), o.duelRev++, (o.met = null));
      break;
    }
    case "n":
      d.items[ev[2]] ??= [ev[1], 0, 0, 0, 0, 0];
      o.items.set(ev[1], ev[2]);
      d.next = Math.max(d.next, ev[1] + 1);
      break;
    case "N":
      d.albums[ev[2]] ??= [ev[1], 0, 0, 0, 0, 0, 0];
      o.albums.set(ev[1], ev[2]);
      d.next = Math.max(d.next, ev[1] + 1);
      break;
    case "s":
      for (const id of unruns(ev[2])) {
        const row = d.items[o.items.get(id) ?? ""];
        if (row) (row[1]++, (row[2] = t));
      }
      break;
    case "v": {
      const row = d.items[o.items.get(ev[1]) ?? ""];
      if (!row) break;
      row[3]++;
      row[4] = t;
      row[5] += ev[4];
      const where = (row[6] ??= {});
      where[ev[2]] = (where[ev[2]] ?? 0) + 1;
      const v = ev[5];
      const had = row[7];
      if (v) row[7] = [v[0], Math.max(had?.[1] ?? 0, v[0]), v[1], (had?.[3] ?? 0) + v[2], (had?.[4] ?? 0) + v[3], (had?.[5] ?? 0) + v[4]];
      const day = dayOf(t * 1000);
      d.days[day] = (d.days[day] ?? 0) + ev[4];
      break;
    }
    case "r": {
      const row = d.albums[o.albums.get(ev[1]) ?? ""];
      if (row) (row[1]++, (row[2] = t), (row[3] += ev[6]), (row[4] = ev[2]), (row[5] = Math.max(row[5], ev[4])), (row[6] = ev[5]));
      break;
    }
    case "m":
      rekey(d.items, o.items, ev[1], ev[2], mergeItems, asOne);
      o.duelRev++;
      break;
    case "M":
      for (const k of Object.keys(d.items)) if (under(k, ev[1])) rekey(d.items, o.items, k, ev[2] + k.slice(ev[1].length), mergeItems, asOne);
      o.duelRev++;
      for (const k of Object.keys(d.albums)) if (under(k, ev[1])) rekey(d.albums, o.albums, k, ev[2] + k.slice(ev[1].length), mergeAlbums);
      break;
    case "x":
      delete d.items[ev[1]];
      o.duelRev++;
      break;
    case "X":
      o.duelRev++;
      for (const k of Object.keys(d.items)) if (under(k, ev[1])) delete d.items[k];
      for (const k of Object.keys(d.albums)) if (under(k, ev[1])) delete d.albums[k];
      break;
  }
}

/** Which of these folders (or albums) anything in the summary is under: one pass over it, whatever their number. */
function touched(o: Open, folders: string[]): Set<string> {
  const asked = new Set(folders);
  const hit = new Set<string>();
  if (!asked.size) return hit;
  for (const rows of [o.doc.items, o.doc.albums])
    for (const key of Object.keys(rows)) for (let i = key.length; i > 0; i = key.lastIndexOf("/", i - 1)) if (asked.has(key.slice(0, i))) hit.add(key.slice(0, i));
  return hit;
}

/** What happened, as the log's events: taken into the summary and kept to be written. */
function take(o: Open, at: number, ev: StatEvent) {
  const t = Math.floor(at / 1000);
  const emit = (e: Logged) => (apply(o, t, e), o.out.push([t, ...e]));
  const item = (key: string) => o.doc.items[key]?.[0] ?? (emit(["n", o.doc.next, key]), o.doc.items[key][0]);
  // With the viewing statistics off, moves are still followed for what was compared (and nothing else is there to follow).
  if ((ev.e === "moved" || ev.e === "gone") && !statsOn() && !o.doc.duels?.pairs.length) return;
  switch (ev.e) {
    case "seen":
      emit(["s", ev.in, [item(ev.k)]]);
      break;
    case "duel": {
      const [a, b] = [item(ev.a), item(ev.b)];
      let session = o.sessions.get(ev.s);
      // A sitting is written at its first answer: one left without any leaves nothing.
      if (session === undefined) {
        session = duelsOf(o.doc).next;
        o.sessions.set(ev.s, session);
        emit(["C", session, ev.filter, ev.order]);
      }
      emit(["c", session, a, b, ev.r]);
      break;
    }
    case "duel-undo": {
      const session = o.sessions.get(ev.s);
      if (session !== undefined) emit(["u", session]);
      break;
    }
    case "view": {
      const v = ev.video;
      emit(v ? ["v", item(ev.k), ev.from, ev.by, ev.ms, [v.at, v.of, v.played, v.seeks, v.ends]] : ["v", item(ev.k), ev.from, ev.by, ev.ms]);
      break;
    }
    case "read":
      emit(["r", o.doc.albums[ev.k]?.[0] ?? (emit(["N", o.doc.next, ev.k]), o.doc.albums[ev.k][0]), ev.pages, ev.seen, ev.furthest, ev.at, ev.ms]);
      break;
    case "moved": {
      // A picture known here by that very name is one picture moved; anything else may be a folder.
      const rest = ev.pairs.filter(([from, to]) => from !== to && !(o.doc.items[from] && (emit(["m", from, to]), true)));
      const hit = touched(o, rest.map(([from]) => from));
      for (const [from, to] of rest) if (hit.has(from)) emit(["M", from, to]);
      break;
    }
    case "gone": {
      for (const k of ev.keys) if (o.doc.items[k]) emit(["x", k]);
      const hit = touched(o, [...ev.folders.map((f) => f.replace(/\/+$/, "")), ...ev.keys]);
      for (const f of hit) emit(["X", f]);
      break;
    }
  }
}

/* ---------- reading and writing ---------- */

/** How long events wait at the most before they are written, and how long nothing has to happen before the summary is saved. */
const LOG_EVERY = 15_000;
const SUMMARY_AFTER = 10 * 60_000;

let open: Open | null = null;
let opening: { root: string; promise: Promise<Open>; id: object } | null = null;
/** What happened before the summary was read. */
let inbox: { root: string; at: number; ev: StatEvent }[] = [];
let logTimer: ReturnType<typeof setTimeout> | null = null;
let summaryTimer: ReturnType<typeof setTimeout> | null = null;
/** One thing written at a time: a batch is never added while the summary that counts the batches is being saved. */
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
};

/** Counts up as the summary changes: what shows it follows. */
const useRev = create<{ rev: number }>(() => ({ rev: 0 }));
const changed = () => useRev.setState((s) => ({ rev: s.rev + 1 }));

/** A saved summary, if it is one this version reads; `newer`: a later version's, to leave as it is. */
function parsed(text: string | null | undefined): StatsDoc | "newer" | null {
  if (!text) return null;
  try {
    const d = JSON.parse(text) as StatsDoc;
    if (d && typeof d.version === "number" && d.version > 2) return "newer";
    return d && d.version === 2 && d.items && d.albums && d.days && d.through && Number.isFinite(d.next) ? d : null;
  } catch {
    return null;
  }
}

/** The summary of a library, read (and what its log has that it lacks taken in). */
function ensure(root: string): Promise<Open> {
  if (open?.root === root) return Promise.resolve(open);
  if (opening?.root === root) return opening.promise;
  open = null;
  const id = {};
  const promise = (async () => {
    const start = (await api.statsStart(root)) ?? { text: null, open: false, months: [] };
    const read = parsed(start.text);
    const saved = read === "newer" ? null : read;
    const doc = saved ?? fresh();
    const o: Open = { root, doc, items: new Map(Object.entries(doc.items).map(([k, r]) => [r[0], k])), albums: new Map(Object.entries(doc.albums).map(([k, r]) => [r[0], k])), out: [], first: !start.open, dirty: false, newer: read === "newer", sessions: new Map(), duelRev: 0, met: null };
    // The last sitting ended without saving it, or there is no summary this version reads (none, one that
    // doesn't parse, a later version's): each month's batches past those it has, all of them for a fresh one.
    if (start.open || !saved)
      for (const month of [...start.months].sort()) {
        const from = doc.through[month] ?? 0;
        const batches = await api.statsTail(root, month, from, start.open);
        for (const text of batches ?? []) {
          try {
            const b = JSON.parse(text) as { t: number; v: [number, ...Logged][] };
            for (const [dt, ...ev] of b.v) apply(o, b.t + dt, ev);
          } catch {
            // A batch that doesn't read is passed over: it still counts as one of the month's.
          }
          doc.bytes += text.length;
        }
        if (batches?.length) ((doc.through[month] = from + batches.length), (o.dirty = true));
      }
    if (opening?.id !== id) throw new Error("another library was opened");
    open = o;
    opening = null;
    // What happened meanwhile.
    for (const e of inbox) if (e.root === root) take(o, e.at, e.ev);
    inbox = [];
    if (o.out.length || o.dirty) schedule();
    changed();
    return o;
  })();
  opening = { root, promise, id };
  promise.catch(() => opening?.id === id && (opening = null));
  return promise;
}

/** What waits, written to its month's log as one batch: tiles seen one after the other in the same list, as one event. */
async function append(o: Open) {
  if (!o.out.length) return;
  const events = o.out.slice();
  const base = events[0][0];
  const v: [number, ...Logged][] = [];
  const seenIn = new Map<string, number>();
  for (const [t, ...ev] of events) {
    if (ev[0] === "s") {
      // With the tiles seen before it in that list: after the names it needs, at the first one's time.
      const at = seenIn.get(ev[1]);
      if (at !== undefined) {
        const [first] = v.splice(at, 1) as [[number, "s", string, number[]]];
        for (const [w, i] of seenIn) if (i > at) seenIn.set(w, i - 1);
        v.push([first[0], "s", ev[1], [...first[3], ...ev[2]]]);
      } else v.push([t - base, ...ev]);
      seenIn.set(ev[1], v.length - 1);
    } else {
      // A move or something gone in between: what was seen before it and after it stay apart.
      if (ev[0] !== "n" && ev[0] !== "N") seenIn.clear();
      v.push([t - base, ...ev]);
    }
  }
  for (const e of v) if (e[1] === "s") e[3] = runs(unruns(e[3]));
  const text = JSON.stringify({ t: base, v });
  const month = monthOf(base);
  await api.statsAppend(o.root, month, text, o.first);
  o.out.splice(0, events.length);
  o.first = false;
  o.doc.through[month] = (o.doc.through[month] ?? 0) + 1;
  o.doc.bytes += text.length;
  o.dirty = true;
}

/** The log written up to now, then the summary saved with it (the note that it was behind goes). */
async function checkpoint(o: Open) {
  // Until nothing waits: what happens while a batch is written is in the summary already, and has to be in the log it counts.
  do await append(o);
  while (o.out.length);
  if (!o.dirty || o.newer) return;
  const text = JSON.stringify(o.doc);
  o.dirty = false;
  try {
    await api.statsSave(o.root, text);
    o.first = true;
  } catch (e) {
    o.dirty = true;
    throw e;
  }
}

function schedule() {
  // The log: a quarter minute after the first thing that waits, however much follows it.
  logTimer ??= setTimeout(() => {
    logTimer = null;
    const o = open;
    if (o) void serial(() => append(o)).catch(() => schedule());
  }, LOG_EVERY);
  // The summary: once it has been quiet for a while.
  if (summaryTimer) clearTimeout(summaryTimer);
  summaryTimer = setTimeout(() => {
    summaryTimer = null;
    const o = open;
    if (o) void serial(() => checkpoint(o)).catch(() => {});
  }, SUMMARY_AFTER);
}

const stopTimers = () => {
  if (logTimer) clearTimeout(logTimer);
  if (summaryTimer) clearTimeout(summaryTimer);
  logTimer = summaryTimer = null;
};

// One of the library's saves: written when it closes, another opens, or the window goes.
registerPending("stats", {
  async flush() {
    const o = open ?? (opening ? await opening.promise.catch(() => null) : null);
    // (After the reading, which sets them going when something waited for it.)
    stopTimers();
    if (o) await serial(() => checkpoint(o));
  },
  cancel() {
    stopTimers();
    inbox = [];
    open = null;
    opening = null;
  },
});

/** Something happened (`at`: when, ms; now unless said). */
export function stat(ev: StatEvent, at = Date.now()) {
  const root = useStore.getState().root;
  // Comparisons are answers given: kept whatever the viewing statistics are set to. (Moves: see `take`.)
  const always = ev.e === "duel" || ev.e === "duel-undo" || ev.e === "moved" || ev.e === "gone";
  if (!root || (!always && !statsOn())) return;
  if (open?.root === root) {
    take(open, at, ev);
    changed();
    schedule();
  } else {
    inbox = [...inbox.filter((e) => e.root === root), { root, at, ev }];
    void ensure(root).catch(() => {});
  }
}

/**
 * Everything kept about viewing gone: the summary, the logs, and what waited to be written. The
 * comparisons stay: they are written again, with the pictures they name, as a log of their own.
 */
export async function clearStats() {
  const root = useStore.getState().root;
  if (!root) return;
  await serial(async () => {
    stopTimers();
    const was = open?.root === root ? open : await ensure(root).catch(() => null);
    const duels = was?.doc.duels;
    await api.statsClear(root);
    inbox = [];
    opening = null;
    const o: Open = (open = { root, doc: fresh(), items: new Map(), albums: new Map(), out: [], first: true, dirty: false, newer: false, sessions: new Map(was?.sessions), duelRev: (was?.duelRev ?? 0) + 1, met: null });
    if (!duels?.pairs.length || !was) return;
    const write = (t: number, e: Logged) => (apply(o, t, e), o.out.push([t, ...e]));
    const t0 = duels.pairs[0][0];
    // Each compared picture by the number it had, then the sittings and their answers at their own times.
    for (const id of new Set(duels.pairs.flatMap((p) => [p[2], p[3]]))) {
      const key = was.items.get(id);
      if (key) write(t0, ["n", id, key]);
    }
    for (const [session, [t, filter, order]] of Object.entries(duels.sessions)) if (duels.pairs.some((p) => p[1] === Number(session))) write(Math.max(t0, t), ["C", Number(session), filter, order]);
    for (const [t, session, a, b, r] of duels.pairs) write(t, ["c", session, a, b, r]);
    o.doc.next = Math.max(o.doc.next, was.doc.next);
    o.out.sort((x, y) => x[0] - y[0]);
    await checkpoint(o);
  });
  changed();
}

/* ---------- for the screens ---------- */

/** The open library's summary as it is now (changed in place: `rev` says when), or null while it is read. */
export function useStatsDoc(): { doc: StatsDoc; rev: number } | null {
  const root = useStore((s) => s.root);
  const rev = useRev((s) => s.rev);
  useEffect(() => {
    if (root) void ensure(root).catch(() => {});
  }, [root]);
  return root && open?.root === root ? { doc: open.doc, rev } : null;
}

export interface ItemStats {
  seen: number;
  /** When, ms. */
  lastSeen?: number;
  opens: number;
  lastOpen?: number;
  from: Record<string, number>;
  ms: number;
  video?: { at: number; furthest: number; of: number; played: number; seeks: number; ends: number };
}
export interface AlbumStats {
  reads: number;
  lastRead: number;
  ms: number;
  pages: number;
  furthest: number;
  at: number;
}

/** What is known of a picture or video: undefined while the summary is read, null when nothing is. */
export function useItemStats(key: string): ItemStats | null | undefined {
  const s = useStatsDoc();
  if (!s) return undefined;
  const r = s.doc.items[key];
  if (!r || (!r[1] && !r[3])) return null;
  const v = r[7];
  return { seen: r[1], lastSeen: r[2] ? r[2] * 1000 : undefined, opens: r[3], lastOpen: r[4] ? r[4] * 1000 : undefined, from: r[6] ?? {}, ms: r[5], video: v && { at: v[0], furthest: v[1], of: v[2], played: v[3], seeks: v[4], ends: v[5] } };
}

/** What is known of an album's reading. */
export function useAlbumStats(key: string): AlbumStats | null | undefined {
  const s = useStatsDoc();
  if (!s) return undefined;
  const r = s.doc.albums[key];
  return r?.[1] ? { reads: r[1], lastRead: r[2] * 1000, ms: r[3], pages: r[4], furthest: r[5], at: r[6] } : null;
}

/* ---------- compared ---------- */

/** What the comparisons add up to, by picture (as it is named now): worked out when asked for after they changed, from where each stood before. */
let duelCache: { o: Open; rev: number; by: Map<string, Standing> } | null = null;
function standingsNow(): Map<string, Standing> {
  const o = open;
  if (!o) return new Map();
  if (duelCache?.o === o && duelCache.rev === o.duelRev) return duelCache.by;
  // One gone for good keeps its place in the sums (what beat it still did) under its number.
  const name = (id: number) => ((k) => (k !== undefined && o.doc.items[k] ? k : `\n${id}`))(o.items.get(id));
  const by = standings(
    (o.doc.duels?.pairs ?? []).map(([, , a, b, r]) => [name(a), name(b), r] as const),
    duelCache?.o === o ? duelCache.by : undefined,
  );
  for (const k of [...by.keys()]) if (k.startsWith("\n")) by.delete(k);
  duelCache = { o, rev: o.duelRev, by };
  return by;
}

/** Where a picture stands among those compared, if it has been. */
export const duelStanding = (key: string): Standing | undefined => standingsNow().get(key);

/** Whether two pictures have been set against each other: asked at every answer while comparing, so kept as the answers come, not worked out from them all. */
export function haveMet(a: string, b: string): boolean {
  const o = open;
  if (!o) return false;
  o.met ??= new Set((o.doc.duels?.pairs ?? []).flatMap(([, , x, y]) => [`${x} ${y}`, `${y} ${x}`]));
  const [x, y] = [o.doc.items[a]?.[0], o.doc.items[b]?.[0]];
  return x !== undefined && y !== undefined && o.met.has(`${x} ${y}`);
}

export interface ItemDuels extends Standing {
  /** Of how many compared (of its kind), and the share of them it stands above. */
  of: number;
  above: number;
}

/** What comparing says of a picture or video: undefined while the summary is read, null when it was never compared. `alike` says which others to count it among (its kind). */
export function useItemDuels(key: string, alike?: (key: string) => boolean): ItemDuels | null | undefined {
  const s = useStatsDoc();
  if (!s) return undefined;
  const by = standingsNow();
  const mine = by.get(key);
  if (!mine) return null;
  let of = 0;
  let below = 0;
  for (const [k, other] of by) {
    if (k === key || (alike && !alike(k))) continue;
    of++;
    if (other.score < mine.score) below++;
  }
  return { ...mine, of: of + 1, above: of ? below / of : 0 };
}

/* ---------- seen in a list ---------- */

/** How long a tile is on screen before it counts as seen, and how long before it counts again in the same list. */
const SEEN_MS = 500;
const SEEN_AGAIN_MS = 30 * 60_000;
const seenAt = new Map<string, number>();
const tiles = new WeakMap<Element, { key: string; where: string; timer?: ReturnType<typeof setTimeout> }>();
let observer: IntersectionObserver | null = null;

function onTiles(entries: IntersectionObserverEntry[]) {
  for (const en of entries) {
    const tile = tiles.get(en.target);
    if (!tile) continue;
    if (!en.isIntersecting) {
      clearTimeout(tile.timer);
      tile.timer = undefined;
    } else if (!tile.timer) {
      tile.timer = setTimeout(() => {
        tile.timer = undefined;
        // Behind the lock of an idle vault nobody sees it.
        if (isCovered()) return;
        const id = `${tile.where}\n${tile.key}`;
        const now = Date.now();
        if (now - (seenAt.get(id) ?? 0) < SEEN_AGAIN_MS) return;
        seenAt.set(id, now);
        stat({ e: "seen", k: tile.key, in: tile.where });
      }, SEEN_MS);
    }
  }
}

/** A tile in a list (`where`: "browse"), seen once at least half of it has been on screen for half a second. */
export function useSeen(ref: RefObject<Element | null>, key: string, where: string | undefined) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !where || typeof IntersectionObserver === "undefined") return;
    observer ??= new IntersectionObserver(onTiles, { threshold: 0.5 });
    const tile: { key: string; where: string; timer?: ReturnType<typeof setTimeout> } = { key, where };
    tiles.set(el, tile);
    observer.observe(el);
    return () => {
      clearTimeout(tile.timer);
      observer?.unobserve(el);
      tiles.delete(el);
    };
  }, [ref, key, where]);
}

/* ---------- shown in the viewer ---------- */

/** A step in a video's time longer than this isn't playing: it was skipped to. */
const PLAYING_STEP = 1.5;
/** Shown this long, it was looked at (flicked past sooner, it wasn't). */
const LOOKED_MS = 700;
/** With nothing playing and no key, pointer or touch for this long, nobody is looking any more. */
const IDLE_MS = 2 * 60_000;
const ACTIVITY = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * How long something is looked at: while the window is in front and shown, and someone is there (a
 * key, the pointer or a touch in the last two minutes, or something playing by itself: `still` says
 * when nothing is). Left open behind another window, or walked away from, it doesn't count.
 */
function watch(still: () => boolean) {
  let total = 0;
  let since: number | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (since !== null) total += performance.now() - since;
    since = null;
    clearTimeout(idle);
    idle = undefined;
  };
  const tire = () => {
    clearTimeout(idle);
    idle = setTimeout(() => (still() ? stop() : tire()), IDLE_MS);
  };
  let tired = 0;
  const go = () => {
    if (document.hidden || !document.hasFocus()) return;
    const now = performance.now();
    since ??= now;
    // The pointer moving says so many times a second: the wait is begun again a few times a minute at the most.
    if (now - tired < 5000 && idle !== undefined) return;
    tired = now;
    tire();
  };
  const shown = () => (document.hidden ? stop() : go());
  document.addEventListener("visibilitychange", shown);
  window.addEventListener("blur", stop);
  window.addEventListener("focus", go);
  for (const e of ACTIVITY) window.addEventListener(e, go, { capture: true, passive: true });
  go();
  return {
    ms: () => Math.round(total + (since !== null ? performance.now() - since : 0)),
    /** From nothing again: what was counted has been said. */
    again: () => ((total = 0), since !== null && (since = performance.now())),
    end() {
      stop();
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("blur", stop);
      window.removeEventListener("focus", go);
      for (const e of ACTIVITY) window.removeEventListener(e, go, { capture: true });
    },
  };
}

/** The viewer's last item and where it was in its list, while the viewer stays open. */
let lastShown: { queue: unknown; index: number } | null = null;
/** The album being read in: its pages shown so far, the one last shown, and how long in all. */
let reading: { album: string; pages: number; seen: Set<number>; at: number; ms: number } | null = null;
function doneReading() {
  if (reading?.seen.size) stat({ e: "read", k: reading.album, pages: reading.pages, seen: reading.seen.size, furthest: Math.max(...reading.seen) + 1, at: reading.at + 1, ms: Math.round(reading.ms) });
  reading = null;
}
/** What is on show, said as far as it has got (the app is about to go, or to sleep). */
let sayShown: (() => void) | null = null;

/** Before the window or the library closes, or the app goes to the back: what is on show and the album being read are noted as they stand. */
export function statsClosing() {
  sayShown?.();
  doneReading();
}

/** The item on show in the viewer: noted when it goes (if it was looked at at all), with how it was come to, for how long and, a video, how far. */
export function useViewStats(current: MediaItem | undefined, videoRef: RefObject<HTMLVideoElement | null>) {
  const key = current?.key;
  useEffect(() => {
    if (!current) return;
    const st = useStore.getState();
    // Picked from a list; else come to in the viewer: a step in its list, the slideshow's, a jump, or
    // (the list itself changed: one was filed away in Sort) the one that came up next.
    const before = lastShown;
    lastShown = { queue: st.queue, index: st.index };
    const step = before?.queue === st.queue ? st.index - before.index : null;
    const by: By = !before ? "pick" : step === null ? "next" : step === 1 ? (st.slideshow.playing ? "auto" : "next") : step === -1 ? "prev" : "jump";
    const from = st.source.kind === "unsorted" ? "sort" : st.viewerBack;
    // An album's page: read on in it, or another album begun (the one before is left).
    const ofAlbum = current.albumKey ? st.queue.filter((i) => i.albumKey === current.albumKey) : [];
    if (reading && reading.album !== current.albumKey) doneReading();
    if (current.albumKey) reading ??= { album: current.albumKey, pages: ofAlbum.length, seen: new Set(), at: 0, ms: 0 };
    const page = ofAlbum.indexOf(current);

    let began = Date.now();
    let looked = false;
    const timer = setTimeout(() => (looked = true), LOOKED_MS);
    const v = { at: 0, of: 0, played: 0, seeks: 0, ends: 0, last: null as number | null };
    let el: HTMLVideoElement | null = null;
    let round = false;
    const time = watch(() => !(el && !el.paused && !el.ended) && !useStore.getState().slideshow.playing);
    const onTime = () => {
      if (!el) return;
      const t = el.currentTime;
      if (v.last !== null) {
        const d = t - v.last;
        if (d > 0 && d < PLAYING_STEP) v.played += d;
        // Back at its start from its end: played through, and going round again.
        else if (d < 0 && v.of > 0 && v.last > v.of - PLAYING_STEP && t < PLAYING_STEP) v.ends++, (round = true);
      }
      v.last = t;
      v.at = t;
      if (Number.isFinite(el.duration)) v.of = el.duration;
    };
    const onSeeked = () => {
      if (!el) return;
      // Going round again isn't skipping about (told here or by its time, whichever comes first).
      if (round) return void (round = false);
      const t = el.currentTime;
      if (t < PLAYING_STEP && v.of > 0 && v.at > v.of - PLAYING_STEP) v.ends++, (v.last = v.at = t);
      else v.seeks++, (v.last = null);
    };
    const onEnded = () => v.ends++;
    // The video comes with the item: there once this has been drawn.
    const attach =
      current.kind === "video"
        ? setTimeout(() => {
            el = videoRef.current;
            el?.addEventListener("timeupdate", onTime);
            el?.addEventListener("seeked", onSeeked);
            el?.addEventListener("ended", onEnded);
          }, 0)
        : undefined;
    const tenths = (n: number) => Math.round(n * 10) / 10;
    /** What was looked at so far, said; counting starts again from here. */
    const say = () => {
      if (!looked) return;
      const ms = time.ms();
      stat({ e: "view", k: current.key, from, by, ms, ...(v.of > 0 ? { video: { at: tenths(v.at), of: tenths(v.of), played: tenths(v.played), seeks: v.seeks, ends: v.ends } } : {}) }, began);
      if (reading && reading.album === current.albumKey && page >= 0) (reading.seen.add(page), (reading.at = page), (reading.ms += ms));
      began = Date.now();
      time.again();
      Object.assign(v, { played: 0, seeks: 0, ends: 0 });
      // Said once: only looked at again (the app came back) is it said again.
      looked = false;
    };
    sayShown = say;
    const back = () => !document.hidden && (looked = true);
    document.addEventListener("visibilitychange", back);
    return () => {
      clearTimeout(timer);
      clearTimeout(attach);
      say();
      time.end();
      if (sayShown === say) sayShown = null;
      document.removeEventListener("visibilitychange", back);
      el?.removeEventListener("timeupdate", onTime);
      el?.removeEventListener("seeked", onSeeked);
      el?.removeEventListener("ended", onEnded);
    };
    // One look for each item come to (by its key), timed from then: the same one changing isn't another look.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // The viewer closed: the next one shown is picked, not come to; an album being read is left.
  useEffect(() => () => ((lastShown = null), doneReading()), []);
}

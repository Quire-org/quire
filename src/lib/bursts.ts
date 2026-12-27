import { colourOverlap, hamming, hexToH64, type CachedSig } from "./dupes";
import type { CaptureInfo } from "./types";

/**
 * Bursts: shots taken a moment apart by one camera, to choose from (keep one or a few, the rest go to
 * the trash). Unlike a series (alike on purpose, all kept) or a duplicate (the same picture twice).
 *
 * What tells one, surest first:
 * 1. The camera says so: an iPhone gives every shot of a burst the same burst id.
 * 2. Time: shots from one camera, each at most `gap` after the one before (chained, so a long burst
 *    stays one). With the fraction of a second when the file has it, whole seconds when not.
 * 3. Looks only split a chain, where the scene changes between two neighbours (swung to someone
 *    else within the second): their colours and their pHash must both differ a lot. Frames of one
 *    burst differ too (the subject moves, an export may be cropped its own way), so looks never
 *    join pictures into a burst and split only on a clear change.
 * A picture without a time in its file is in no burst: guessed from looks alone, a whole event in
 * one place would come out as one.
 */

/** Shots at most this far apart (seconds) are one burst, unless set otherwise. */
export const BURST_GAP_S = 2;

/** Colours sharing less than this (0–1) and… */
const SCENE_COLOUR = 0.55;
/** …a pHash this far apart (of 64 bits) at least: another scene. */
const SCENE_PHASH = 30;
/** Without colours, the pHash alone has to be this far apart. */
const SCENE_PHASH_ONLY = 36;

export interface Shot {
  key: string;
  capture: CaptureInfo;
  phash?: string;
  colour?: string;
}

/** Whether `b`, taken just after `a`, is another scene: both its colours and its looks clearly differ. */
export function sceneChanged(a: Shot, b: Shot): boolean {
  const d = a.phash && b.phash ? hamming(hexToH64(a.phash), hexToH64(b.phash)) : null;
  if (a.colour && b.colour) return colourOverlap(a.colour, b.colour) < SCENE_COLOUR && (d === null || d >= SCENE_PHASH);
  return d !== null && d >= SCENE_PHASH_ONLY;
}

/** Whether `b` was taken within `gapS` seconds after `a` (whole seconds when either lacks the fraction). */
function soonAfter(a: CaptureInfo, b: CaptureInfo, gapS: number): boolean {
  if (a.subsec && b.subsec) return b.at - a.at <= gapS * 1000;
  return Math.floor(b.at / 1000) - Math.floor(a.at / 1000) <= gapS;
}

/** Onto the list under `key`, in place (a copy each time would cost the square of a library's size). */
function addTo(lists: Map<string, Shot[]>, key: string, s: Shot) {
  const list = lists.get(key);
  if (list) list.push(s);
  else lists.set(key, [s]);
}

/** The bursts among `shots`: each in the order taken, two shots at least; the bursts in the order taken. */
export function findBursts(shots: readonly Shot[], gapS = BURST_GAP_S): string[][] {
  const bursts: Shot[][] = [];
  // 1. What the camera marked as one burst.
  const marked = new Map<string, Shot[]>();
  for (const s of shots) if (s.capture.burst) addTo(marked, `${s.capture.camera ?? ""}|${s.capture.burst}`, s);
  const inMarked = new Set<string>();
  for (const group of marked.values())
    if (group.length >= 2) {
      bursts.push(group);
      for (const s of group) inMarked.add(s.key);
    }
  // 2. The rest by time, camera by camera; 3. split where the scene changes.
  const byCamera = new Map<string, Shot[]>();
  for (const s of shots) if (!inMarked.has(s.key)) addTo(byCamera, s.capture.camera ?? "", s);
  for (const list of byCamera.values()) {
    list.sort((a, b) => a.capture.at - b.capture.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let run: Shot[] = [];
    for (const s of list) {
      const last = run[run.length - 1];
      if (last && soonAfter(last.capture, s.capture, gapS) && !sceneChanged(last, s)) run.push(s);
      else {
        if (run.length >= 2) bursts.push(run);
        run = [s];
      }
    }
    if (run.length >= 2) bursts.push(run);
  }
  return bursts
    .map((b) => [...b].sort((x, y) => x.capture.at - y.capture.at || (x.key < y.key ? -1 : 1)))
    .sort((a, b) => a[0].capture.at - b[0].capture.at)
    .map((b) => b.map((s) => s.key));
}

/** The shots among `keys` as the look-alike cache knows them: the ones with a time in their file. */
export function shotsOf(keys: readonly string[], cache: Record<string, CachedSig | undefined>): Shot[] {
  const shots: Shot[] = [];
  for (const key of keys) {
    const c = cache[key];
    if (c?.capture) shots.push({ key, capture: c.capture, phash: c.image?.phash, colour: c.image?.colour });
  }
  return shots;
}

/** Each key's burst. */
export function burstIndex(bursts: readonly string[][]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const b of bursts) for (const k of b) index.set(k, b);
  return index;
}

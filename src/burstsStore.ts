import { useMemo } from "react";
import { create } from "zustand";
import { BURST_GAP_S, burstIndex, findBursts, shotsOf, type Shot } from "./lib/bursts";
import { onLibrary } from "./lib/libraryEvents";
import { seriesIndex } from "./lib/series";
import { useDupes } from "./dupesStore";
import { useStore } from "./store";
import type { SigCache } from "./lib/dupes";
import type { Library, MediaItem } from "./lib/types";

/** What can be in a burst: a picture (a RAW+JPEG pair is one), not an album's page. */
const isShot = (i: MediaItem) => (i.kind === "image" || i.kind === "raw") && !i.albumKey;

/**
 * The bursts among `items` to choose from: as lib/bursts finds them in what the look-alike cache knows
 * (when each was taken, by which camera, its looks), leaving out pictures in a series (kept whole on
 * purpose), pictures of a burst chosen from already, and anything in the trash. None with bursts off.
 */
export function useBursts(items: readonly MediaItem[]): string[][] {
  const library = useStore((s) => s.library);
  const gap = useStore((s) => s.burstGap);
  const cache = useDupes((d) => d.cache);
  const looked = useDupes((d) => d.looked);
  return useMemo(() => burstsIn(items, library, gap, cache, looked), [items, library, gap, cache, looked]);
}

/** The bursts last found in each list of pictures, and what they were found from: Sort's two strips and ⇧B ask about the same list. */
const found = new WeakMap<readonly MediaItem[], { from: unknown[]; bursts: string[][] }>();

/** `looked`: the cache is filled in place as pictures are looked at, and this goes up as it is. */
function burstsIn(items: readonly MediaItem[], library: Library | null, gap: number, cache: SigCache, looked: number): string[][] {
  if (!gap) return [];
  const from = [library?.series, library?.burstsDone, library?.trashDir, gap, cache, looked];
  const had = found.get(items);
  if (had && had.from.every((v, i) => v === from[i])) return had.bursts;
  const inSeries = seriesIndex(library?.series);
  const done = new Set(library?.burstsDone ?? []);
  const trash = library?.trashDir ? `${library.trashDir.replace(/\/+$/, "")}/` : null;
  const keys = items.filter((i) => isShot(i) && !inSeries.has(i.key) && !done.has(i.key) && !(trash && i.key.startsWith(trash))).map((i) => i.key);
  const bursts = findBursts(shotsOf(keys, cache), gap);
  found.set(items, { from, bursts });
  return bursts;
}

/** The burst `key` is in among what Sort has waiting, as things stand now (for a key press). */
export function burstOfNow(key: string): string[] | null {
  const { queue, library, burstGap } = useStore.getState();
  const { cache, looked } = useDupes.getState();
  return burstIndex(burstsIn(queue, library, burstGap, cache, looked)).get(key) ?? null;
}

/** The burst `item` is in among `items` (in the order taken), or null. */
export function useBurstOf(item: MediaItem | undefined, items: readonly MediaItem[]): string[] | null {
  const bursts = useBursts(items);
  return useMemo(() => (item ? (burstIndex(bursts).get(item.key) ?? null) : null), [bursts, item]);
}

/** The burst being chosen from (its pictures, in the order taken), and where it was opened from. */
export const useBurstPick = create<{ burst: MediaItem[] | null; from: "sort" | "dupes" }>(() => ({ burst: null, from: "sort" }));

/** The picker opened on a burst: its pictures as the library has them now. */
export function openBurst(keys: readonly string[], from: "sort" | "dupes") {
  const { allItems, queue, unsorted } = useStore.getState();
  const byKey = new Map([...allItems, ...unsorted, ...queue].map((i) => [i.key, i]));
  const burst = keys.map((k) => byKey.get(k)).filter((i): i is MediaItem => !!i);
  if (burst.length >= 2) useBurstPick.setState({ burst, from });
}

export const closeBurst = () => useBurstPick.setState({ burst: null });

// Its pictures are the library's: it closes with it.
useStore.subscribe((s, prev) => {
  if (s.root !== prev.root) closeBurst();
});

/**
 * Shots put back from the trash (⌘Z after choosing, or Restore in the trash): the burst they were
 * chosen out of is offered again whole, the ones kept then with them, as they would join it now.
 */
onLibrary({
  name: "Bursts",
  moved({ pairs, here }) {
    const st = useStore.getState();
    const lib = st.library;
    if (!here() || !lib?.burstsDone?.length || !lib.trashDir) return;
    const trash = `${lib.trashDir.replace(/\/+$/, "")}/`;
    const back = pairs.filter(([from, to]) => from.startsWith(trash) && !to.startsWith(trash));
    if (!back.length) return;
    const cache = useDupes.getState().cache;
    // A shot put back may still be under its key in the trash in the look-alike cache (it follows too).
    const shots: Shot[] = shotsOf(lib.burstsDone, cache);
    for (const [from, to] of back) {
      const c = cache[to] ?? cache[from];
      if (c?.capture) shots.push({ key: to, capture: c.capture, phash: c.image?.phash, colour: c.image?.colour });
    }
    const backKeys = new Set(back.map(([, to]) => to));
    const again = new Set(
      findBursts(shots, st.burstGap || BURST_GAP_S)
        .filter((b) => b.some((k) => backKeys.has(k)))
        .flat()
        .filter((k) => !backKeys.has(k)),
    );
    if (!again.size) return;
    useStore.setState({ library: { ...lib, burstsDone: lib.burstsDone.filter((k) => !again.has(k)) } });
    st.saveLibrary();
  },
});

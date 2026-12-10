import { useMemo } from "react";
import { create } from "zustand";
import { api } from "./lib/api";
import { SERIES_LOOKS, addable, lookAlikes, pairKey, seriesIndex, type Series } from "./lib/series";
import { lookAt, useDupes } from "./dupesStore";
import type { CachedSig } from "./lib/dupes";
import { useVersions } from "./versionsStore";
import { useArtists } from "./artistsStore";
import { useStore } from "./store";
import type { MediaItem } from "./lib/types";

const isPicture = (i: MediaItem) => (i.kind === "image" || i.kind === "raw") && !i.albumKey;

/**
 * Series suggested in Sort: the pictures waiting there are looked at as the duplicate check does
 * (once each, kept in its cache; a job in Activity), so the one on show can be offered with its
 * look-alikes.
 */
export const lookForSeries = (items: MediaItem[]): Promise<boolean> => lookAt(items.filter(isPicture), { title: "Looking for series", source: "Sort" });

/** Whether two pictures may never be a series: said not to be one, or a picture and its version (linked by their files' fingerprints). */
function turnedDown(seriesNot: readonly string[] | undefined, cache: Record<string, CachedSig | undefined>, links: Record<string, { from?: string } | undefined>) {
  const not = new Set(seriesNot ?? []);
  return (a: string, b: string) => {
    if (not.has(pairKey(a, b))) return true;
    const [fa, fb] = [cache[a]?.fp, cache[b]?.fp];
    return !!fa && !!fb && (links[fa]?.from === fb || links[fb]?.from === fa);
  };
}

/**
 * The pictures of the queue that would make a series with `item`, closest first; none when it is in
 * a series already or isn't a picture. Pictures in a series of their own, pairs turned down, and a
 * picture and its version are left out.
 */
export function useSuggestedSeries(item: MediaItem | undefined, queue: MediaItem[]): string[] {
  const library = useStore((s) => s.library);
  const looked = useDupes((d) => d.looked);
  const cache = useDupes((d) => d.cache);
  const links = useVersions((v) => v.links);
  return useMemo(() => {
    if (!item || !isPicture(item)) return [];
    const index = seriesIndex(library?.series);
    if (index.has(item.key)) return [];
    const others = queue.filter((q) => isPicture(q) && !index.has(q.key)).map((q) => q.key);
    return lookAlikes(item.key, others, cache, turnedDown(library?.seriesNot, cache, links));
    // `looked`: the cache is filled in place as pictures are looked at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.key, queue, library?.series, library?.seriesNot, cache, links, looked]);
}

/** What a selection can do about series: a series' pictures, all of them, taken apart; a few pictures alike made one. */
export function seriesActionFor(selected: MediaItem[], seriesOf: Map<string, Series>): { label: string; title: string; run: () => void } | null {
  const st = useStore.getState();
  const pictures = selected.filter((i) => i.kind === "image" || i.kind === "raw");
  const inOne = selected.filter((i) => seriesOf.has(i.key));
  if (inOne.length && inOne.length === selected.length && new Set(inOne.map((i) => seriesOf.get(i.key))).size === 1 && seriesOf.get(inOne[0].key)!.length === inOne.length)
    return { label: "Split series", title: "These are no series: each picture on its own again", run: () => st.leaveSeries(inOne.map((i) => i.key)) };
  if (pictures.length >= 2 && pictures.length === selected.length)
    return { label: "Make series", title: "Keep these together as a series: one tile here, and whole in Sort (one key files all of it)", run: () => st.makeSeries(pictures.map((i) => i.key)) };
  return null;
}

/** A series being added to (Add, from the viewer's SERIES badge or a series' tile in Browse): one of its pictures. */
export const useSeriesAdd = create<{ of: string | null }>(() => ({ of: null }));

export const openSeriesAdd = (key: string) => useSeriesAdd.setState({ of: key });

/**
 * What might belong in `series`, from the whole library, most likely first: what looks like one of it
 * (the tag index's embeddings, and the look-alikes the duplicate check's cache finds), raised by its
 * artist and by being made near it in time. Pictures in a series, said not to be in this one, or a
 * version of one of it are left out.
 */
export async function suggestForSeries(series: Series): Promise<string[]> {
  const st = useStore.getState();
  const root = st.root;
  if (!root) return [];
  // The tag index is asked while the pictures and the duplicate check's cache are read.
  const asking = api.tagsRank(root, { queries: series.map((k) => ({ keys: [k] })), candidates: null, groups: {}, skip: series, min: SERIES_LOOKS, limit: 200 }).catch(() => [] as [string, number][]);
  const [all] = await Promise.all([st.loadAll(), useDupes.getState().loadCache()]);
  const items = all.filter(isPicture);
  const cache = useDupes.getState().cache;
  const library = useStore.getState().library;
  const index = seriesIndex(library?.series);
  const never = turnedDown(library?.seriesNot, cache, useVersions.getState().links);
  const keys = items.map((i) => i.key);
  const alike = new Set(series.flatMap((k) => lookAlikes(k, keys, cache, never)));
  const near = await asking;
  return addable(series, keys, { looks: new Map(near), alike, artistItems: useArtists.getState().doc?.items, modified: new Map(items.map((i) => [i.key, i.modified])) }, (k) => index.has(k) || series.some((m) => never(m, k)));
}

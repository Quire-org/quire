import { useDeferredValue, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { filterPictures, NO_FILTER, useFilterData, usePictureFilterSections, type PictureFilter } from "../components/PictureFilters";
import type { Filter } from "../components/Filters";
import { naturalCompare, shuffled, uid } from "../lib/format";
import { steppedJob } from "../lib/jobs";
import { seriesIndex, stacks } from "../lib/series";
import type { MediaItem } from "../lib/types";
import { useSimilarOrder } from "../similarStore";
import { useStore, type BrowseFilters } from "../store";

export type SortSel = "name" | "date" | "rating" | "size";

/** Every filter off (the search, order and layout stay). */
export const FILTERS_OFF: Partial<BrowseFilters> = { location: "all", kind: "all", folders: null, minRating: 0, unratedOnly: false, tagged: "all", tags: [], tagsMode: "or", tagsOut: [], tagsOutMode: "or", artists: [], people: [] };

/** The value as it was when `frozen` began, until it ends. */
function useFrozen<T>(value: T, frozen: boolean): T {
  const kept = useRef(value);
  if (!frozen) kept.current = value;
  return kept.current;
}

/** What Browse shows, on a computer and a phone alike: the library narrowed by its filters, then in the order asked for. */
export function useBrowseItems() {
  const s = useStore(useShallow((x) => ({ allItems: x.allItems, browseFilters: x.browseFilters, library: x.library, seriesTogether: x.seriesTogether, setBrowseFilters: x.setBrowseFilters, viewed: x.viewed })));
  // Browse stays mounted under a picture opened over it (the phone's): every move made there would
  // filter and sort the whole library again for a list nobody sees. It catches up once the picture closes.
  const viewing = useStore((x) => x.screen === "viewer");
  const allItems = useFrozen(s.allItems, viewing);
  const library = useFrozen(s.library, viewing);
  const viewed = useFrozen(s.viewed, viewing);
  const f = s.browseFilters;
  const { location, kind, query, sortBy, desc, minRating, unratedOnly, random, tagged = "all", tags: tagsSel = [], tagsMode = "or", tagsOut = [], tagsOutMode = "or", artists: artistsSel = [], people: peopleSel = [] } = f;
  const seed = useStore((st) => st.browseSeed);
  // Typing stays instant; filtering the whole library follows a beat behind.
  const searchQuery = useDeferredValue(query);
  const targets = library?.targets;
  const all = useMemo(() => allItems.filter((i) => !i.albumKey), [allItems]);
  const ratings = library?.ratings ?? {};
  const targetName = useMemo(() => Object.fromEntries((targets ?? []).map((t) => [t.id, t.name])), [targets]);

  // Narrowed as everywhere pictures are (PictureFilters), then in the order asked for.
  const picked = useMemo<PictureFilter>(() => ({ ...NO_FILTER, location, kind, folders: f.folders, query: searchQuery, minRating, unratedOnly, tagged, tags: tagsSel, tagsMode, tagsOut, tagsOutMode, artists: artistsSel, people: peopleSel }), [location, kind, f.folders, searchQuery, minRating, unratedOnly, tagged, tagsSel, tagsMode, tagsOut, tagsOutMode, artistsSel, peopleSel]);
  const filterData = useFilterData(picked);
  // A rating or a view is a reason to put the list in order again only when it is ordered by them.
  const ratingsForSort = sortBy === "rating" ? ratings : null;
  const viewedForSort = location === "recent" ? viewed : null;
  // Show similar: the most alike first, as far as the filters let them through.
  const similar = useSimilarOrder(all, filterData);
  const seedKey = similar?.keys[0];
  const seedItem = useMemo(() => (seedKey ? all.find((i) => i.key === seedKey) : undefined), [all, seedKey]);
  const items = useMemo(() => {
    const list = filterPictures(all, picked, filterData);
    if (similar) {
      const at = new Map(similar.keys.map((k, i) => [k, i]));
      return list.filter((i) => at.has(i.key)).sort((a, b) => at.get(a.key)! - at.get(b.key)!);
    }
    if (random) return shuffled(list, seed);
    if (location === "recent") return list.slice().sort((a, b) => (viewed[b.key] ?? 0) - (viewed[a.key] ?? 0));
    const cmp: Record<SortSel, (a: MediaItem, b: MediaItem) => number> = {
      name: (a, b) => naturalCompare(a.name, b.name),
      date: (a, b) => a.modified - b.modified,
      size: (a, b) => a.size - b.size,
      rating: (a, b) => (ratings[a.key] ?? 0) - (ratings[b.key] ?? 0) || a.name.localeCompare(b.name),
    };
    const out = list.slice().sort(cmp[sortBy]);
    return desc ? out.reverse() : out;
    // Ratings and views by ratingsForSort and viewedForSort (above); location is in picked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, picked, filterData, similar, random, seed, sortBy, desc, ratingsForSort, viewedForSort]);

  // The filters, as every screen shows them: a section each in the panel, chips for what is on.
  const filters: Filter[] = usePictureFilterSections({ ...picked, query }, s.setBrowseFilters, all);

  // Series kept together are one tile, the rest of each behind its first picture; opened, all of them in a row.
  const seriesOf = useMemo(() => seriesIndex(library?.series), [library?.series]);
  const tiles = useMemo(() => (s.seriesTogether ? stacks(items, seriesOf) : items.map((item) => ({ item, members: [item] }))), [items, seriesOf, s.seriesTogether]);

  return { all, items, tiles, filters, similar, seedKey, seedItem, seriesOf, ratings, targetName };
}

export type BulkEnd = "all" | "error" | "stopped";

/**
 * A change to many pictures at once, as a job in Activity (a total, pause, stop). It goes on while each
 * step says it worked and ends at the first that doesn't (the store has already said why). `slice`
 * steps at a time the page gets a turn to draw, so a long run of quick steps doesn't freeze it.
 */
export async function bulkEach(list: MediaItem[], o: { title: string; source: string; slice?: number; step: (it: MediaItem) => Promise<boolean> | boolean }): Promise<{ done: number; end: BulkEnd }> {
  const { job, gate } = steppedJob({ title: o.title, source: o.source, total: list.length });
  let done = 0;
  let end: BulkEnd = "all";
  try {
    for (const it of list) {
      if (!(await gate.pass())) {
        end = "stopped";
        break;
      }
      job.update({ done, items: [{ key: it.key, name: it.name }] });
      if (!(await o.step(it))) {
        end = "error";
        break;
      }
      done++;
      if (o.slice && done % o.slice === 0) await new Promise<void>((r) => setTimeout(r));
    }
  } finally {
    job.finish();
  }
  return { done, end };
}

/** What a bulk change says when it ends: one line for the lot. `phrase` is given "12" or "12 of 40". */
export function bulkSummary(phrase: (count: string) => string, r: { done: number; end: BulkEnd }, total: number): { text: string; tone: "ok" | "warn" } {
  if (r.end === "all") return { text: phrase(String(total)), tone: "ok" };
  const how = r.end === "error" ? "stopped at the first that failed" : "stopped";
  return { text: `${phrase(`${r.done} of ${total}`)}: ${how}`, tone: "warn" };
}

/** Moves a selection into a target as one job and one Undo, with one line at the end. */
export async function moveMany(list: MediaItem[], targetId: string): Promise<void> {
  const st = useStore.getState();
  const target = st.library?.targets.find((t) => t.id === targetId);
  if (list.length === 1) return void (await st.moveItem(list[0], targetId));
  const batch = uid();
  const r = await bulkEach(list, { title: `Moving to ${target?.name ?? "a target"}`, source: "Browse", step: (it) => useStore.getState().moveItem(it, targetId, true, batch) });
  const sum = bulkSummary((c) => `Moved ${c} to ${target?.name ?? "the target"}`, r, list.length);
  st.toast(sum.text, sum.tone);
}

/** Trashes a selection as one job and one Undo, with one line at the end. */
export async function trashMany(list: MediaItem[]): Promise<void> {
  const st = useStore.getState();
  if (list.length === 1) return void (await st.trashItem(list[0]));
  const batch = uid();
  const r = await bulkEach(list, { title: "Moving to the trash", source: "Browse", step: (it) => useStore.getState().trashItem(it, true, batch) });
  const sum = bulkSummary((c) => `Moved ${c} to the trash`, r, list.length);
  st.toast(sum.text, sum.tone);
}

/** Rates a selection (null clears): one change to the library, one Undo step, one line. */
export function rateMany(list: MediaItem[], rating: number | null): void {
  const st = useStore.getState();
  st.setRatings(list, rating);
  st.toast(rating == null ? `Cleared the rating of ${list.length} items` : `Rated ${list.length} items ${rating}`, "ok");
}

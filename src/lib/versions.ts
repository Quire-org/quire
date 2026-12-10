import { LIKE_MATCH, featureless, likeness, sigOf } from "./findCheck";
import type { CachedSig } from "./dupes";
import type { ItemSource } from "./types";

/** Two albums that are one work in two languages: which is the original, how sure, and how many of the pages are the same pictures. */
export interface VersionPair {
  original: string;
  translation: string;
  score: number;
  /** Pages that are the same picture in both, of the pages that could tell (the shorter album's). */
  alike: number;
  of: number;
}

/** A page as the duplicate check saw it; false when it couldn't be read; null when not looked at yet. */
export type PageLooks = NonNullable<CachedSig["image"]> | false | null;

/** How alike two works' tags must be (shared over all, the file's own notes left out). */
const TAGS_ALIKE = 0.5;
/** How many pages must be the same pictures: more than one, which may be chance or a shared page. */
const PAGES_AT_LEAST = 2;
/** A page met in this many albums or more is nobody's own: a site's credits page, a publisher's notice. */
const COMMON_IN = 3;

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
export const versionsKey = pairKey;

/**
 * How many pages of two albums are the same pictures (lettering apart: `likeness` allows a part
 * painted again), each page counted once, among the pages that can tell: not a blank one, and not
 * one that many albums share. Counted against the album with fewer such pages.
 */
export function pagesAlike(a: PageLooks[], b: PageLooks[], common: ReadonlySet<string>): { alike: number; of: number } {
  const telling = (pages: PageLooks[]) => pages.filter((p): p is NonNullable<CachedSig["image"]> => !!p && !featureless(p) && !common.has(p.phash)).map(sigOf);
  const [x, y] = [telling(a), telling(b)];
  const [few, many] = x.length <= y.length ? [x, y] : [y, x];
  const taken = new Set<number>();
  let alike = 0;
  for (const page of few) {
    let best = -1;
    let how = 0;
    many.forEach((other, i) => {
      if (taken.has(i)) return;
      const l = likeness(page, other);
      if (l >= LIKE_MATCH && l > how) (best = i), (how = l);
    });
    if (best >= 0) (taken.add(best), alike++);
  }
  return { alike, of: few.length };
}

/**
 * Albums that are the same work in two languages: from the same platform and artist, in different
 * languages, most of their tags the same, and more than one of their pages the same picture.
 * The pictures decide: an artist's works share tags and often a length, and are told apart only by
 * looking. How many pages each has decides nothing (a page may have been taken out of one), and
 * not all pages need be alike. A blank page, or one many albums carry (where it was downloaded
 * from), counts for nothing. The one in Japanese (else the one that came in first) is the original. Each album in one
 * pair at most, the likeliest; ones linked already, or said not to be, left out. Only suggestions:
 * linking them is the reader's yes.
 *
 * `unseen`: the albums that might be a pair by all but their pages, some of which the duplicate
 * check hasn't looked at yet. They are offered once it has.
 */
export function versionPairs(
  albums: { key: string }[],
  sourceOf: (albumKey: string) => ItemSource | undefined,
  languageOf: (albumKey: string) => string | undefined,
  linked: Set<string>,
  notSame: Set<string>,
  pagesOf: (albumKey: string) => PageLooks[],
): { pairs: VersionPair[]; unseen: string[] } {
  const groups = new Map<string, { key: string; src: ItemSource; lang: string; tags: Set<string> }[]>();
  for (const a of albums) {
    const src = sourceOf(a.key);
    const lang = languageOf(a.key) ?? src?.language;
    if (!src?.author?.id || !lang || linked.has(a.key)) continue;
    const by = `${src.platform}|${src.author.id}`;
    const tags = new Set(src.tags.filter((t) => t.kind !== "meta").map((t) => t.name));
    groups.set(by, [...(groups.get(by) ?? []), { key: a.key, src, lang, tags }]);
  }
  // By all but the pictures.
  const maybe: { a: string; b: string; aFirst: boolean; tags: number }[] = [];
  for (const list of groups.values())
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const [a, b] = [list[i], list[j]];
        if (a.lang === b.lang || notSame.has(pairKey(a.key, b.key))) continue;
        const shared = [...a.tags].filter((t) => b.tags.has(t)).length;
        const all = new Set([...a.tags, ...b.tags]).size;
        const alike = all ? shared / all : 0;
        if (!all || alike < TAGS_ALIKE) continue;
        maybe.push({ a: a.key, b: b.key, aFirst: a.lang === "ja" || (b.lang !== "ja" && a.src.added <= b.src.added), tags: alike });
      }
  if (!maybe.length) return { pairs: [], unseen: [] };
  // The very same page in several albums, whichever they are.
  const pages = new Map<string, PageLooks[]>();
  const met = new Map<string, Set<string>>();
  for (const a of albums) {
    const list = pagesOf(a.key);
    pages.set(a.key, list);
    for (const p of list) if (p) met.set(p.phash, (met.get(p.phash) ?? new Set()).add(a.key));
  }
  const common = new Set([...met].filter(([, inAlbums]) => inAlbums.size >= COMMON_IN).map(([phash]) => phash));
  const unseen = new Set<string>();
  const pairs: VersionPair[] = [];
  for (const m of maybe) {
    const [pa, pb] = [pages.get(m.a)!, pages.get(m.b)!];
    const waits = [m.a, m.b].filter((k) => pages.get(k)!.some((p) => p === null));
    if (waits.length) {
      for (const k of waits) unseen.add(k);
      continue;
    }
    const { alike, of } = pagesAlike(pa, pb, common);
    if (alike < PAGES_AT_LEAST) continue;
    pairs.push({ original: m.aFirst ? m.a : m.b, translation: m.aFirst ? m.b : m.a, score: alike + alike / of + m.tags * 0.01, alike, of });
  }
  pairs.sort((x, y) => y.score - x.score);
  const used = new Set<string>();
  return { pairs: pairs.filter((p) => !used.has(p.original) && !used.has(p.translation) && (used.add(p.original), used.add(p.translation), true)), unseen: [...unseen] };
}

/**
 * Find: a platform's pages through its plugin, picks gathered across them, and the pull that brings
 * picks into the library: each pick's files asked for, downloaded (Activity), then Import with the
 * duplicate review, and where each picture came from kept with it.
 */
import { debounced } from "./lib/pending";
import { mayGoOnline, NOT_CONNECTED, useMayGoOnline, useOnline } from "./lib/online";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { api, type FindDownload } from "./lib/api";
import { steppedJob, stoppedLine, wasStopped } from "./lib/jobs";
import { findInLibrary, SURE_MATCH, type HaveResult } from "./lib/findCheck";
import type { ImageHashResult, ItemSource, MediaItem } from "./lib/types";
import { useStore } from "./store";
import { useDupes } from "./dupesStore";
import { finder, useFinders, type FindAccount, type FindArtist, type FindFiles, type FindItem } from "./plugins/find";
import { freshIn, nameFor, newestOf, sameView, saveable, type SavedSearch } from "./lib/savedSearches";
import { allSources, hasWork } from "./lib/sources";
import { unpackFrames } from "./lib/frames";

interface FindView {
  section: string;
  query: string;
  option: string;
  /** An artist's works, opened from a work. */
  author: { id: string; name: string } | null;
  /** On an artist's page: only their works with this tag. */
  tag: string | null;
}

/** "Do I have this?" for a work: being looked for, found (or not), or couldn't be. */
/** What became of the copies' artist: given now (`given`, to take back), theirs already, or another's (left as it was). */
export interface HaveArtist {
  id: string;
  name: string;
  given: string[];
  already: number;
  others: number;
}
export type HaveCheck = { state: "checking" } | ({ state: "done"; artist?: HaveArtist } & HaveResult) | { state: "failed"; error: string };

/** The basket's own section: works kept to look at later, not one of the platform's. */
export const BASKET = "basket";

/**
 * A work in the basket, with the pages of it to keep when it isn't all of them (by their place, from
 * 0), and what "Do I have this?" last said of it (`seen`: when, and whether the library has it).
 */
/** A work kept in the basket: the pages to import (`only`; all without it), whether its pages come in as an album of their own (else each a single picture), and what "Do I have this?" said. */
/** How a work of several pages comes in: an album of its own, one series, or each page a single picture. */
export type ImportAs = "album" | "series" | "singles";

/**
 * A work kept in the basket: the pages kept (`only`; all when not said), how it comes in (`as`;
 * before there was a choice of three, `album` said it), and, its pages coming in as single pictures,
 * which of them are series (`series`: page numbers, each list one series).
 */
export type BasketItem = FindItem & { only?: number[]; album?: boolean; as?: ImportAs; series?: number[][]; seen?: { at: number; have: boolean }; picked?: PagesPicked };

/**
 * The pages kept (`only`) were picked while reading (P), not left out in the grid: what picking did
 * besides, to undo when its last page is taken out again (`into`: it put the work into the basket,
 * `chose`: it chose the work to import).
 */
type PagesPicked = { into: boolean; chose: boolean };

/**
 * The pages a work brings in once page `i` is picked or taken out again (`only`: the pages picked so
 * far, none before the first): the first pick makes it that page alone; taking out the last, none.
 */
export function pagesPicked(only: number[] | undefined, i: number): number[] | null {
  const next = !only ? [i] : only.includes(i) ? only.filter((k) => k !== i) : [...only, i];
  return next.length ? next : null;
}

/**
 * How a work comes in, as said in the basket, else as its platform's works do (an album platform's
 * as albums), and a comic of several pages (as its platform says) as an album too.
 */
export function importAsOf(entry: (Pick<BasketItem, "as" | "album"> & { comic?: boolean; pages?: number }) | undefined, albums: boolean): ImportAs {
  if (entry?.as) return entry.as;
  if (entry?.album !== undefined) return entry.album ? "album" : "singles";
  return albums || (entry?.comic && (entry.pages ?? 1) > 1) ? "album" : "singles";
}

/** Series of pages with the pages not kept gone from them; one of a single page is none. */
const seriesKept = (series: number[][] | undefined, kept: (i: number) => boolean) => (series ?? []).map((g) => g.filter(kept)).filter((g) => g.length > 1);
const BASKET_MAX = 1000;

/** A full basket takes nothing more (said once a try): what is in it is never pushed out. */
function basketFull(list: BasketItem[]) {
  if (list.length < BASKET_MAX) return false;
  useStore.getState().toast(`The basket is full: it holds ${BASKET_MAX.toLocaleString()} works. Import or take some out first.`, "warn");
  return true;
}

interface FindState {
  pluginId: string | null;
  /** The account for this platform with this library (a sign-in is kept per library); null while asked. */
  account: FindAccount | null;
  accountFor: string | null;
  view: FindView;
  /** Where an artist's page was opened from (the basket, a search): its Back goes there. */
  cameFrom: FindView | null;
  items: FindItem[];
  /** A section of artists (the ones followed): them instead of works. */
  artists: FindArtist[];
  /** On an artist's page: who they are. */
  artist: FindArtist | null;
  next: string | null;
  title: string | null;
  /** How many the view has in all, when the platform says. */
  total: number | null;
  /** Works kept to look at later, per platform, with the library. */
  baskets: Record<string, BasketItem[]>;
  /**
   * Platforms' and their sites' icons, by address, kept with the library once fetched (a small
   * `data:` picture each), so they show while Quire waits to go online.
   */
  icons: Record<string, string>;
  /** An icon fetched: kept with the library. */
  keepIcon(url: string, data: string): void;
  /** A plugin removed with its data: its basket, saved searches and (its platform's alone) what was seen and taken out. */
  forgetPlugin(pluginId: string, platform: string | null): void;
  basketsFor: string | null;
  /**
   * What each work looks like (its fingerprint, as the duplicate check makes one), by
   * "<platform>:<work id>" (a page of several: ":p<n>" after), kept with the basket: a work is only
   * fetched and fingerprinted once, and compared with pictures added later from what is kept.
   */
  sigs: Record<string, ImageHashResult>;
  /** A work's (or one of its pages') fingerprint: kept, else fetched and kept. */
  workSig(pluginId: string, platform: string, key: string, url: string, headers: Record<string, string>): Promise<ImageHashResult | null>;
  checks: Record<string, HaveCheck>;
  /** A work to look at closer as Find opens (asked for from elsewhere: an artist's page, a picture's Info). */
  lookAt: FindItem | null;
  loading: boolean;
  error: string | null;
  /** In the basket and chosen to import, in the order chosen. */
  picks: FindItem[];
  /** Searches (and artists' works with a tag) kept to look at again, every platform's, with the library. */
  saved: SavedSearch[];
  /** The works that have passed the reader's screen, by platform: their ids, the latest last, with the library. */
  seen: Record<string, string[]>;
  /** What had passed the screen before the list on show was opened: "new to me" leaves it out. */
  seenBefore: Set<string>;
  /** A saved search opened: which, and the newest work it had shown before (newer ones are new). */
  visit: { id: string; since: string | null } | null;
  /** Only what is new to the reader: works that hadn't passed their screen before the list was opened. */
  onlyNew: boolean;
  setOnlyNew(on: boolean): void;
  /**
   * Works taken out of the basket by the reader (looked at closer, and not wanted), by platform: each
   * id and when, with the library. Put in again, a work is off it; brought in, it never was on it.
   */
  takenOut: Record<string, Record<string, number>>;
  /** Works taken out of the basket left out of lists. */
  hideTakenOut: boolean;
  setHideTakenOut(on: boolean): void;
  /** How tall a row of works is, in pixels: the grid's size. */
  tile: number;
  setTile(px: number): void;
  /** On a phone or tablet, a work read as an album: only its pages, its panel and the reader's bars away (a computer's H hides the app's bars too). */
  pageOnly: boolean;
  setPageOnly(on: boolean): void;
  /** The view on show kept to look at again (a search, or an artist's works with a tag); null when it can't be. */
  saveSearch(): SavedSearch | null;
  renameSearch(id: string, name: string): void;
  forgetSearch(id: string): void;
  /** A saved search shown again: what came since it was last opened marked new. */
  openSaved(id: string): Promise<void>;
  /** A platform's saved searches asked for what is new, as a job in Activity (not again within minutes unless `force`). */
  checkSaved(pluginId: string, force?: boolean): Promise<void>;
  checking: boolean;
  /** Works that have passed the screen now. */
  markSeen(platform: string, ids: string[]): void;
  pulling: boolean;
  choose(pluginId: string): void;
  refreshAccount(force?: boolean): Promise<void>;
  /** Signed in by the platform's sign-in page, or with what was typed into its fields: whether it worked. */
  signIn(fields?: Record<string, string>): Promise<boolean>;
  /** Another of the platform's sites shown, from its first section. */
  chooseSite(site: string): Promise<void>;
  /** A site added to the platform by its address, then shown: whether it was. */
  addSite(url: string): Promise<boolean>;
  signOut(): Promise<void>;
  /** Show a section (or a search, or an artist), from its first page. */
  open(view: Partial<FindView>): void;
  more(): Promise<void>;
  togglePick(item: FindItem): void;
  clearPicks(): void;
  pull(): Promise<void>;
  loadBaskets(): Promise<void>;
  /** In the basket, or out of it (and then not chosen to import either). */
  toggleBasket(item: FindItem): void;
  /** The pages of a work to keep (null: all of them); it goes into the basket for it. */
  setPages(item: FindItem, only: number[] | null): void;
  /**
   * A page picked while reading, or taken out again (P): the first makes the work bring in only the
   * pages picked (into the basket and chosen to import); the last taken out undoes that.
   */
  pickPage(item: FindItem, page: number): void;
  /** A work as its own page knows it: its basket entry brought up to that, if it is in the basket. */
  knowWork(item: FindItem): void;
  /** How a work of several pages comes in (an album, one series, single pictures); it goes into the basket for it. */
  setImportAs(item: FindItem, as: ImportAs): void;
  /** The series among a work's pages (page numbers, each list one), its pages coming in as single pictures. */
  setSeries(item: FindItem, series: number[][]): void;
  /** Looks for a work in the library (also the result when asked again); kept on it in the basket. */
  check(item: FindItem): Promise<void>;
  /** "Do I have this?" for each work in the basket not asked yet (`again`: each one), in Activity. */
  checkBasket(again?: boolean): Promise<void>;
}

let serial = 0;
/** The library whose Find data was said to be unreadable: said once, not at every try to read it. */
let unreadToldFor: string | null = null;
/** Bumped when "Do I have this?" answers no longer belong on screen (another platform, site or library). */
let checkEpoch = 0;
const signedOutError = (e: unknown) => /sign in/i.test(String(e));

/** Whether Find can show the platform: signed in, or it can be browsed without (or has no accounts at all). */
/** Whether a section or a search was asked for since the platform was chosen (else it is on its first). */
let picked = false;

/**
 * A platform on its first section while none was asked for, as its sections are now (a platform may
 * offer others once signed in, a home feed first, say), and on it too when the one shown is gone.
 */
function firstSection() {
  const s = useFind.getState();
  const f = s.pluginId ? useFinders.getState().finders[s.pluginId] : null;
  if (!f?.sections.length || s.view.section === BASKET || s.view.section === "artist") return;
  const first = f.sections[0];
  if (s.view.section === first.id || (picked && f.sections.some((x) => x.id === s.view.section))) return;
  useFind.setState({ view: { ...s.view, section: first.id, query: "", option: first.options[0]?.value ?? "", author: null, tag: null }, items: [] });
}

export const canBrowse = (account: FindAccount | null, pluginId: string | null) => {
  const f = pluginId ? useFinders.getState().finders[pluginId] : undefined;
  return account?.signedIn === true || (!!account && !!f && (f.accounts === false || f.signIn?.optional === true));
};

/** How many works a platform remembers having passed the screen (the oldest go). */
const SEEN_MAX = 40_000;
/** A saved search isn't asked again sooner than this when Find opens (Check asks at once). */
const CHECK_AGAIN_MS = 10 * 60_000;
const TILE_MIN = 140;
const TILE_MAX = 440;
const TILE_DEFAULT = 260;

/** What has passed the screen on a platform, as a set (made from the kept list once). */
const seenSets = new Map<string, Set<string>>();

/**
 * A basket entry with the work as best known: what the basket said of it (pages chosen, album or
 * not), and whichever of the two knows more of the work (a list may say little: one page, no tags).
 */
function knownBest(entry: BasketItem | undefined, item: FindItem): BasketItem {
  if (!entry) return { ...item };
  return {
    ...entry,
    ...item,
    pages: Math.max(entry.pages, item.pages),
    tags: item.tags.length ? item.tags : entry.tags,
    author: item.author.id ? item.author : entry.author,
    ...((item.language ?? entry.language) ? { language: item.language ?? entry.language } : {}),
  };
}

/** A work's basket entry changed by `fn` (as best known; put into the basket if it wasn't), and kept. */
function putEntry(item: FindItem, fn: (e: BasketItem) => BasketItem) {
  const { pluginId, baskets, basketsFor } = useFind.getState();
  if (!pluginId || basketsFor !== useStore.getState().root) return;
  const list = baskets[pluginId] ?? [];
  const was = list.find((b) => b.id === item.id);
  if (!was && basketFull(list)) return;
  const entry = fn(knownBest(was, item));
  const next = was ? list.map((b) => (b.id === item.id ? entry : b)) : [entry, ...list];
  useFind.setState({ baskets: { ...baskets, [pluginId]: next } });
  if (!was) backInBasket(pluginId, item.id);
  saveBaskets();
}

/** How many works taken out of the basket are remembered, a platform: the oldest go first. */
const TAKEN_OUT_MAX = 20_000;

/** The platform a plugin brings (its id when it says none). */
const platformOf = (pluginId: string) => useFinders.getState().finders[pluginId]?.platform ?? pluginId;

/** A work taken out of the basket by the reader: remembered, to be marked wherever it shows again. */
function takeOut(pluginId: string, id: string) {
  const platform = platformOf(pluginId);
  const { takenOut } = useFind.getState();
  const mine = { ...(takenOut[platform] ?? {}), [id]: Date.now() };
  const ids = Object.keys(mine);
  if (ids.length > TAKEN_OUT_MAX) for (const old of ids.sort((a, b) => mine[a] - mine[b]).slice(0, ids.length - TAKEN_OUT_MAX)) delete mine[old];
  useFind.setState({ takenOut: { ...takenOut, [platform]: mine } });
}

/** A work put in the basket again: no longer taken out (the reader changed their mind), said once. */
function backInBasket(pluginId: string, id: string) {
  const platform = platformOf(pluginId);
  const { takenOut } = useFind.getState();
  const at = takenOut[platform]?.[id];
  if (at === undefined) return;
  const mine = { ...takenOut[platform] };
  delete mine[id];
  useFind.setState({ takenOut: { ...takenOut, [platform]: mine } });
  useStore.getState().toast(`In the basket again: you took it out on ${new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`, "ok");
}

/** A platform's site changed (picked, or added): Find starts again there, from its first section. */
function shown(pluginId: string) {
  const f = useFinders.getState().finders[pluginId];
  if (!f || useFind.getState().pluginId !== pluginId) return;
  serial++;
  checkEpoch++;
  useFind.setState({ checks: {}, account: null, accountFor: null, items: [], artists: [], artist: null, next: null, title: null, total: null, error: null, loading: false, picks: [], view: { section: f.sections[0].id, query: "", option: f.sections[0].options[0]?.value ?? "", author: null, tag: null }, cameFrom: null });
  void useFind.getState().refreshAccount(true);
}

export const useFind = create<FindState>((set, get) => ({
  pluginId: null,
  account: null,
  accountFor: null,
  view: { section: "", query: "", option: "", author: null, tag: null },
  cameFrom: null,
  items: [],
  artists: [],
  artist: null,
  next: null,
  title: null,
  total: null,
  loading: false,
  error: null,
  picks: [],
  pulling: false,
  baskets: {},
  basketsFor: null,
  icons: {},
  saved: [],
  seen: {},
  seenBefore: new Set(),
  visit: null,
  onlyNew: readPref("quire.find.onlyNew") === "1",
  takenOut: {},
  hideTakenOut: readPref("quire.find.hideTakenOut") === "1",
  tile: Math.min(TILE_MAX, Math.max(TILE_MIN, Number(readPref("quire.find.tile")) || TILE_DEFAULT)),
  pageOnly: false,
  checking: false,
  sigs: {},
  checks: {},
  lookAt: null,

  choose(pluginId) {
    if (get().pluginId === pluginId) return;
    const f = useFinders.getState().finders[pluginId];
    if (!f) return;
    serial++;
    checkEpoch++;
    picked = false;
    // A work's id means nothing across platforms: one platform's answer never shows on another's work.
    set({ checks: {}, pluginId, account: null, accountFor: null, items: [], artists: [], artist: null, next: null, title: null, total: null, error: null, loading: false, picks: [], view: { section: f.sections[0].id, query: "", option: f.sections[0].options[0]?.value ?? "", author: null, tag: null }, cameFrom: null });
    void get().refreshAccount();
  },

  async refreshAccount(force) {
    const { pluginId } = get();
    const root = useStore.getState().root;
    // Not connected yet: not asked at all, or Connect would find it asked already (and refused).
    if (!pluginId || !root || !mayGoOnline(pluginId)) return;
    // Asked per site, where the platform has several.
    const forWhat = `${pluginId}@${root}#${useFinders.getState().finders[pluginId]?.sites?.current ?? ""}`;
    // Asked already (or being asked) for this platform and library.
    if (!force && get().accountFor === forWhat) return;
    set({ accountFor: forWhat, account: null });
    try {
      const account = await finder.account(pluginId);
      if (get().accountFor !== forWhat) return;
      set({ account });
      firstSection();
      if (canBrowse(account, pluginId) && !get().items.length) get().open({});
    } catch (e) {
      if (get().accountFor === forWhat) set({ account: { signedIn: false }, error: String(e) });
    }
  },

  async signIn(fields) {
    const { pluginId } = get();
    if (!pluginId) return false;
    try {
      const account = await finder.signIn(pluginId, fields);
      set({ account, error: null });
      firstSection();
      if (account.signedIn) get().open({});
      return account.signedIn;
    } catch (e) {
      useStore.getState().toast(String(e).replace(/^Error: /, ""), "error");
      return false;
    }
  },

  async chooseSite(site) {
    const { pluginId } = get();
    if (!pluginId) return;
    try {
      await finder.site(pluginId, site);
      shown(pluginId);
    } catch (e) {
      useStore.getState().toast(String(e).replace(/^Error: /, ""), "error");
    }
  },

  async addSite(url) {
    const { pluginId } = get();
    if (!pluginId) return false;
    try {
      await finder.addSite(pluginId, url);
      shown(pluginId);
      // Its icon kept now, while online, for when it isn't.
      void keepIcons();
      return true;
    } catch (e) {
      useStore.getState().toast(String(e).replace(/^Error: /, ""), "error");
      return false;
    }
  },

  async signOut() {
    const { pluginId } = get();
    if (!pluginId) return;
    serial++;
    const account = await finder.signOut(pluginId).catch(() => ({ signedIn: false }));
    set({ account, items: [], artists: [], artist: null, next: null, title: null, total: null, loading: false, error: null });
    firstSection();
    if (canBrowse(account, pluginId)) get().open({});
  },

  setOnlyNew(on) {
    set({ onlyNew: on });
    writePref("quire.find.onlyNew", on ? "1" : "0");
  },

  setHideTakenOut(on) {
    set({ hideTakenOut: on });
    writePref("quire.find.hideTakenOut", on ? "1" : "0");
  },

  setTile(px) {
    const tile = Math.min(TILE_MAX, Math.max(TILE_MIN, Math.round(px)));
    set({ tile });
    writePref("quire.find.tile", String(tile));
  },

  setPageOnly(on) {
    set({ pageOnly: on });
  },

  saveSearch() {
    const { pluginId, view, items, saved } = get();
    const f = pluginId ? useFinders.getState().finders[pluginId] : null;
    if (!pluginId || !f || !saveable(view, f.sections.find((s) => s.query)?.id ?? null)) return null;
    const site = f.sites?.current ?? null;
    const have = saved.find((s) => s.pluginId === pluginId && s.site === site && sameView(s.view, view));
    if (have) return have;
    // New from now: what it shows now has been seen.
    const s: SavedSearch = { id: `ss${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, pluginId, platform: f.platform, site, name: nameFor(view), view: { ...view }, mark: newestOf(items.map((i) => i.id), null), openedAt: Date.now(), fresh: 0, more: false, checkedAt: Date.now() };
    set({ saved: [...saved, s], visit: { id: s.id, since: s.mark } });
    saveBaskets();
    return s;
  },

  renameSearch(id, name) {
    const clean = name.trim().slice(0, 120);
    if (!clean) return;
    set({ saved: get().saved.map((s) => (s.id === id ? { ...s, name: clean } : s)) });
    saveBaskets();
  },

  forgetSearch(id) {
    set({ saved: get().saved.filter((s) => s.id !== id), visit: get().visit?.id === id ? null : get().visit });
    saveBaskets();
  },

  async openSaved(id) {
    const { pluginId } = get();
    const s = get().saved.find((x) => x.id === id);
    if (!s || s.pluginId !== pluginId) return;
    const f = useFinders.getState().finders[pluginId];
    // One of a platform's several sites: shown first, Find starting again there.
    if (s.site && f?.sites && f.sites.current !== s.site) {
      try {
        await finder.site(pluginId, s.site);
      } catch (e) {
        return void useStore.getState().toast(String(e).replace(/^Error: /, ""), "error");
      }
      shown(pluginId);
    }
    // Kept before its site was noted: of the one it is opened on, from now on.
    if (!s.site && f?.sites?.current) {
      set({ saved: get().saved.map((x) => (x.id === id ? { ...x, site: f.sites!.current } : x)) });
      saveBaskets();
    }
    set({ visit: { id, since: s.mark } });
    get().open({ ...s.view });
  },

  async checkSaved(pluginId, force) {
    await get().loadBaskets();
    const f = useFinders.getState().finders[pluginId];
    const due = get().saved.filter((s) => s.pluginId === pluginId && (force || !s.checkedAt || Date.now() - s.checkedAt > CHECK_AGAIN_MS));
    if (!f || !due.length || get().checking) return;
    set({ checking: true });
    const { job, gate } = steppedJob({ title: `Checking ${due.length} saved search${due.length === 1 ? "" : "es"} on ${f.name}`, source: "Find", total: due.length });
    try {
      for (const [n, s] of due.entries()) {
        if (!(await gate.pass())) break;
        job.update({ done: n, detail: s.name });
        const page = await finder.list(pluginId, { section: s.view.section, query: s.view.query || undefined, option: s.view.option || undefined, author: s.view.author?.id, tag: s.view.tag || undefined, ...(s.site ? { site: s.site } : {}) }).catch(() => null);
        if (!page) continue;
        const ids = page.items.map((i) => i.id);
        const fresh = freshIn(ids, s.mark, seenSet(s.platform));
        set({ saved: get().saved.map((x) => (x.id === s.id ? { ...x, fresh, more: fresh === ids.length && !!page.next && fresh > 0, checkedAt: Date.now() } : x)) });
      }
    } finally {
      job.finish();
      set({ checking: false });
      saveBaskets();
    }
  },

  markSeen(platform, ids) {
    const have = seenSet(platform);
    const add = ids.filter((id) => !have.has(id));
    if (!add.length || get().basketsFor !== useStore.getState().root) return;
    for (const id of add) have.add(id);
    const list = [...(get().seen[platform] ?? []), ...add].slice(-SEEN_MAX);
    if (list.length < have.size) seenSets.set(platform, new Set(list));
    set({ seen: { ...get().seen, [platform]: list } });
    saveSeen();
  },

  open(patch) {
    // A section or a search asked for: the platform stays on it as its sections change.
    if (patch.section !== undefined || patch.query !== undefined || patch.author !== undefined) picked = true;
    const view = { ...get().view, ...patch };
    // A section's options start at its first unless one was given (an artist's, at the first that has works: see load).
    if (patch.option !== undefined) optionAuto = false;
    else if (patch.section) optionAuto = true;
    if (patch.section && patch.option === undefined) {
      const f = get().pluginId ? useFinders.getState().finders[get().pluginId!] : null;
      const opts = patch.section === "artist" ? f?.artistOptions : f?.sections.find((s) => s.id === patch.section)?.options;
      view.option = opts?.[0]?.value ?? "";
    }
    if (patch.section && patch.section !== "artist") view.author = null;
    // A tag is the artist's: another artist, or another section, starts without it.
    if (patch.tag === undefined && (patch.section !== undefined || patch.author !== undefined)) view.tag = null;
    // A saved search's visit lasts while its view does; what had passed the screen is taken as it is now.
    const visit = get().visit;
    const visiting = visit && get().saved.some((s) => s.id === visit.id && sameView(s.view, view));
    const f = get().pluginId ? useFinders.getState().finders[get().pluginId!] : null;
    const was = get().view;
    const cameFrom = view.section !== "artist" ? null : was.section === "artist" ? get().cameFrom : was.section ? was : null;
    set({ view, cameFrom, items: [], artists: [], artist: null, next: null, title: null, total: null, error: null, visit: visiting ? visit : null, seenBefore: new Set(f ? seenSet(f.platform) : []) });
    // The basket is kept here, not asked of the platform.
    if (view.section === BASKET) {
      // A load still on its way is dropped when it comes, so it can't clear this.
      serial++;
      return void set({ loading: false });
    }
    void load(true);
  },

  async more() {
    if (get().loading || !get().next) return;
    await load(false);
  },

  togglePick(item) {
    const picks = get().picks;
    set({ picks: picks.some((p) => p.id === item.id) ? picks.filter((p) => p.id !== item.id) : [...picks, item] });
  },

  clearPicks() {
    set({ picks: [] });
  },

  async pull() {
    const { pluginId, picks } = get();
    const f = pluginId ? useFinders.getState().finders[pluginId] : null;
    const st = useStore.getState();
    if (!pluginId || !f || !picks.length || !st.root || get().pulling) return;
    set({ pulling: true });
    const done = () => set({ pulling: false });
    // Each pick's files: one question to the platform each, at its pace.
    const { job, gate } = steppedJob({ title: `Getting ${picks.length} ready from ${f.name}`, source: "Find", total: picks.length });
    // Each work's files, whether it is an album, and its series (by place among its files).
    const ready: { item: FindItem; files: FindFiles; album: boolean; series: number[][] }[] = [];
    const failed: string[] = [];
    try {
      for (const [i, item] of picks.entries()) {
        if (!(await gate.pass())) break;
        // Not a library key: Activity shows its name, not a picture of the library's.
        job.update({ done: i, total: picks.length, items: [{ key: `find:${item.id}`, name: item.title || item.id }] });
        try {
          const files = await finder.files(pluginId, item.id);
          // Only the pages kept, of a work of several: one left comes in as a single picture.
          const entry = (get().baskets[pluginId] ?? []).find((b) => b.id === item.id);
          const as = importAsOf(entry, !!f.albums);
          const kept = entry?.only && files.files.length > 1 ? entry.only.filter((i) => i < files.files.length) : files.files.map((_, i) => i);
          // Every page of it unticked: nothing of it to bring (an animation has no pages, only itself).
          if (!kept.length && files.files.length) {
            failed.push(`${item.title || item.id} (no page of it is ticked to keep)`);
            continue;
          }
          files.files = kept.map((i) => files.files[i]);
          const at = new Map(kept.map((page, j) => [page, j]));
          const series = as === "series" ? [kept.map((_, j) => j)] : as === "singles" ? seriesKept(entry?.series, (p) => at.has(p)).map((g) => g.map((p) => at.get(p)!)) : [];
          ready.push({ item, files, album: as === "album", series: series.filter((g) => g.length > 1) });
        } catch (e) {
          failed.push(`${item.title || item.id} (${String(e).replace(/^Error: /, "")})`);
        }
      }
    } finally {
      job.finish();
    }
    if (gate.stopped || !ready.length) {
      if (failed.length) st.toast(`Couldn't get ${failed.join(", ")}`, "error");
      return done();
    }
    const works: FindDownload[] = ready.map((r) => ({ key: r.item.id, files: r.files.files, ...(r.files.animation ? { animation: r.files.animation } : {}) }));
    let got: Awaited<ReturnType<typeof api.findDownload>>;
    try {
      // Asked again right before the download: Disconnect may have come while the files were asked for.
      if (!mayGoOnline(pluginId)) throw new Error(NOT_CONNECTED);
      got = await api.findDownload(pluginId, f.name, works, f.imageHeaders);
    } catch (e) {
      if (wasStopped(e)) st.toast("Stopped: nothing was downloaded", "warn");
      else st.toast(`The download stopped: ${String(e)}`, "error");
      void api.findClear();
      return done();
    }
    const byId = new Map(ready.map((r) => [r.item.id, r]));
    const cut = got.filter((g) => wasStopped(g.error)).length;
    for (const g of got) if (g.error && !wasStopped(g.error)) failed.push(`${byId.get(g.key)?.item.title || g.key} (${g.error})`);
    if (failed.length) st.toast(`Couldn't download ${failed.join(", ")}`, "warn");
    const fetched = got.filter((g) => !g.error && g.files.length);
    if (cut) st.toast(stoppedLine(fetched.length, works.length, "downloaded"), "warn");
    if (!fetched.length) {
      void api.findClear();
      return done();
    }
    // Each downloaded file's source, to keep with it wherever Import puts it.
    const sourceOf = new Map<string, ItemSource>();
    const added = Date.now();
    for (const g of fetched) for (const path of g.files) sourceOf.set(path, { ...byId.get(g.key)!.files.source, added });
    const pulled = new Set(fetched.map((g) => g.key));
    useStore.setState({
      importOpen: {
        works: fetched.map((g) => ({ files: g.files, folder: byId.get(g.key)!.files.folder, album: byId.get(g.key)!.album })),
        from: f.name,
        placed: (pairs, missed) => {
          const root = useStore.getState().root;
          if (!root) return;
          const rel = (abs: string) => abs.slice(root.length).replace(/^\/+/, "");
          useStore.getState().addSources(pairs.flatMap(([src, to]) => (sourceOf.has(src) ? [[rel(to), sourceOf.get(src)!] as [string, ItemSource]] : [])));
          // Its series, of the pages that came in: two at least make one.
          const landed = new Map(pairs.map(([src, to]) => [src, rel(to)]));
          for (const g of fetched) {
            for (const series of byId.get(g.key)!.series) {
              const keys = series.flatMap((j) => (g.files[j] && landed.has(g.files[j]) ? [landed.get(g.files[j])!] : []));
              if (keys.length > 1) useStore.getState().makeSeries(keys);
            }
          }
          // In the library now: out of the picks and the basket. One cut short (stopped, or a file that
          // failed) stays in both, to import again: what came in of it is filled in, not doubled.
          const short = new Set(missed);
          const whole = new Set([...pulled].filter((key) => !fetched.find((g) => g.key === key)!.files.some((f) => short.has(f))));
          const basket = get().baskets[pluginId] ?? [];
          set({ picks: get().picks.filter((p) => !whole.has(p.id)), baskets: { ...get().baskets, [pluginId]: basket.filter((b) => !whole.has(b.id)) } });
          saveBaskets();
        },
        closed: () => {
          void api.findClear();
          done();
        },
      },
    });
  },

  async loadBaskets() {
    const root = useStore.getState().root;
    if (!root || get().basketsFor === root) return;
    let unread: unknown = null;
    const data = (await api.findStateLoad(root).catch((e) => ((unread = e), null))) as { baskets?: Record<string, unknown>; sigs?: Record<string, ImageHashResult>; saved?: unknown; seen?: Record<string, unknown> } | null;
    if (useStore.getState().root !== root) return;
    // Data that could not be read stays unread: empty baskets in its place would be saved over it (and
    // the backend refuses that, so nothing could be saved and the library couldn't close).
    if (unread) {
      if (unreadToldFor !== root) useStore.getState().toast(`Find's data couldn't be read: ${String(unread).replace(/^Error: /, "")}`, "error");
      unreadToldFor = root;
      return;
    }
    const baskets: Record<string, BasketItem[]> = {};
    for (const [k, v] of Object.entries(data?.baskets ?? {})) if (Array.isArray(v)) baskets[k] = v.filter((i): i is BasketItem => !!i && typeof i.id === "string" && typeof i.thumb === "string").slice(0, BASKET_MAX);
    const saved = (Array.isArray(data?.saved) ? data.saved : []).filter((s): s is SavedSearch => !!s && typeof s.id === "string" && typeof s.pluginId === "string" && !!s.view && typeof s.view.section === "string");
    const seen: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(data?.seen ?? {})) if (Array.isArray(v)) seen[k] = v.filter((x): x is string => typeof x === "string").slice(-SEEN_MAX);
    seenSets.clear();
    const icons: Record<string, string> = {};
    for (const [k, v] of Object.entries((data as { icons?: Record<string, unknown> } | null)?.icons ?? {})) if (typeof v === "string" && v.startsWith("data:image/") && v.length <= ICON_MAX) icons[k] = v;
    const takenOut: Record<string, Record<string, number>> = {};
    for (const [k, v] of Object.entries((data as { takenOut?: Record<string, unknown> } | null)?.takenOut ?? {}))
      if (v && typeof v === "object") takenOut[k] = Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number").slice(-TAKEN_OUT_MAX));
    set({ baskets, basketsFor: root, sigs: data?.sigs && typeof data.sigs === "object" ? data.sigs : {}, saved, seen, icons, takenOut });
    void keepIcons();
  },

  forgetPlugin(pluginId, platform) {
    // Its basket, its saved searches, and (when no other plugin brings the platform) what was seen there.
    const baskets = { ...get().baskets };
    delete baskets[pluginId];
    const saved = get().saved.filter((s) => s.pluginId !== pluginId);
    const seen = { ...get().seen };
    const takenOut = { ...get().takenOut };
    if (platform && !Object.values(useFinders.getState().finders).some((f) => f.pluginId !== pluginId && f.platform === platform)) {
      delete seen[platform];
      delete takenOut[platform];
    }
    set({ baskets, saved, seen, takenOut });
    saveBaskets();
  },

  keepIcon(url, data) {
    if (get().icons[url] === data || data.length > ICON_MAX || get().basketsFor !== useStore.getState().root) return;
    set({ icons: { ...get().icons, [url]: data } });
    saveBaskets();
  },

  async workSig(pluginId, platform, key, url, headers) {
    await get().loadBaskets();
    const at = `${platform}:${key}`;
    const kept = get().sigs[at];
    if (kept) return kept;
    // A fingerprint not kept yet means fetching the picture: not while asking before going online.
    if (!mayGoOnline(pluginId)) return null;
    const h = await api.findImageHash(pluginId, url, headers).catch(() => null);
    if (h && get().basketsFor === useStore.getState().root) {
      set({ sigs: { ...get().sigs, [at]: h } });
      saveBaskets();
    }
    return h;
  },

  toggleBasket(item: FindItem) {
    const { pluginId, baskets, basketsFor } = get();
    if (!pluginId || basketsFor !== useStore.getState().root) return;
    const list = baskets[pluginId] ?? [];
    const leaving = list.some((b) => b.id === item.id);
    if (!leaving && basketFull(list)) return;
    // Looked for in the library already: kept on it in the basket.
    const c = get().checks[item.id];
    const kept: BasketItem = c?.state === "done" ? { ...item, seen: { at: Date.now(), have: c.matches.length > 0 } } : item;
    const next = leaving ? list.filter((b) => b.id !== item.id) : [kept, ...list];
    set({ baskets: { ...baskets, [pluginId]: next }, picks: leaving ? get().picks.filter((p) => p.id !== item.id) : get().picks });
    if (leaving) takeOut(pluginId, item.id);
    else backInBasket(pluginId, item.id);
    saveBaskets();
  },

  setPages(item: FindItem, only: number[] | null) {
    // Kept, every platform alike: all pages to begin with; none kept is allowed while choosing (Tick
    // none, then the few wanted), and such a work brings nothing in.
    const pages = [...new Set(only ?? [])].sort((a, b) => a - b);
    putEntry(item, (e) => {
      const out: BasketItem = { ...e };
      // All of it, as best known (a list may say one page of thirty): no longer pages picked either.
      if (!only || pages.length >= e.pages) {
        delete out.only;
        delete out.picked;
      } else out.only = pages;
      const series = seriesKept(e.series, (i) => !out.only || out.only.includes(i));
      if (series.length) out.series = series;
      else delete out.series;
      return out;
    });
  },

  pickPage(item: FindItem, page: number) {
    const { pluginId, baskets, basketsFor } = get();
    if (!pluginId || basketsFor !== useStore.getState().root) return;
    const list = baskets[pluginId] ?? [];
    const was = list.find((b) => b.id === item.id);
    const chosen = get().picks.some((p) => p.id === item.id);
    const by = was?.picked;
    // Pages left out in the grid aren't pages picked: the first pick starts from that page alone.
    const only = pagesPicked(by ? was.only : undefined, page);
    if (!only) {
      // The last picked page out: the whole work again, and what picking did to it undone.
      if (by?.into) {
        set({ baskets: { ...baskets, [pluginId]: list.filter((b) => b.id !== item.id) }, picks: get().picks.filter((p) => p.id !== item.id) });
        return saveBaskets();
      }
      putEntry(item, (e) => {
        const out: BasketItem = { ...e };
        delete out.only;
        delete out.picked;
        return out;
      });
      if (by?.chose) set({ picks: get().picks.filter((p) => p.id !== item.id) });
      return;
    }
    if (!was && basketFull(list)) return;
    putEntry(item, (e) => {
      const out: BasketItem = { ...e, only: [...only].sort((a, b) => a - b), picked: { into: by ? by.into : !was, chose: by ? by.chose || !chosen : !chosen } };
      const series = seriesKept(e.series, (i) => only.includes(i));
      if (series.length) out.series = series;
      else delete out.series;
      return out;
    });
    if (!chosen) set({ picks: [...get().picks, item] });
  },

  knowWork(item: FindItem) {
    const { pluginId, baskets, basketsFor } = get();
    if (!pluginId || basketsFor !== useStore.getState().root) return;
    const list = baskets[pluginId] ?? [];
    const was = list.find((b) => b.id === item.id);
    if (!was || (was.pages >= item.pages && (was.tags.length || !item.tags.length))) return;
    set({ baskets: { ...baskets, [pluginId]: list.map((b) => (b.id === item.id ? knownBest(b, item) : b)) } });
    saveBaskets();
  },

  setImportAs(item: FindItem, as: ImportAs) {
    // Said either way: on a platform whose works are albums, not an album is a choice too.
    putEntry(item, (e) => ({ ...e, as, album: as === "album" }));
  },

  setSeries(item: FindItem, series: number[][]) {
    putEntry(item, (e) => {
      const kept = (i: number) => !e.only || e.only.includes(i);
      const out: BasketItem = { ...e, series: seriesKept(series, kept) };
      if (!out.series!.length) delete out.series;
      // Series made among its pages: they come in as single pictures, those series among them.
      if (out.series && importAsOf(e, !!useFinders.getState().finders[get().pluginId!]?.albums) !== "singles") Object.assign(out, { as: "singles", album: false });
      return out;
    });
  },

  async check(item: FindItem) {
    const { pluginId } = get();
    const f = pluginId ? useFinders.getState().finders[pluginId] : null;
    if (!pluginId || !f) return;
    const epoch = checkEpoch;
    // An answer for another platform, site or library than the one on show is dropped.
    const put = (c: HaveCheck) => epoch === checkEpoch && set({ checks: { ...get().checks, [item.id]: c } });
    put({ state: "checking" });
    try {
      const st = useStore.getState();
      await Promise.all([st.loadAll(), useDupes.getState().loadCache()]);
      // A work of several pages: each of its pages (up to 12), at preview size; else its picture.
      // Fingerprinted once: kept for the next time.
      const kept = item.pages > 1 ? Array.from({ length: Math.min(12, item.pages) }, (_, i) => get().sigs[`${f.platform}:${item.id}:p${i}`]) : [get().sigs[`${f.platform}:${item.id}`]];
      const hashes = kept.every(Boolean)
        ? (kept as ImageHashResult[])
        : item.pages > 1
          ? (await Promise.all((await finder.work(pluginId, item.id)).pages.slice(0, 12).map((p, i) => get().workSig(pluginId, f.platform, `${item.id}:p${i}`, p.preview, f.imageHeaders)))).filter((h): h is ImageHashResult => !!h)
          : [await get().workSig(pluginId, f.platform, item.id, item.thumb, f.imageHeaders)].filter((h): h is ImageHashResult => !!h);
      const now = useStore.getState();
      const found = findInLibrary({ platform: f.platform, id: item.id }, hashes, now.allItems, now.library?.sources ?? {}, useDupes.getState().cache);
      // A source and an artist only for copies surely it: ones it was imported as, and pictures that look
      // alike enough. A picture less alike, or a name with its digits, is shown as a hint, never credited.
      const sure = found.matches.filter((m) => m.why === "imported" || (m.why === "picture" && (m.score ?? 0) >= SURE_MATCH));
      put({ state: "done", ...found, artist: await credit(f.platform, item, sure.map((m) => m.item)) });
      if (epoch !== checkEpoch) return;
      // In the basket: remembered there, so it isn't asked again.
      const basket = get().baskets[pluginId] ?? [];
      if (basket.some((b) => b.id === item.id)) {
        set({ baskets: { ...get().baskets, [pluginId]: basket.map((b) => (b.id === item.id ? { ...b, seen: { at: Date.now(), have: found.matches.length > 0 } } : b)) } });
        saveBaskets();
      }
    } catch (e) {
      put({ state: "failed", error: String(e).replace(/^Error: /, "") });
    }
  },

  async checkBasket(again = false) {
    const { pluginId } = get();
    const f = pluginId ? useFinders.getState().finders[pluginId] : null;
    if (!pluginId || !f) return;
    const list = (get().baskets[pluginId] ?? []).filter((b) => again || !b.seen);
    if (!list.length) return;
    const { job, gate } = steppedJob({ title: `Looking for ${list.length} of the basket in your library`, source: "Find", total: list.length });
    let have = 0;
    let fresh = 0;
    let failed = 0;
    try {
      for (const [i, item] of list.entries()) {
        if (!(await gate.pass())) break;
        // Not a library key: Activity shows its name, not a picture of the library's.
        job.update({ done: i, items: [{ key: `find:${item.id}`, name: item.title || item.id }] });
        await get().check(item);
        const c = get().checks[item.id];
        if (c?.state === "done") {
          if (c.matches.length) have++;
          else fresh++;
        } else failed++;
      }
    } finally {
      job.finish();
    }
    useStore.getState().toast(`${have + fresh} of the basket looked for: ${fresh} not in your library, ${have} in it${failed ? `; ${failed} couldn't be checked` : ""}`, failed ? "warn" : "ok");
  },
}));

/**
 * The library's copies of a work found by "Do I have this?": given the work's artist (the one linked
 * to that account, else one made, linked and filled in) where they have none yet (an album's pages:
 * the album), and noted as from that work, as an import notes it, so they show as had from then on.
 */
async function credit(platform: string, item: FindItem, found: MediaItem[]): Promise<HaveArtist | undefined> {
  if (!found.length) return undefined;
  const lib = useStore.getState().library;
  // Noted on each copy that doesn't know this work yet: beside the work it came in as, for one that did (a crosspost).
  const unnoted = found.filter((it) => !hasWork(lib?.sources?.[it.key], { platform, id: item.id }));
  if (unnoted.length) useStore.getState().addSources(unnoted.map((it) => [it.key, { platform, id: item.id, url: item.url ?? "", title: item.title, author: item.author, tags: item.tags, date: item.date, adult: item.adult, ...(item.language ? { language: item.language } : {}), added: Date.now() }]));
  if (!item.author?.id) return undefined;
  // The maker where they are: on the work's platform, or another its plugin knows them by.
  const on = item.author.platform ?? platform;
  const { useArtists, linkedArtist, artistKeyOf } = await import("./artistsStore");
  const doc = await useArtists.getState().load();
  if (!doc) return undefined;
  const keys = [...new Set(found.map(artistKeyOf))];
  const linked = linkedArtist(doc, on, item.author.id);
  const already = linked ? keys.filter((k) => doc.items[k]?.includes(linked.id)).length : 0;
  const others = keys.filter((k) => doc.items[k]?.length && !(linked && doc.items[k].includes(linked.id))).length;
  // Not what was said not to be theirs, nor for an account whose artist was removed.
  const no = new Set(doc.notTheirs ?? []);
  const open = !linked && doc.dismissed.includes(`${on}:${item.author.id}`) ? [] : keys.filter((k) => !doc.items[k]?.length && !(linked && no.has(`${linked.id}|${k}`)));
  if (!open.length) return linked ? { id: linked.id, name: linked.name, given: [], already, others } : undefined;
  const id = await useArtists.getState().accept({ key: `${on}:${item.author.id}`, platform: on, authorId: item.author.id, name: item.author.name, account: item.author.account, url: item.author.url ?? null, items: open, artist: linked });
  const artist = id ? useArtists.getState().doc?.artists[id] : null;
  return artist ? { id: artist.id, name: artist.name, given: open, already, others } : undefined;
}

/* ---------- the basket, saved searches and what has been seen: kept with the library ---------- */

function seenSet(platform: string): Set<string> {
  let s = seenSets.get(platform);
  if (!s) seenSets.set(platform, (s = new Set(useFind.getState().seen[platform] ?? [])));
  return s;
}

function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* no storage */
  }
}

/** What the library just left held, for a save still waiting to write it (the store is emptied at once). */
let leaving: { root: string; state: Pick<FindState, "basketsFor" | "baskets" | "sigs" | "saved" | "seen" | "icons" | "takenOut"> } | null = null;

async function writeFind(root: string) {
  const { basketsFor, baskets, sigs, saved, seen, icons, takenOut } = leaving?.root === root ? leaving.state : useFind.getState();
  if (basketsFor === root) await api.findStateSave(root, { version: 1, baskets, sigs, saved, seen, icons, takenOut });
}
const findSave = debounced("find", 400, writeFind, "Find's data");
// What has passed the screen is saved more slowly: scrolling marks works seen a few at a time, and
// the list can hold tens of thousands of ids a platform, so saving it at the usual pace rewrote a
// large file every half second. Both saves write the whole state, so one landing after the other
// changes nothing; both are written at once when the library closes.
const seenSave = debounced("find-seen", 5000, writeFind, "Find's data");
function saveBaskets() {
  const { basketsFor } = useFind.getState();
  if (basketsFor) findSave.schedule(basketsFor);
}
function saveSeen() {
  const { basketsFor } = useFind.getState();
  if (basketsFor) seenSave.schedule(basketsFor);
}

/** Whether the view's option is the one it started at, not one the reader chose. */
let optionAuto = false;

/** The current view's first page (reset) or its next one; a newer view's load wins. */
async function load(reset: boolean) {
  const s = useFind.getState();
  if (!s.pluginId) return;
  const mine = ++serial;
  const { view } = s;
  useFind.setState({ loading: true, error: null });
  try {
    const page = await finder.list(s.pluginId, { section: view.section, query: view.query || undefined, option: view.option || undefined, author: view.author?.id, tag: view.tag || undefined, cursor: reset ? undefined : (s.next ?? undefined) });
    if (mine !== serial) return;
    const have = new Set(reset ? [] : useFind.getState().items.map((i) => i.id));
    const artistsHave = new Set(reset ? [] : useFind.getState().artists.map((a) => a.id));
    useFind.setState({
      items: [...(reset ? [] : useFind.getState().items), ...page.items.filter((i) => !have.has(i.id))],
      artists: [...(reset ? [] : useFind.getState().artists), ...page.artists.filter((a) => !artistsHave.has(a.id))],
      artist: page.artist ?? useFind.getState().artist,
      next: page.next,
      title: page.title ?? useFind.getState().title,
      total: page.total ?? (reset ? null : useFind.getState().total),
      loading: false,
    });
    // A saved search opened: what it shows now is what it has shown, and nothing is new in it any more.
    const visit = useFind.getState().visit;
    if (reset && visit)
      useFind.setState({
        saved: useFind.getState().saved.map((x) => (x.id === visit.id && sameView(x.view, view) ? { ...x, mark: newestOf(page.items.map((i) => i.id), x.mark), openedAt: Date.now(), fresh: 0, more: false, checkedAt: Date.now() } : x)),
      });
    if (reset && visit) saveBaskets();
    // An artist with none of the first kind of work (only manga, say): their next kind that has some.
    if (reset && optionAuto && view.section === "artist" && !view.tag && !page.items.length && !page.next) {
      const opts = useFinders.getState().finders[s.pluginId]?.artistOptions ?? [];
      const next = opts[opts.findIndex((o) => o.value === view.option) + 1];
      if (next) {
        useFind.setState({ view: { ...view, option: next.value } });
        return load(true);
      }
    }
  } catch (e) {
    if (mine !== serial) return;
    useFind.setState({ loading: false, error: String(e).replace(/^Error: /, "") });
    if (signedOutError(e)) useFind.setState({ account: { signedIn: false } });
  }
}

/* ---------- images: through the platform's plugin grant, a few at a time, kept in memory only ---------- */

// Kept while they are at most this many and, once their bytes are known, take at most this much
// memory: a platform's full-size pictures run to several megabytes each, and 800 of them on a count
// alone could hold gigabytes.
const KEEP = 800;
const BUDGET = 256 * 1024 * 1024;
const images = new Map<string, { p: Promise<string>; bytes: number }>();
let held = 0;

/** The oldest pictures let go (their object URLs revoked) while there are too many or they hold too much. */
function evict() {
  while (images.size > 1 && (images.size > KEEP || held > BUDGET)) {
    const [old, entry] = images.entries().next().value!;
    images.delete(old);
    held -= entry.bytes;
    void entry.p.then(URL.revokeObjectURL, () => {});
  }
}
let running = 0;
const queued: (() => void)[] = [];

function slot<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const go = () => {
      running++;
      fn()
        .then(resolve, reject)
        .finally(() => {
          running--;
          queued.shift()?.();
        });
    };
    if (running < 6) go();
    else queued.push(go);
  });
}

/** An object URL for a platform's image (never written to disk). */
/** An icon kept with the library is at most this long (as a `data:` address): a small picture. */
const ICON_MAX = 96 * 1024;

/** A fetched picture (an object URL) as a `data:` address, to keep. */
async function asData(objectUrl: string): Promise<string | null> {
  const blob = await fetch(objectUrl).then((r) => r.blob());
  if (blob.size > (ICON_MAX * 3) / 4) return null;
  return new Promise((done) => {
    const r = new FileReader();
    r.onload = () => done(typeof r.result === "string" ? r.result : null);
    r.onerror = () => done(null);
    r.readAsDataURL(blob);
  });
}

/** An icon fetched as it shows (connected): kept with the library for when it can't be fetched. */
export function keepFetchedIcon(url: string, objectUrl: string) {
  if (useFind.getState().icons[url]) return;
  void asData(objectUrl)
    .then((d) => d && useFind.getState().keepIcon(url, d))
    .catch(() => {});
}

/** Every platform's and site's icon not kept yet, fetched and kept, where going online is allowed. */
async function keepIcons() {
  const { icons, basketsFor } = useFind.getState();
  if (!basketsFor) return;
  for (const f of Object.values(useFinders.getState().finders)) {
    if (!mayGoOnline(f.pluginId)) continue;
    for (const url of [f.icon, ...(f.sites?.list.map((s) => s.icon) ?? [])]) {
      if (!url || url.startsWith("data:") || icons[url]) continue;
      await findImage(f.pluginId, url)
        .then((o) => keepFetchedIcon(url, o))
        .catch(() => {});
    }
  }
}

export function findImage(pluginId: string, url: string): Promise<string> {
  if (!mayGoOnline(pluginId)) return Promise.reject(new Error(NOT_CONNECTED));
  const k = `${pluginId} ${url}`;
  const have = images.get(k);
  if (have) {
    // Used again: to the back of the line for eviction.
    images.delete(k);
    images.set(k, have);
    return have.p;
  }
  const headers = useFinders.getState().finders[pluginId]?.imageHeaders ?? {};
  const entry = { p: null as unknown as Promise<string>, bytes: 0 };
  entry.p = slot(() => api.findImage(pluginId, url, headers)).then((buf) => {
    // Its size counts from when the bytes arrive (it is 0 while loading); not if it was let go meanwhile.
    if (images.get(k) === entry) {
      entry.bytes = buf.byteLength;
      held += entry.bytes;
      evict();
    }
    return URL.createObjectURL(new Blob([buf]));
  });
  entry.p.catch(() => {
    if (images.get(k) === entry) images.delete(k);
  });
  images.set(k, entry);
  evict();
  return entry.p;
}

/** The animations played last, kept to play again at once: a few, as each can hold many MB. */
const animations = new Map<string, Promise<{ pictures: Blob[]; delays: number[] }>>();
const ANIMATIONS_KEPT = 3;

/** An animation's frames and how long each shows (ms), fetched through its plugin, in Activity (`title`); `gone` stops it. */
export function findFrames(pluginId: string, id: string, title: string, gone?: AbortSignal): Promise<{ pictures: Blob[]; delays: number[] }> {
  if (!mayGoOnline(pluginId)) return Promise.reject(new Error(NOT_CONNECTED));
  // The site too: a plugin of several has its own works on each.
  const k = JSON.stringify([pluginId, useFinders.getState().finders[pluginId]?.sites?.current ?? null, id]);
  const got =
    animations.get(k) ??
    (async () => {
      const { animation } = await finder.files(pluginId, id);
      if (!animation) throw new Error("the platform gave no frames for it");
      if (!mayGoOnline(pluginId)) throw new Error(NOT_CONNECTED);
      if (gone?.aborted) throw new Error("stopped");
      const headers = useFinders.getState().finders[pluginId]?.imageHeaders ?? {};
      const packed = await api.findFrames(pluginId, animation.zip, animation.frames.map((f) => f.file), headers, title, gone);
      return { pictures: unpackFrames(packed), delays: animation.frames.map((f) => f.delay) };
    })();
  // Used again: to the back of the line, the oldest let go.
  animations.delete(k);
  animations.set(k, got);
  got.catch(() => animations.get(k) === got && animations.delete(k));
  for (const old of [...animations.keys()].slice(0, -ANIMATIONS_KEPT)) animations.delete(old);
  return got;
}

/** A platform's image once `show` (in view): its object URL, or null while it loads or if it can't. */
export function useFindImage(pluginId: string | null, url: string | null, show = true): { src: string | null; failed: boolean } {
  const [state, setState] = useState<{ for: string | null; src: string | null; failed: boolean }>({ for: null, src: null, failed: false });
  // Not asked for while it may not go online (rather than failing for good): asked for once it may.
  const allowed = useMayGoOnline(pluginId);
  const key = pluginId && url && allowed ? `${pluginId} ${url}` : null;
  useEffect(() => {
    if (!key || !show || state.for === key) return;
    let live = true;
    findImage(pluginId!, url!).then(
      (src) => live && setState({ for: key, src, failed: false }),
      () => live && setState({ for: key, src: null, failed: true }),
    );
    return () => {
      live = false;
    };
  }, [key, show, pluginId, url, state.for]);
  return state.for === key ? state : { src: null, failed: false };
}

/** The library's pictures from this platform, by the work's id there: what was brought in already. */
export function useHave(platform: string | null): Set<string> {
  const sources = useStore((s) => s.library?.sources);
  const [have, setHave] = useState<Set<string>>(new Set());
  useEffect(() => {
    setHave(new Set(Object.values(sources ?? {}).flatMap((s) => allSources(s).filter((x) => x.platform === platform).map((x) => x.id))));
  }, [sources, platform]);
  return have;
}

/**
 * A work on a platform shown in Find, looked at closer: from what its plugin says of it. In the
 * browser when no plugin has the platform or it can't say (`url`, where there is one).
 */
export async function showWork(platform: string, id: string, url: string | null): Promise<void> {
  const f = Object.values(useFinders.getState().finders).find((x) => x.platform === platform);
  const inBrowser = () => {
    if (url) void import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(url));
  };
  if (!f) return inBrowser();
  try {
    const { item } = await finder.work(f.pluginId, id);
    useFind.getState().choose(f.pluginId);
    useStore.getState().openFind();
    useFind.setState({ lookAt: item });
  } catch {
    useStore.getState().toast(`${f.name} couldn't show that work${url ? "; it opened in your browser" : ""}`, "info");
    inBrowser();
  }
}

// A connection made: the icons not kept yet fetched and kept, for the next time it isn't.
useOnline.subscribe((s, prev) => {
  if (s.connected !== prev.connected || s.settings.ask !== prev.settings.ask) void keepIcons();
});

// Another library (or none): what Find holds of the last one goes, so nothing of it shows or is acted
// on in this one: its "in your library" checks, the works and artist being looked at, the picks, the
// account (kept with the library); a request still on its way is dropped when it comes.
useStore.subscribe((s, p) => {
  if (s.root === p.root) return;
  serial++;
  checkEpoch++;
  // What waits to be saved of the library left is written first, from what it held; then Find holds nothing of it.
  const { basketsFor, baskets, sigs, saved, seen, icons, takenOut } = useFind.getState();
  if (basketsFor) {
    leaving = { root: basketsFor, state: { basketsFor, baskets, sigs, saved, seen, icons, takenOut } };
    const mine = leaving;
    void Promise.all([findSave.flush(), seenSave.flush()]).finally(() => {
      if (leaving === mine) leaving = null;
    });
  }
  seenSets.clear();
  useFind.setState({ account: null, accountFor: null, items: [], artists: [], artist: null, next: null, title: null, total: null, error: null, loading: false, picks: [], checks: {}, sigs: {}, lookAt: null, visit: null, baskets: {}, basketsFor: null, saved: [], seen: {}, seenBefore: new Set(), icons: {}, takenOut: {} });
});

/** Where a sign-in is kept, said plainly before it is made. */
export function whereKept(vault: { exists: boolean; unlocked: boolean } | null): { text: string; ok: boolean } {
  if (vault?.exists && vault.unlocked) return { text: "It is kept with this library, in its vault (encrypted), not on this computer.", ok: true };
  if (vault?.exists) return { text: "This library's vault is locked: unlock it first, so the sign-in goes into it.", ok: false };
  return { text: "It is kept with this library on its drive, not on this computer, unencrypted: anyone with the drive could use it until you sign out. Encrypt the library to keep it in its vault.", ok: true };
}

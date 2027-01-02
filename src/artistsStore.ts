/**
 * The library's artists: who made its pictures. Kept with the library (in its vault when it has one):
 * each artist, the platform accounts they're linked to and what those say (an icon, a description,
 * their other pages), and the pictures given them, by key, following moves. Pictures brought in
 * through Find are given their maker by themselves (`adopt`), who is made an artist if they aren't one.
 */
import { debounced } from "./lib/pending";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { api } from "./lib/api";
import { onLibrary } from "./lib/libraryEvents";
import { base64 } from "./lib/base64";
import { rekeyRecord, type Mover } from "./lib/moves";
import { cacheValid, type ImageSig } from "./lib/dupes";
import { likeness, LIKE_MATCH, sigOf } from "./lib/findCheck";
import { steppedJob } from "./lib/jobs";
import type { ItemSource, MediaItem } from "./lib/types";
import { originalOf, useStore } from "./store";
import { finder, useFinders } from "./plugins/find";
import { hasWork } from "./lib/sources";
import { sameName } from "./lib/names";
import { mayGoOnline, NOT_CONNECTED } from "./lib/online";

export interface ArtistLink {
  /** The platform as Find knows it (its plugin's `platform` id) and the artist's id there. */
  platform: string;
  id: string;
  account: string;
  url: string | null;
  /** Whether the reader follows them there, as the platform last said; unset while it hasn't been asked. */
  followed?: boolean;
}

export interface LocalArtist {
  id: string;
  name: string;
  /** Named by the user: a refresh from the platform leaves the name alone. */
  renamed: boolean;
  links: ArtistLink[];
  /** Their icon, kept with the library (`artist-<id>.jpg`), and when it was saved (to show the new one). */
  avatar: string | null;
  avatarAt: number;
  /** The icon was cut from their art here: a refresh from the platform leaves it alone. */
  avatarChosen?: boolean;
  bio: string;
  region: string;
  /** The stickers on their banner (Scrapbook's, by id). */
  banner?: string;
  /** Their other pages, as their platform profile lists them. */
  pages: { label: string; url: string }[];
  /** When the platform was last asked about them. */
  fetched: number | null;
  added: number;
  /** The list they were put in by hand; unset, `listOf` says. */
  list?: ArtistList;
}

export interface ArtistsDoc {
  /** The version it was written as: one from a newer Quire is kept as it is, and the backend refuses to save over it. */
  version: number;
  artists: Record<string, LocalArtist>;
  /** Item key → its artist (one: a list for older docs); `album:<album key>` → an album's (`albumArtistKey`). */
  items: Record<string, string[]>;
  /** What an album's pages were given before the album was, by page: theirs again once one leaves it. */
  pageItems?: Record<string, string[]>;
  /** Albums given their artist by themselves (`adopt`): taken back once other makers' pages join them. */
  auto?: string[];
  /** Platform accounts ("platform:id") whose artist was removed: not made one again by what comes in. */
  dismissed: string[];
  /** Their works on platforms looked for in the library, by artist: when, and which (a later look only does new ones). */
  looked?: Record<string, { at: number; works: string[] }>;
  /** Pictures found to be one of an artist's works, waiting for a yes. */
  found?: FoundWork[];
  /** Found ones turned down: "<artist>|<key>". */
  notTheirs?: string[];
  /** Artists said not to be the same, though they share a page: "<id>|<id>", in order. */
  notSame?: string[];
}

/** A picture in the library found to be one of an artist's works on their platform (the same picture). */
export interface FoundWork {
  artist: string;
  /** What would be theirs: the picture, or its album (`artistKeyOf`). */
  key: string;
  /** The picture that is the work. */
  item: string;
  platform: string;
  work: string;
  title: string;
  url: string | null;
  /** How alike (`likeness`): `SURE_MATCH` and more, surely it. */
  score: number;
  at: number;
  /** How many of their works look like it (one work in several languages, say): this, the likeliest, stands for them. */
  matches?: number;
}

/** The artist named what was typed, however an accent is written (a name from a macOS folder is decomposed). */
export const artistNamed = <T extends { name: string }>(artists: T[], typed: string): T | undefined => artists.find((x) => sameName(x.name, typed));

/**
 * Found pictures, one each (a picture or album several of their works look like is one picture of
 * theirs, not several): the likeliest work stands for the others, which it counts.
 */
export function foundOnce(found: FoundWork[]): FoundWork[] {
  const by = new Map<string, FoundWork>();
  for (const f of found) {
    const k = `${f.artist}|${f.key}`;
    const was = by.get(k);
    const matches = (was?.matches ?? (was ? 1 : 0)) + (f.matches ?? 1);
    by.set(k, { ...(was && was.score >= f.score ? was : f), matches });
  }
  return [...by.values()];
}

/** What came in from one platform account, with no artist yet: who to make (or give it to). */
export interface Unclaimed {
  key: string;
  platform: string;
  authorId: string;
  name: string;
  account: string;
  /** Their page there, when the platform is another than the work's (see ItemSource's author). */
  url: string | null;
  /** As artists are kept: a picture's key, an album's `albumArtistKey`. */
  items: string[];
  /** The library's artist linked to that account already, if one is. */
  artist: LocalArtist | null;
}

const empty = (): ArtistsDoc => ({ version: 1, artists: {}, items: {}, dismissed: [] });

/** Where an album's artists are kept (a translated version's are its original's), beside the pictures' (as the tags keep an album's). */
export const albumArtistKey = (albumKey: string) => `album:${originalOf(albumKey)}`;
const isAlbumArtistKey = (key: string) => key.startsWith("album:");
const keptKey = (key: string) => (isAlbumArtistKey(key) ? albumArtistKey(key.slice("album:".length)) : key);

/** What was said of an artist (found ones turned down, pairs said not to be the same) moved to the one they were joined into, each once. */
function moveSaid(doc: ArtistsDoc, from: string, into: string): Pick<ArtistsDoc, "notTheirs" | "notSame"> {
  const notTheirs = [...new Set((doc.notTheirs ?? []).map((n) => (n.startsWith(`${from}|`) ? `${into}|${n.slice(from.length + 1)}` : n)))];
  const notSame = [
    ...new Set(
      (doc.notSame ?? []).flatMap((n) => {
        const [a, b] = n.split("|").map((x) => (x === from ? into : x));
        return a === b ? [] : [pairKey(a, b)];
      }),
    ),
  ];
  return { notTheirs, notSame };
}

/** Linked albums are one: a translated version's artist joins its original (whose own wins). */
function joined(doc: ArtistsDoc): ArtistsDoc {
  const links = Object.entries(useStore.getState().library?.albumTranslations ?? {});
  if (!links.some(([, t]) => doc.items[`album:${t}`])) return doc;
  const items = { ...doc.items };
  for (const [o, t] of links) {
    if (!items[`album:${t}`]) continue;
    items[`album:${o}`] ??= items[`album:${t}`];
    delete items[`album:${t}`];
  }
  return { ...doc, items };
}
/** Whose a picture is said to be: its album's, when it is an album's page; else its own. */
export const artistKeyOf = (item: { key: string; albumKey?: string }) => (item.albumKey ? albumArtistKey(item.albumKey) : item.key);

/** The library's artist linked to a platform account. */
export function linkedArtist(doc: ArtistsDoc | null, platform: string, id: string): LocalArtist | null {
  return Object.values(doc?.artists ?? {}).find((a) => a.links.some((l) => l.platform === platform && l.id === id)) ?? null;
}

/** An address as artists' pages are compared: without its scheme, "www.", trailing slash or #part, in any case. Null for a site's front page. */
function addressKey(url: string | null): string | null {
  try {
    const u = new URL(url ?? "");
    const path = u.pathname.replace(/\/+$/, "");
    return path || u.search ? `${u.hostname.replace(/^www\./, "")}${path}${u.search}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Other artists who share a page with this one (an address one has as an account and the other
 * lists, say): likely the same person, met on two platforms. Only a suggestion: joining them is
 * the reader's yes.
 */
export function sameArtists(doc: ArtistsDoc | null, id: string): { artist: LocalArtist; via: string }[] {
  const me = doc?.artists[id];
  if (!doc || !me) return [];
  const addresses = (a: LocalArtist) => new Set([...a.links.map((l) => l.url), ...a.pages.map((p) => p.url)].map(addressKey).filter((x): x is string => !!x));
  const mine = addresses(me);
  const notSame = new Set(doc.notSame ?? []);
  const out: { artist: LocalArtist; via: string }[] = [];
  for (const other of Object.values(doc.artists)) {
    if (other.id === id || notSame.has(pairKey(id, other.id))) continue;
    const via = [...addresses(other)].find((x) => mine.has(x));
    if (via) out.push({ artist: other, via });
  }
  return out;
}

/** Who made a picture, by where it came from (`who`: the artist linked to that account, or the account). */
function makers(doc: ArtistsDoc, sources: Record<string, ItemSource>) {
  const linked = new Map<string, LocalArtist>(Object.values(doc.artists).flatMap((a) => a.links.map((l) => [`${l.platform}:${l.id}`, a])));
  return (key: string) => {
    const s = sources[key];
    if (!s?.author?.id) return null;
    // On the platform they are on: the work's, or another its maker is known by.
    const platform = s.author.platform ?? s.platform;
    const account = `${platform}:${s.author.id}`;
    const artist = linked.get(account) ?? null;
    return { account, platform, author: s.author, artist, who: artist?.id ?? account };
  };
}

/**
 * The pictures and albums whose maker is known from the platform they came from, with no artist yet:
 * grouped by account, most first. An album is one maker's when they made every page that says who
 * made it, and those are at least half of it (one put together from several makers' isn't anyone's).
 * Left out: what was said not to be theirs, and accounts whose artist was removed.
 */
export function unclaimed(doc: ArtistsDoc, sources: Record<string, ItemSource>, items: Pick<MediaItem, "key" | "albumKey">[]): Unclaimed[] {
  const removed = new Set(doc.dismissed);
  const not = new Set(doc.notTheirs ?? []);
  const groups = new Map<string, Unclaimed>();
  const makerOf = makers(doc, sources);
  const claim = (m: NonNullable<ReturnType<typeof makerOf>>, key: string) => {
    if (m.artist ? not.has(`${m.artist.id}|${key}`) : removed.has(m.account)) return;
    let g = groups.get(m.account);
    if (!g) groups.set(m.account, (g = { key: m.account, platform: m.platform, authorId: m.author.id, name: m.author.name, account: m.author.account ?? "", url: m.author.url ?? null, items: [], artist: m.artist }));
    g.items.push(key);
  };
  const pages = new Map<string, string[]>();
  for (const it of items) {
    if (it.albumKey) pages.set(it.albumKey, [...(pages.get(it.albumKey) ?? []), it.key]);
    else if (!doc.items[it.key]?.length) {
      const m = makerOf(it.key);
      if (m) claim(m, it.key);
    }
  }
  // An album kept in two languages is one: its original says whose it is, if it does.
  const taken = new Set<string>();
  for (const [album, keys] of [...pages].sort(([x], [y]) => Number(originalOf(x) !== x) - Number(originalOf(y) !== y))) {
    const key = albumArtistKey(album);
    if (doc.items[key]?.length || taken.has(key)) continue;
    const made = keys.map(makerOf).filter((m) => m !== null);
    if (!made.length || made.length * 2 < keys.length || made.some((m) => m.who !== made[0].who)) continue;
    taken.add(key);
    claim(made[0], key);
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name));
}

/**
 * Pages of an album given an artist each, as the album's (as whose an album's pages are is kept):
 * when those are at least half of it and agree, and the album says no other. What a page had is
 * remembered, and is its own again once it is out of the album (moved there and back).
 */
function pagesAsAlbums(doc: ArtistsDoc, items: Pick<MediaItem, "key" | "albumKey">[]): ArtistsDoc {
  const next = { ...doc.items };
  const pageItems = { ...doc.pageItems };
  const albums = new Map<string, string[]>();
  let changed = false;
  for (const it of items) {
    if (it.albumKey) albums.set(it.albumKey, [...(albums.get(it.albumKey) ?? []), it.key]);
    else if (pageItems[it.key]) {
      if (!next[it.key]?.length) next[it.key] = pageItems[it.key];
      delete pageItems[it.key];
      changed = true;
    }
  }
  for (const [album, pages] of albums) {
    const given = pages.filter((k) => next[k]?.length);
    const key = albumArtistKey(album);
    const who = new Set([...given, key].flatMap((k) => next[k] ?? []));
    if (!given.length || given.length * 2 < pages.length || who.size !== 1) continue;
    for (const k of given) {
      pageItems[k] = next[k];
      delete next[k];
    }
    next[key] = [...who];
    changed = true;
  }
  return changed ? { ...doc, items: next, pageItems } : doc;
}

/** Albums that were given their artist by themselves, whose pages are several makers' by now: nobody's again. */
function mixedLetGo(doc: ArtistsDoc, sources: Record<string, ItemSource>, items: Pick<MediaItem, "key" | "albumKey">[]): ArtistsDoc {
  if (!doc.auto?.length) return doc;
  const makerOf = makers(doc, sources);
  const by = new Map<string, Set<string>>();
  for (const it of items) {
    const who = it.albumKey && makerOf(it.key)?.who;
    if (who) by.set(it.albumKey!, (by.get(it.albumKey!) ?? new Set()).add(who));
  }
  // An album kept in two languages is one: it stays theirs while one of the two is one maker's.
  const mixed = new Map<string, boolean>();
  for (const [album, who] of by) mixed.set(albumArtistKey(album), who.size > 1 && mixed.get(albumArtistKey(album)) !== false);
  const gone = new Set(doc.auto.filter((k) => mixed.get(k)));
  if (!gone.size) return doc;
  return { ...doc, items: Object.fromEntries(Object.entries(doc.items).filter(([k]) => !gone.has(k))), auto: doc.auto.filter((k) => !gone.has(k)) };
}

/** The pages of each album, by its artist key: worked out once for a list of pictures (many makers can be given theirs at once). */
let pagesWere: { items: MediaItem[]; pages: Map<string, string[]> } | null = null;
function pagesByAlbum(): Map<string, string[]> {
  const items = useStore.getState().allItems;
  if (pagesWere?.items === items) return pagesWere.pages;
  const pages = new Map<string, string[]>();
  for (const i of items) {
    if (!i.albumKey) continue;
    const key = albumArtistKey(i.albumKey);
    const had = pages.get(key);
    if (had) had.push(i.key);
    else pages.set(key, [i.key]);
  }
  pagesWere = { items, pages };
  return pages;
}

/** What is remembered of these albums' pages, and of how the albums were given, dropped: the reader said whose they are. */
function saidByHand(doc: ArtistsDoc, keys: Set<string>): Pick<ArtistsDoc, "pageItems" | "auto"> {
  const albums = [...keys].filter(isAlbumArtistKey);
  if (!albums.length || (!doc.pageItems && !doc.auto)) return {};
  const theirs = pagesByAlbum();
  const known = albums.flatMap((a) => theirs.get(a) ?? []).filter((k) => doc.pageItems && k in doc.pageItems);
  const pageItems = known.length ? { ...doc.pageItems } : doc.pageItems;
  for (const k of known) delete pageItems![k];
  return { pageItems, auto: doc.auto?.some((k) => keys.has(k)) ? doc.auto.filter((k) => !keys.has(k)) : doc.auto };
}

/**
 * Whether they are followed, by what a platform says now. One with several sites speaks for the
 * site shown only: not followed there says nothing of the others, so "followed" stays.
 */
const followedNow = (platform: string, was: boolean | undefined, says: boolean | undefined) => (was && Object.values(useFinders.getState().finders).some((f) => f.platform === platform && f.sites) ? true : says);

/** Which of the two lists an artist is in: those the reader keeps, or those who only came in with what was imported. */
export type ArtistList = "yours" | "imported";

/**
 * Yours: put there, followed on a platform they are linked on, on none, or named by hand. Else they
 * are only known from what was brought in.
 */
export const listOf = (a: LocalArtist): ArtistList => a.list ?? (a.renamed || !a.links.length || a.links.some((l) => l.followed) ? "yours" : "imported");

/** How many of the library's pictures each artist has (`albums`: how many albums). */
export function countsOf(doc: ArtistsDoc | null, albums = false): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, ids] of Object.entries(doc?.items ?? {})) if (isAlbumArtistKey(k) === albums) for (const id of ids) out[id] = (out[id] ?? 0) + 1;
  return out;
}

/** How much of the library each artist has, for putting them in order: their pictures and their albums, an album counting as one. */
export function worksOf(doc: ArtistsDoc | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const ids of Object.values(doc?.items ?? {})) for (const id of ids) out[id] = (out[id] ?? 0) + 1;
  return out;
}

/** The Home's filters go by who artists are: told who each is now (null: gone). */
const tellHome = (to: (id: string) => string | null) => void import("./home/store").then(({ useHome }) => useHome.getState().refer("artists", to)).catch(() => {});

const newId = () => `ar${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

interface ArtistsState {
  doc: ArtistsDoc | null;
  docRoot: string | null;
  /** The artist whose page is open. */
  open: string | null;
  /** Artists being asked about on their platform, and what is happening. */
  busy: Record<string, string>;
  load(): Promise<ArtistsDoc | null>;
  setOpen(id: string | null): void;
  create(name: string, link?: ArtistLink): string | null;
  rename(id: string, name: string): void;
  setBanner(id: string, banner: string | null): void;
  remove(id: string): void;
  /** `from` is the same artist as `into`: its pictures, links and pages go there. */
  merge(from: string, into: string): void;
  /** Two artists who share a page aren't the same: not suggested as one again. */
  notSame(a: string, b: string): void;
  /** These are this artist's (in place of any other: one artist a picture). */
  assign(keys: string[], id: string): void;
  unassign(keys: string[], id: string): void;
  /** Linked albums are one: a translated version's artist joins its original's. */
  joinVersions(): void;
  /** Unlinked from its original, a translated version keeps a copy of the artist the two had. */
  splitVersion(original: string, translation: string): Promise<void>;
  /** Link an artist to a platform account by its address (asking each platform whose it is), then fill them in. */
  linkByAddress(id: string, url: string): Promise<void>;
  /** Link an artist to a platform account (the same person there too), and fill in from it what they lack. */
  linkTo(id: string, link: ArtistLink): Promise<void>;
  unlink(id: string, link: ArtistLink): void;
  /** Their icon, description and pages again from the platform they're linked to. */
  refresh(id: string): Promise<void>;
  /** Their icon cut from their art (a square picture, shown round); null: their platform's again, or none. */
  setIcon(id: string, picture: Blob | null): Promise<void>;
  /** These given to their account's artist, made now if there is none (and filled in from the platform). */
  accept(s: Unclaimed): Promise<string | null>;
  /**
   * Everything that came in from a platform given to who made it (`unclaimed`): to the artist linked to
   * that account, else to one made now, who are then asked about (`askAbout`). By itself, when what is
   * in the library changes.
   */
  adopt(): void;
  /**
   * Artists not asked about yet, asked about on their platforms: filled in, and whether they are
   * followed there. In Activity, paced; once each while the app runs.
   */
  askAbout(ids: string[]): Promise<void>;
  /** Being asked about now (one round at a time). */
  asking: boolean;
  /** Followed on a platform, or not any more, as it says; `said`: the reader just did it here, so no other of its sites says otherwise. */
  noteFollowed(platform: string, id: string, followed: boolean, said?: boolean): void;
  /** Put in a list by hand (see `listOf`). */
  setList(id: string, list: ArtistList): void;
  /** Pictures moved: their artists go with them. */
  follow(move: Mover): void;
  /** What is known of pictures and albums gone for good: `gone` says, of an item's or album's key, whether it is one. */
  forget(gone: (key: string) => boolean): void;
  /** A look for works running. */
  looking: boolean;
  /**
   * Their works on the platforms they're linked to, looked for in the library by the duplicate
   * check's fingerprints, in Activity, paced (the platform's limits); what is found waits on their
   * page. A work is fetched and fingerprinted once (kept with Find's data): looked again, only new
   * works are fetched, and every one is compared with the library as it is now.
   */
  lookForWorks(ids: string[]): Promise<void>;
  /** Found pictures are theirs, and noted as from that work. */
  acceptFound(found: FoundWork[]): void;
  /** Found pictures aren't theirs: not suggested for them again. */
  rejectFound(found: FoundWork[]): void;
  /**
   * Pictures in the library that look like theirs (by the tag index: how pictures look, what is in
   * them as much as how it is drawn), best first; ones with an artist, and ones said not to be theirs,
   * left out. Each is nearer one of theirs than any of other artists' or those turned down. A string:
   * why there are none.
   */
  likeTheirs(id: string, limit?: number): Promise<StyleLike[] | string>;
  /** Pictures aren't theirs (a guess turned down): never suggested for them again. */
  notTheirs(id: string, keys: string[]): void;
}

/** A picture that looks like an artist's: what would be theirs (an album's page: the album), the picture, how alike (cosine). */
export interface StyleLike {
  key: string;
  item: string;
  score: number;
}

const artistsSave = debounced("artists", 300, async (root) => {
  const { doc, docRoot } = useArtists.getState();
  if (doc && docRoot === root) await api.artistsSave(root, doc);
}, "The artists");
/** Between pages of an artist's works asked of their platform, and between pictures fetched from it (ms). */
export const PACE = { list: 1000, fetch: 200 };
const pace = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The artists asked about while the app runs: one a platform can't tell about isn't asked for over and over. */
const asked = new Set<string>();

export const useArtists = create<ArtistsState>((set, get) => {
  /**
   * An artist filled in from another platform they are linked to: only what they lack (an icon, a
   * description, where they are), and that platform's pages beside theirs; never their name.
   */
  const fillFrom = async (id: string, link: ArtistLink) => {
    const root = useStore.getState().root;
    const a = get().doc?.artists[id];
    const f = Object.values(useFinders.getState().finders).find((x) => x.platform === link.platform);
    if (!root || !a || !f) return;
    busy(id, `Asking ${f.name}…`);
    try {
      const prof = await finder.artist(f.pluginId, { id: link.id });
      let avatar = a.avatar;
      let avatarAt = a.avatarAt;
      if (prof.avatar && !a.avatar && !a.avatarChosen) {
        avatar = `artist-${id}.jpg`;
        if (!mayGoOnline(f.pluginId)) throw new Error(NOT_CONNECTED);
        await api.artistAvatarSave(f.pluginId, root, avatar, prof.avatar, f.imageHeaders);
        avatarAt = Date.now();
      }
      change((d) => {
        const now = d.artists[id];
        if (!now) return d;
        const links = now.links.map((l) => (l.platform === link.platform && l.id === link.id ? { ...l, account: prof.account || l.account, url: prof.url ?? l.url, followed: followedNow(l.platform, l.followed, prof.followed) } : l));
        const pages = [...now.pages, ...prof.links.filter((p) => !now.pages.some((q) => addressKey(q.url) === addressKey(p.url)))];
        return { ...d, artists: { ...d.artists, [id]: { ...now, links, avatar, avatarAt, bio: now.bio || prof.bio, region: now.region || prof.region, pages } } };
      });
    } finally {
      busy(id, null);
    }
  };
  const change = (fn: (d: ArtistsDoc) => ArtistsDoc) => {
    const d = get().doc;
    if (!d || get().docRoot !== useStore.getState().root) return;
    set({ doc: fn(d) });
    artistsSave.schedule(get().docRoot!);
  };
  /** Artists to ask about once those being asked about are done. */
  let waiting: string[] = [];
  const busy = (id: string, what: string | null) => set({ busy: Object.fromEntries([...Object.entries(get().busy).filter(([k]) => k !== id), ...(what ? [[id, what]] : [])]) });

  let toldFor: string | null = null;
  return {
    doc: null,
    docRoot: null,
    open: null,
    busy: {},
    looking: false,
    asking: false,

    async load() {
      const root = useStore.getState().root;
      if (!root) return null;
      if (get().docRoot === root && get().doc) return get().doc;
      let unread: unknown = null;
      const raw = (await Promise.resolve()
        .then(() => api.artistsLoad(root))
        .catch((e) => ((unread = e), null))) as Partial<ArtistsDoc> | null;
      if (useStore.getState().root !== root) return null;
      // A document that could not be read stays unread (an empty one in its place would be saved over
      // it: a newer Quire's, say), and is said once per library, though several screens ask.
      if (unread) {
        if (toldFor !== root) useStore.getState().toast(`Artists couldn't be read: ${String(unread).replace(/^Error: /, "")}`, "error");
        toldFor = root;
        return null;
      }
      // Read meanwhile (another asked at the same time): that one stands.
      if (get().docRoot === root && get().doc) return get().doc;
      const loaded: ArtistsDoc = { ...empty(), ...(raw && typeof raw === "object" ? raw : {}) };
      // One artist a picture: one given more before keeps the first.
      const doc = Object.values(loaded.items).some((ids) => ids.length > 1) ? { ...loaded, items: Object.fromEntries(Object.entries(loaded.items).map(([k, ids]) => [k, ids.slice(0, 1)])) } : loaded;
      set({ doc: joined(doc), docRoot: root, open: get().docRoot === root ? get().open : null });
      return get().doc;
    },

    setOpen(id) {
      set({ open: id });
    },

    create(name, link) {
      const clean = name.trim().slice(0, 120);
      if (!clean) return null;
      const id = newId();
      change((d) => ({ ...d, artists: { ...d.artists, [id]: { id, name: clean, renamed: !link, links: link ? [link] : [], avatar: null, avatarAt: 0, bio: "", region: "", pages: [], fetched: null, added: Date.now() } } }));
      return id;
    },

    rename(id, name) {
      const clean = name.trim().slice(0, 120);
      if (!clean) return;
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], name: clean, renamed: true } } } : d));
    },

    setBanner(id, banner) {
      change((d) => {
        const was = d.artists[id];
        if (!was) return d;
        const { banner: _old, ...rest } = was;
        void _old;
        return { ...d, artists: { ...d.artists, [id]: banner ? { ...rest, banner } : rest } };
      });
    },

    remove(id) {
      const a = get().doc?.artists[id];
      const root = useStore.getState().root;
      // (Unless the one they were joined to took their icon.)
      const others = Object.values(get().doc?.artists ?? {}).filter((x) => x.id !== id);
      if (a?.avatar && root && !others.some((x) => x.avatar === a.avatar)) void api.scrapbookBlobDelete(root, a.avatar).catch(() => {});
      // Their accounts make no artist again, unless they are another's now.
      const accounts = (a?.links ?? []).filter((l) => !others.some((x) => x.links.some((m) => m.platform === l.platform && m.id === l.id))).map((l) => `${l.platform}:${l.id}`);
      tellHome((x) => (x === id ? null : x));
      change((d) => {
        const { [id]: _gone, ...artists } = d.artists;
        void _gone;
        const items = Object.fromEntries(Object.entries(d.items).map(([k, ids]) => [k, ids.filter((x) => x !== id)] as const).filter(([, ids]) => ids.length));
        const pageItems = Object.fromEntries(Object.entries(d.pageItems ?? {}).filter(([, ids]) => !ids.includes(id)));
        const { [id]: _looked, ...looked } = d.looked ?? {};
        void _looked;
        // What was said of them goes too: found ones turned down, and pairs said not to be the same.
        const notTheirs = (d.notTheirs ?? []).filter((n) => !n.startsWith(`${id}|`));
        const notSame = (d.notSame ?? []).filter((n) => !n.split("|").includes(id));
        return { ...d, artists, items, pageItems, auto: d.auto?.filter((k) => items[k]), dismissed: [...new Set([...d.dismissed, ...accounts])], looked, found: (d.found ?? []).filter((f) => f.artist !== id), notTheirs, notSame };
      });
      if (get().open === id) set({ open: null });
      // Their banner's stickers, unless the one they were joined to took it.
      const banner = a?.banner;
      if (banner && !Object.values(get().doc?.artists ?? {}).some((x) => x.banner === banner)) void import("./scrapbook/store").then(({ useScrapbook }) => useScrapbook.getState().dropBanner(banner));
    },

    merge(from, into) {
      const d = get().doc;
      if (!d?.artists[from] || !d.artists[into] || from === into) return;
      const links = [...d.artists[into].links, ...d.artists[from].links.filter((l) => !d.artists[into].links.some((m) => m.platform === l.platform && m.id === l.id))];
      const pages = [...d.artists[into].pages, ...d.artists[from].pages.filter((p) => !d.artists[into].pages.some((q) => addressKey(q.url) === addressKey(p.url)))];
      // Their banner goes with them, unless the one they are has their own.
      const { [from]: gone, [into]: kept } = d.artists;
      const banner = kept.banner ?? gone.banner;
      // What the one they are lacks comes from them: an icon, a description, where they are.
      const icon = !kept.avatar && gone.avatar ? { avatar: gone.avatar, avatarAt: gone.avatarAt, avatarChosen: gone.avatarChosen } : {};
      // One of yours joined to one who only came in is yours, whichever is kept.
      const list = listOf(gone) === "yours" || listOf(kept) === "yours" ? "yours" : kept.list;
      tellHome((x) => (x === from ? into : x));
      change((doc) => ({ ...doc, artists: { ...doc.artists, [into]: { ...doc.artists[into], links, pages, ...icon, bio: kept.bio || gone.bio, fetched: kept.fetched ?? gone.fetched, region: kept.region || gone.region, ...(banner ? { banner } : {}), ...(list ? { list } : {}) } }, items: Object.fromEntries(Object.entries(doc.items).map(([k, ids]) => [k, [...new Set(ids.map((x) => (x === from ? into : x)))]])), pageItems: Object.fromEntries(Object.entries(doc.pageItems ?? {}).map(([k, ids]) => [k, ids.map((x) => (x === from ? into : x))])), found: (doc.found ?? []).map((f) => (f.artist === from ? { ...f, artist: into } : f)), ...moveSaid(doc, from, into) }));
      get().remove(from);
      if (get().open === from) set({ open: into });
    },

    notSame(a, b) {
      change((d) => ({ ...d, notSame: [...new Set([...(d.notSame ?? []), pairKey(a, b)])] }));
    },

    assign(keys, id) {
      change((d) => {
        if (!d.artists[id]) return d;
        // One artist a picture: this one in place of any other.
        const items = { ...d.items };
        const theirs = new Set(keys.map(keptKey));
        for (const k of theirs) items[k] = [id];
        // Said to be theirs: no longer said not to be.
        const notTheirs = d.notTheirs?.filter((n) => !(n.startsWith(`${id}|`) && theirs.has(n.slice(id.length + 1))));
        return { ...d, items, ...saidByHand(d, theirs), ...(notTheirs ? { notTheirs } : {}) };
      });
    },

    unassign(keys, id) {
      change((d) => {
        const items = { ...d.items };
        for (const k of keys.map(keptKey)) {
          const left = (items[k] ?? []).filter((x) => x !== id);
          if (left.length) items[k] = left;
          else delete items[k];
        }
        // Remembered, so what came in from their account isn't given them again.
        return { ...d, items, ...saidByHand(d, new Set(keys.map(keptKey))), notTheirs: [...new Set([...(d.notTheirs ?? []), ...keys.map((k) => `${id}|${keptKey(k)}`)])] };
      });
    },

    joinVersions() {
      const d = get().doc;
      if (d && joined(d) !== d) change(joined);
    },

    async splitVersion(original, translation) {
      const d = await get().load();
      const had = d?.items[`album:${original}`];
      if (had && !d.items[`album:${translation}`]) change((doc) => ({ ...doc, items: { ...doc.items, [`album:${translation}`]: [...had] } }));
    },

    async linkByAddress(id, url) {
      const finders = Object.values(useFinders.getState().finders);
      if (!finders.length) throw new Error("Linking needs the platform's plugin (Settings → Plugins).");
      let lastError: unknown = null;
      for (const f of finders) {
        try {
          const prof = await finder.artist(f.pluginId, { url: url.trim() });
          const link: ArtistLink = { platform: f.platform, id: prof.id, account: prof.account, url: prof.url };
          await get().linkTo(id, link);
          return;
        } catch (e) {
          lastError = e;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    },

    async linkTo(id, link) {
      const other = linkedArtist(get().doc, link.platform, link.id);
      if (other && other.id !== id) throw new Error(`That account is ${other.name}'s already.`);
      const first = !get().doc?.artists[id]?.links.length;
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], links: [...d.artists[id].links.filter((l) => !(l.platform === link.platform && l.id === link.id)), link] } } } : d));
      // What came in from there is theirs now.
      get().adopt();
      // Their only platform: filled in from it in full; another one: only with what they lack.
      if (first) await get().refresh(id);
      else await fillFrom(id, link);
    },

    unlink(id, link) {
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], links: d.artists[id].links.filter((l) => !(l.platform === link.platform && l.id === link.id)) } } } : d));
    },

    async refresh(id) {
      const root = useStore.getState().root;
      const a = get().doc?.artists[id];
      const link = a?.links[0];
      if (!root || !a || !link) return;
      const f = Object.values(useFinders.getState().finders).find((x) => x.platform === link.platform);
      if (!f) throw new Error(`Turn on the ${link.platform} plugin to fill in ${a.name} from there.`);
      busy(id, `Asking ${f.name}…`);
      try {
        const prof = await finder.artist(f.pluginId, { id: link.id });
        let avatar = a.avatar;
        let avatarAt = a.avatarAt;
        if (prof.avatar && !a.avatarChosen) {
          avatar = `artist-${id}.jpg`;
          if (!mayGoOnline(f.pluginId)) throw new Error(NOT_CONNECTED);
          await api.artistAvatarSave(f.pluginId, root, avatar, prof.avatar, f.imageHeaders);
          avatarAt = Date.now();
        }
        change((d) => {
          const now = d.artists[id];
          if (!now) return d;
          const links = now.links.map((l) => (l.platform === link.platform && l.id === link.id ? { ...l, account: prof.account || l.account, url: prof.url ?? l.url, followed: followedNow(l.platform, l.followed, prof.followed) } : l));
          return { ...d, artists: { ...d.artists, [id]: { ...now, name: now.renamed || !prof.name ? now.name : prof.name, links, avatar, avatarAt, bio: prof.bio, region: prof.region, pages: prof.links, fetched: Date.now() } } };
        });
      } finally {
        busy(id, null);
      }
    },

    async setIcon(id, picture) {
      const root = useStore.getState().root;
      const a = get().doc?.artists[id];
      if (!root || !a) return;
      const avatar = `artist-${id}.jpg`;
      if (picture) {
        await api.scrapbookBlobPut(root, avatar, await base64(picture));
        change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], avatar, avatarAt: Date.now(), avatarChosen: true } } } : d));
        return;
      }
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], avatarChosen: false } } } : d));
      if (a.links.length) return get().refresh(id);
      if (a.avatar) await api.scrapbookBlobDelete(root, a.avatar).catch(() => {});
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], avatar: null, avatarAt: Date.now() } } } : d));
    },

    async accept(s) {
      await get().load();
      const id = s.artist?.id ?? get().create(s.name || s.account || s.authorId, { platform: s.platform, id: s.authorId, account: s.account, url: s.url });
      if (!id) return null;
      get().assign(s.items, id);
      // A new artist is filled in from the platform, when a plugin offers it: their icon, description
      // and pages; a page in common with an artist from another platform says they may be one.
      if (!s.artist && Object.values(useFinders.getState().finders).some((f) => f.platform === s.platform))
        void get()
          .refresh(id)
          .then(() => {
            const same = sameArtists(get().doc, id)[0];
            if (same) useStore.getState().toast(`${get().doc?.artists[id]?.name} may be ${same.artist.name} too (a page in common): open them in Artists to join them`, "ok");
          })
          .catch((e) => useStore.getState().toast(String(e).replace(/^Error: /, ""), "warn"));
      return id;
    },

    adopt() {
      const { root, allItems, allLoaded, library } = useStore.getState();
      const doc = get().doc;
      if (!doc || !root || get().docRoot !== root || !allLoaded || !library) return;
      const tidy = mixedLetGo(pagesAsAlbums(doc, allItems), library.sources ?? {}, allItems);
      const found = unclaimed(tidy, library.sources ?? {}, allItems);
      if (tidy === doc && !found.length) return;
      if (tidy !== doc) change(() => tidy);
      const made: string[] = [];
      for (const s of found) {
        const id = s.artist?.id ?? get().create(s.name || s.account || s.authorId, { platform: s.platform, id: s.authorId, account: s.account, url: s.url });
        if (!id) continue;
        get().assign(s.items, id);
        if (!s.artist) made.push(id);
      }
      const albums = found.flatMap((s) => s.items).filter(isAlbumArtistKey);
      if (albums.length) change((d) => ({ ...d, auto: [...new Set([...(d.auto ?? []), ...albums])] }));
      if (made.length) void get().askAbout(made);
    },

    async askAbout(ids) {
      const { root } = useStore.getState();
      const finders = Object.values(useFinders.getState().finders);
      /** Their platforms still to be asked: those whose plugin is on and that may be gone online to. */
      const open = (a: LocalArtist) =>
        a.links.flatMap((l, i) => {
          const fill = i === 0 && !a.fetched;
          const f = fill || l.followed === undefined ? finders.find((x) => x.platform === l.platform) : undefined;
          return f && mayGoOnline(f.pluginId) ? [{ l, f, fill }] : [];
        });
      const list = ids.filter((id) => !asked.has(id) && get().doc?.artists[id] && open(get().doc!.artists[id]).length);
      if (!root || !list.length) return;
      if (get().asking) return void waiting.push(...list);
      set({ asking: true });
      const { job, gate } = steppedJob({ title: `Asking about ${list.length === 1 ? get().doc!.artists[list[0]].name : `${list.length} artists`} on their platforms`, source: "Artists", total: list.length });
      let failed = 0;
      try {
        for (const [i, id] of list.entries()) {
          if (!(await gate.pass()) || useStore.getState().root !== root) break;
          const a = get().doc?.artists[id];
          if (!a) continue;
          job.update({ done: i, detail: a.name });
          asked.add(id);
          try {
            for (const { l, f, fill } of open(a)) {
              if (fill) await get().refresh(id);
              else get().noteFollowed(l.platform, l.id, (await finder.artist(f.pluginId, { id: l.id })).followed);
              await pace(PACE.list);
            }
            failed = 0;
          } catch (e) {
            // One gone from their platform is passed over; several in a row is the platform not answering.
            if (++failed < 3) continue;
            useStore.getState().toast(`Asking about artists stopped: ${String(e).replace(/^Error: /, "")}`, "warn");
            break;
          }
        }
      } finally {
        job.finish();
        set({ asking: false });
        const next = waiting;
        waiting = [];
        if (next.length && !gate.stopped) void get().askAbout(next);
      }
    },

    noteFollowed(platform, id, followed, said = false) {
      const a = linkedArtist(get().doc, platform, id);
      const is = (l: ArtistLink) => l.platform === platform && l.id === id;
      const now = said ? followed : followedNow(platform, a?.links.find(is)?.followed, followed);
      if (!a || a.links.find(is)?.followed === now) return;
      change((d) => ({ ...d, artists: { ...d.artists, [a.id]: { ...d.artists[a.id], links: d.artists[a.id].links.map((l) => (is(l) ? { ...l, followed: now } : l)) } } }));
    },

    setList(id, list) {
      change((d) => (d.artists[id] ? { ...d, artists: { ...d.artists, [id]: { ...d.artists[id], list } } } : d));
    },

    follow(move) {
      const d = get().doc;
      if (!d) return;
      // An album's entry moves with its folder.
      const moveKey: Mover = Object.assign(
        (k: string) => {
          if (!isAlbumArtistKey(k)) return move(k);
          const to = move(k.slice("album:".length));
          return to == null ? null : `album:${to}`;
        },
        { made: move.made },
      );
      const items = rekeyRecord(d.items, moveKey, (here, moved) => (moved.length ? moved : here));
      const pageItems = d.pageItems && rekeyRecord(d.pageItems, moveKey);
      const auto = d.auto?.some((k) => moveKey(k) != null) ? d.auto.map((k) => moveKey(k) ?? k) : null;
      const foundMoved = (d.found ?? []).some((f) => moveKey(f.key) != null || move(f.item) != null);
      // "Not theirs" ("<artist>|<picture>") goes with the picture, so a match turned down isn't offered again.
      const noMoved = (d.notTheirs ?? []).some((n) => moveKey(n.slice(n.indexOf("|") + 1)) != null);
      if (items || pageItems || auto || foundMoved || noMoved)
        change((doc) => ({
          ...doc,
          items: items ?? doc.items,
          ...(pageItems ? { pageItems } : {}),
          ...(auto ? { auto } : {}),
          found: (doc.found ?? []).map((f) => ({ ...f, key: moveKey(f.key) ?? f.key, item: move(f.item) ?? f.item })),
          ...(noMoved ? { notTheirs: (doc.notTheirs ?? []).map((n) => { const at = n.indexOf("|"); const to = moveKey(n.slice(at + 1)); return to == null ? n : `${n.slice(0, at)}|${to}`; }) } : {}),
        }));
    },

    forget(gone) {
      const d = get().doc;
      const key = (k: string) => (isAlbumArtistKey(k) ? k.slice("album:".length) : k);
      const noGone = (n: string) => gone(key(n.slice(n.indexOf("|") + 1)));
      if (!d || (![...Object.keys(d.items), ...Object.keys(d.pageItems ?? {})].some((k) => gone(key(k))) && !(d.found ?? []).some((f) => gone(f.item)) && !(d.notTheirs ?? []).some(noGone))) return;
      change((doc) => ({ ...doc, items: Object.fromEntries(Object.entries(doc.items).filter(([k]) => !gone(key(k)))), ...(doc.pageItems ? { pageItems: Object.fromEntries(Object.entries(doc.pageItems).filter(([k]) => !gone(k))) } : {}), ...(doc.auto ? { auto: doc.auto.filter((k) => !gone(key(k))) } : {}), found: (doc.found ?? []).filter((f) => !gone(f.item)), notTheirs: (doc.notTheirs ?? []).filter((n) => !noGone(n)) }));
    },

    async lookForWorks(ids) {
      const d = await get().load();
      if (!d || get().looking) return;
      const finders = Object.values(useFinders.getState().finders);
      const linked = ids
        .map((id) => d.artists[id])
        .filter(Boolean)
        .flatMap((a) => a.links.flatMap((l) => finders.filter((f) => f.platform === l.platform).map((f) => ({ a, l, f }))));
      const toast = useStore.getState().toast;
      if (!linked.length) return toast("No artist here is linked to a platform Find has (each comes with its plugin)", "warn");
      // Asked once, not per artist: a platform not connected (Going online) is left out, and said so.
      const targets = linked.filter((t) => mayGoOnline(t.f.pluginId));
      const left = [...new Set(linked.filter((t) => !targets.includes(t)).map((t) => t.f.name))];
      if (!targets.length) return toast(`${left.join(" and ")} ${left.length === 1 ? "isn't" : "aren't"} connected: connect first (Going online), then look again`, "warn");
      if (left.length) toast(`Not looking on ${left.join(" and ")}: not connected`, "warn");
      set({ looking: true });
      const root = useStore.getState().root;
      const one = new Set(targets.map((t) => t.a.id)).size === 1;
      const { job, gate } = steppedJob({ title: one ? `Looking for ${targets[0].a.name}'s works in your library` : `Looking for ${new Set(targets.map((t) => t.a.id)).size} artists' works in your library`, source: "Artists", total: targets.length });
      let found = 0;
      let theirs = 0;
      let looked = 0;
      let failed = 0;
      try {
        // The library's fingerprinted pictures (the duplicate check's), by shape: a work is only
        // compared with pictures of about its shape.
        await useStore.getState().loadAll();
        const { useDupes } = await import("./dupesStore");
        await useDupes.getState().loadCache();
        const cache = useDupes.getState().cache;
        const shapeOf = (s: { width: number; height: number }) => Math.round(Math.log(s.width / Math.max(1, s.height)) * 50);
        const byShape = new Map<number, { item: MediaItem; sig: ImageSig }[]>();
        let pictures = 0;
        for (const it of useStore.getState().allItems) {
          if (it.kind === "video") continue;
          pictures++;
          const c = cache[it.key];
          if (!cacheValid(c, it) || !c.image) continue;
          const sig = sigOf(c.image);
          const b = shapeOf(sig);
          byShape.set(b, [...(byShape.get(b) ?? []), { item: it, sig }]);
        }
        const fingerprinted = [...byShape.values()].reduce((n, l) => n + l.length, 0);
        if (!fingerprinted) {
          toast(`None of your ${pictures.toLocaleString("en-GB")} pictures is fingerprinted yet: run the duplicate check (Duplicates) first, then look again`, "warn");
          return;
        }
        // Their works: every page of each kind (drawings, comics…), a second apart (the platform's limits).
        const { useFind } = await import("./findStore");
        await useFind.getState().loadBaskets();
        const seenWorks = new Set<string>();
        const works: { a: LocalArtist; l: ArtistLink; f: (typeof targets)[number]["f"]; item: Awaited<ReturnType<typeof finder.list>>["items"][number] }[] = [];
        for (const [i, t] of targets.entries()) {
          if (!(await gate.pass())) return;
          job.update({ done: i, detail: `Listing ${t.a.name}'s works on ${t.f.name}` });
          for (const option of t.f.artistOptions.length ? t.f.artistOptions.map((o) => o.value) : [undefined]) {
            let cursor: string | undefined;
            for (let n = 0; n < 100; n++) {
              const page = await finder.list(t.f.pluginId, { section: "artist", author: t.l.id, option, cursor }).catch((e) => (toast(`${t.a.name} on ${t.f.name}: ${String(e).replace(/^Error: /, "")}`, "warn"), null));
              if (!page) break;
              for (const item of page.items) {
                if (seenWorks.has(`${t.a.id}|${item.id}`)) continue;
                seenWorks.add(`${t.a.id}|${item.id}`);
                works.push({ ...t, item });
              }
              if (!page.next) break;
              cursor = page.next;
              await pace(PACE.list);
              if (!(await gate.pass())) return;
            }
          }
        }
        job.update({ done: 0, total: works.length, detail: `Comparing with ${fingerprinted.toLocaleString("en-GB")} of your ${pictures.toLocaleString("en-GB")} pictures` });
        const pending: FoundWork[] = [];
        const done: Record<string, string[]> = {};
        const keep = () => {
          if (!pending.length && !Object.keys(done).length) return;
          const add = pending.splice(0);
          const marks = Object.entries(done);
          for (const k of Object.keys(done)) delete done[k];
          change((doc) => {
            const no = new Set(doc.notTheirs ?? []);
            const was = doc.found ?? [];
            const open = add.filter((f) => !no.has(`${f.artist}|${f.key}`));
            const already = open.filter((f) => doc.items[f.key]?.includes(f.artist));
            // One suggestion a picture (or album), however many of their works look like it.
            const all = foundOnce([...was, ...open.filter((f) => !already.includes(f))]);
            found += all.length - foundOnce(was).length;
            theirs += foundOnce(already).length;
            const lookedNow = { ...(doc.looked ?? {}) };
            for (const [id, list] of marks) lookedNow[id] = { at: Date.now(), works: [...new Set([...(lookedNow[id]?.works ?? []), ...list])] };
            return { ...doc, found: all, looked: lookedNow };
          });
        };
        for (const [i, w] of works.entries()) {
          if (!(await gate.pass()) || useStore.getState().root !== root) break;
          job.update({ done: i, items: [{ key: `find:${w.item.id}`, name: w.item.title || w.item.id }] });
          // Its fingerprint as kept, else fetched (a fifth of a second apart) and kept.
          const fetch = !useFind.getState().sigs[`${w.l.platform}:${w.item.id}`];
          const h = await useFind.getState().workSig(w.f.pluginId, w.l.platform, w.item.id, w.item.thumb, w.f.imageHeaders);
          if (fetch) await pace(PACE.fetch);
          looked++;
          if (!h) {
            failed++;
            continue;
          }
          const sig = sigOf(h);
          const b = shapeOf(sig);
          // The best of the library's pictures for it; an album's pages count as their album.
          const best = new Map<string, FoundWork>();
          for (const c of [...(byShape.get(b - 1) ?? []), ...(byShape.get(b) ?? []), ...(byShape.get(b + 1) ?? [])]) {
            const score = likeness(sig, c.sig);
            if (score < LIKE_MATCH) continue;
            const key = artistKeyOf(c.item);
            if ((best.get(key)?.score ?? 0) >= score) continue;
            best.set(key, { artist: w.a.id, key, item: c.item.key, platform: w.l.platform, work: w.item.id, title: w.item.title, url: w.item.url, score: Math.round(score * 1000) / 1000, at: Date.now() });
          }
          pending.push(...best.values());
          (done[w.a.id] ??= []).push(w.item.id);
          if (i % 20 === 19) keep();
        }
        keep();
      } finally {
        job.finish();
        set({ looking: false });
      }
      const already = theirs ? `${found ? "; " : ""}${theirs} already theirs` : "";
      toast(`${looked.toLocaleString("en-GB")} of their works looked for: ${found ? `${found} picture${found === 1 ? "" : "s"} or album${found === 1 ? "" : "s"} of yours to check on their page${found === 1 ? "" : "s"}` : theirs ? "" : "none in your library"}${already}${failed ? `; ${failed} couldn't be fetched` : ""}`, found ? "ok" : "info");
    },

    acceptFound(found) {
      if (!found.length) return;
      for (const artist of new Set(found.map((f) => f.artist))) get().assign([...new Set(found.filter((f) => f.artist === artist).map((f) => f.key))], artist);
      const lib = useStore.getState().library;
      const name = (id: string) => get().doc?.artists[id];
      // Noted as from that work (as an import notes it), where it isn't yet: beside the work one came in as.
      useStore.getState().addSources(found.filter((f) => !hasWork(lib?.sources?.[f.item], { platform: f.platform, id: f.work })).map((f) => [f.item, { platform: f.platform, id: f.work, url: f.url ?? "", title: f.title, author: { id: name(f.artist)?.links.find((l) => l.platform === f.platform)?.id ?? "", name: name(f.artist)?.name ?? "" }, tags: [], date: null, adult: false, added: Date.now() }]));
      const done = new Set(found.map((f) => `${f.artist}|${f.key}`));
      change((d) => ({ ...d, found: (d.found ?? []).filter((f) => !done.has(`${f.artist}|${f.key}`)) }));
    },

    async likeTheirs(id, limit = 120) {
      const d = await get().load();
      const root = useStore.getState().root;
      if (!d?.artists[id] || !root) return "No such artist.";
      await useStore.getState().loadAll();
      const all = useStore.getState().allItems.filter((i) => i.kind !== "video");
      // Pictures as the tag index has them: an album by some of its pages.
      const pagesOf = new Map<string, string[]>();
      for (const it of all) if (it.albumKey) pagesOf.set(it.albumKey, [...(pagesOf.get(it.albumKey) ?? []), it.key]);
      const picturesOf = (keys: string[]) => keys.flatMap((k) => (isAlbumArtistKey(k) ? (pagesOf.get(k.slice("album:".length)) ?? []).slice(0, 6) : [k]));
      const theirs = Object.entries(d.items).filter(([, ids]) => ids.includes(id)).map(([k]) => k);
      const yes = picturesOf(theirs);
      if (yes.length < 2) return "Give them a few pictures first (two at least): what looks like those is suggested.";
      const no = new Set((d.notTheirs ?? []).filter((n) => n.startsWith(`${id}|`)).map((n) => n.slice(id.length + 1)));
      // Others' pictures, and the ones turned down: what is nearer one of those isn't theirs.
      const others = picturesOf(Object.entries(d.items).filter(([, ids]) => ids.length && !ids.includes(id)).map(([k]) => k));
      const against = [...picturesOf([...no]), ...others.filter((_, i) => i % Math.max(1, Math.ceil(others.length / 200)) === 0)].slice(0, 260);
      const byKey = new Map(all.map((i) => [i.key, i]));
      const sample = (keys: string[], n: number) => keys.filter((_, i) => i % Math.max(1, Math.ceil(keys.length / n)) === 0);
      const assigned = new Set(Object.entries(d.items).filter(([, ids]) => ids.length).map(([k]) => k));
      const near = await api.tagsRank(root, { queries: sample(yes, 64).map((k) => ({ keys: [k] })), candidates: null, groups: {}, skip: yes, min: 0, limit: limit * 4 }).catch((e) => String(e));
      if (typeof near === "string") return `The tag index couldn't be asked: ${near}`;
      if (!near.length) return "Nothing indexed looks like theirs: is the tag index made (Tags)?";
      const far = against.length ? await api.tagsRank(root, { queries: against.map((k) => ({ keys: [k] })), candidates: near.map(([k]) => k), groups: {}, skip: [], min: -1, limit: near.length }).catch(() => []) : [];
      const otherScore = new Map(far);
      const out = new Map<string, StyleLike>();
      for (const [item, score] of near) {
        const it = byKey.get(item);
        if (!it) continue;
        const key = artistKeyOf(it);
        if (assigned.has(key) || no.has(key) || out.has(key) || (otherScore.get(item) ?? -1) >= score) continue;
        out.set(key, { key, item, score: Math.round(score * 1000) / 1000 });
        if (out.size >= limit) break;
      }
      return out.size ? [...out.values()] : "Nothing looks more like theirs than like other artists' pictures.";
    },

    notTheirs(id, keys) {
      change((d) => ({ ...d, notTheirs: [...new Set([...(d.notTheirs ?? []), ...keys.map((k) => `${id}|${k}`)])], found: (d.found ?? []).filter((f) => !(f.artist === id && keys.includes(f.key))) }));
    },

    rejectFound(found) {
      const no = new Set(found.map((f) => `${f.artist}|${f.key}`));
      change((d) => ({ ...d, notTheirs: [...new Set([...(d.notTheirs ?? []), ...no])], found: (d.found ?? []).filter((f) => !no.has(`${f.artist}|${f.key}`)) }));
    },
  };
});

// Albums linked as translations (the library read, or a link made): their artists join.
useStore.subscribe((st, prev) => {
  // Another library (or none): nothing of the last one's artists shows here (screens that only read
  // them too); this one's are read.
  if (st.root !== prev.root) {
    useArtists.setState({ doc: null, docRoot: null, open: null });
    if (st.root) void useArtists.getState().load();
    return;
  }
  if (st.library?.albumTranslations !== prev.library?.albumTranslations) useArtists.getState().joinVersions();
  if (st.allItems !== prev.allItems || st.library?.sources !== prev.library?.sources) adoptSoon();
});
useArtists.subscribe((st, prev) => {
  if (st.docRoot !== prev.docRoot) adoptSoon();
});

/** What came in is given to its makers a moment after the library's list or its sources change, once for many changes. */
let adopting: ReturnType<typeof setTimeout> | null = null;
function adoptSoon() {
  if (adopting) clearTimeout(adopting);
  adopting = setTimeout(() => ((adopting = null), useArtists.getState().adopt()), 300);
}

// A picture's artists go with it, and let go of it when it is gone for good.
onLibrary({
  name: "Artists",
  async moved({ move, here }) {
    await useArtists.getState().load();
    if (here()) useArtists.getState().follow(move);
  },
  async forgotten({ gone, here, unlinked }) {
    // After an album translation whose original went is unlinked: its artist stays on the translation.
    await unlinked;
    await useArtists.getState().load();
    if (here()) useArtists.getState().forget(gone);
  },
});

/* ---------- icons: kept with the library, shown from memory ---------- */

const icons = new Map<string, Promise<string>>();

/** An artist's icon as an object URL, or null while it loads (or when they have none). */
export function useArtistIcon(a: LocalArtist | null | undefined): string | null {
  const root = useStore((s) => s.root);
  const key = a?.avatar && root ? `${root}|${a.avatar}|${a.avatarAt}` : null;
  const [src, setSrc] = useState<{ key: string | null; url: string | null }>({ key: null, url: null });
  useEffect(() => {
    if (!key || !root || !a?.avatar) return;
    let p = icons.get(key);
    if (!p) {
      p = api.scrapbookBlob(root, a.avatar).then((buf) => URL.createObjectURL(new Blob([buf], { type: "image/jpeg" })));
      p.catch(() => icons.delete(key));
      icons.set(key, p);
    }
    let live = true;
    p.then(
      (url) => live && setSrc({ key, url }),
      () => live && setSrc({ key, url: null }),
    );
    return () => {
      live = false;
    };
  }, [key, root, a?.avatar]);
  return src.key === key ? src.url : null;
}

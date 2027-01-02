import { create } from "zustand";
import { debounced } from "../lib/pending";
import { api, canThumb, mediaUrl, thumbUrl } from "../lib/api";
import { base64 } from "../lib/base64";
import { onLibrary } from "../lib/libraryEvents";
import { useStore, type Screen } from "../store";
import { useTags } from "../tagsStore";
import { usePeople } from "../peopleStore";
import { useArtists } from "../artistsStore";
import { AssetCache, drawPage, fontsReady } from "./render";
import { BOARD_MAX, DEFAULT_BACKGROUND, EMPTY_LIBRARY, PIN_BOARD, blobsOf, blobsOfBanner, migrated, newId, pageOf, type Banner, type BannerSticker, type CustomSticker, type Layer, type ScrapDoc, type ScrapLibrary, type StickerSource, type Target } from "./model";
import { steppedJob } from "../lib/jobs";
import { goneKey } from "../home/board";
import type { MediaItem } from "../lib/types";

/**
 * Scrapbook's data and its editor. The scrapbooks (each cover's layout) and the custom stickers are
 * one file kept with the library; their pictures are files of their own beside it (encrypted in a
 * vault). Which cover an album or a tag has is kept with the album (the library) or the tag (the
 * tags), so it follows them when they move or are renamed; which banner a person or an artist has,
 * with them.
 */

/** Whose banner: a person's (or a character's) or an artist's. */
export type BannerTarget = { kind: "person" | "artist"; id: string };

interface Editing {
  target: Target;
  doc: ScrapDoc;
  /** What is selected: the one its settings show for (the last picked), and all of them when several are (`many`). */
  selected: string | null;
  many: string[];
  /** The text or note being typed into on the page. */
  typing: string | null;
  past: ScrapDoc[];
  future: ScrapDoc[];
  /** Changes of the same kind in a row (dragging, typing) undo as one. */
  mergeKey: string | null;
  saving: boolean;
  /** Pictures saved while editing: gone again if the editing is cancelled. */
  added: string[];
  /** The pictures it had when opened: once closed, those it no longer has go (a board keeps itself as it goes). */
  had: string[];
}

interface ScrapState {
  lib: ScrapLibrary | null;
  editing: Editing | null;
  /** The screen to go back to. */
  back: Screen;

  load(): Promise<ScrapLibrary>;
  /** A picture of the scrapbooks, saved from bytes (a cut sticker, a photo, a rendered cover). */
  putBlob(name: string, blob: Blob): Promise<void>;

  open(target: Target): Promise<void>;
  change(fn: (doc: ScrapDoc) => ScrapDoc, mergeKey?: string): void;
  /** One thing selected (none: the page); with `add`, taken into the selection or out of it. */
  select(id: string | null, add?: boolean): void;
  selectMany(ids: string[]): void;
  /** Typing into a text or a note on the page (null: done). */
  type(id: string | null): void;
  undo(): void;
  redo(): void;
  /** Renders the cover, saves it and its layout, and gives it to the album or tag. */
  done(): Promise<boolean>;
  cancel(): void;
  removeCover(target: Target): Promise<void>;
  addSticker(s: CustomSticker): void;
  removeSticker(id: string): void;
  /** The sticker shelf as given (their sources moved, say). */
  setStickers(stickers: CustomSticker[]): void;
  /**
   * A sticker fine-tuned again: the shelf takes it, and every cover with it on (the one being made
   * too) takes its new picture; the covers are drawn again.
   */
  replaceSticker(next: CustomSticker): Promise<void>;
  /** The sticker studio, open: for one picture (from Browse or the viewer), a cover's pictures, or one sticker to fine-tune again. */
  studio: { item?: MediaItem; target?: Target; sticker?: CustomSticker } | null;
  openStudio(opts: { item?: MediaItem; target?: Target; sticker?: CustomSticker }): Promise<void>;
  closeStudio(): void;
  /** Stickers put on the page being edited, about the middle and a little askew. */
  place(stickers: CustomSticker[]): void;
  /** A person's or an artist's banner with these stickers on (none: it goes). */
  saveBanner(target: BannerTarget, stickers: BannerSticker[]): void;
  /** A banner whose artist is gone. */
  dropBanner(id: string): Promise<void>;
  /** A new board, named and sized, open to edit. */
  newBoard(name: string, size: { w: number; h: number }): Promise<void>;
  renameBoard(id: string, name: string): void;
  removeBoard(id: string): Promise<void>;
  /** Pictures moved (`move` gives where a key went, else null): stickers' sources and the pictures boards point at follow. */
  follow(move: (key: string) => string | null): void;
  /**
   * Pictures gone for good: a board's layer pointing at one goes (a copy of it on the board stays,
   * as its own picture), and a cut-out no longer names it as where it was cut from.
   */
  forget(gone: (key: string) => boolean): void;
}

let loadedFor: string | null = null;
/** The library whose scrapbooks could not be read was already said so. */
let toldFor: string | null = null;
const urls = new Map<string, string>();

/** The object URLs let go: the pictures were another library's. */
function dropUrls() {
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
}

/** Object URLs of the scrapbooks' pictures, read once. */
export async function blobUrl(name: string): Promise<string> {
  const had = urls.get(name);
  if (had) return had;
  const root = useStore.getState().root;
  if (!root) throw new Error("no folder is open");
  const bytes = await api.scrapbookBlob(root, name);
  const url = URL.createObjectURL(new Blob([bytes], { type: name.endsWith(".png") ? "image/png" : "image/jpeg" }));
  urls.set(name, url);
  return url;
}

/** A picture's URL if it has been read already (to show it at once, with no empty frame first). */
export const knownUrl = (name: string): string | null => urls.get(name) ?? null;

/** A library picture a board points at, by its key: its backend copy at a board's size, or none once it is gone. */
async function itemUrl(key: string): Promise<string | null> {
  const s = useStore.getState();
  const it = s.allItems.find((i) => i.key === key);
  // In the trash it is not shown (it comes back when it is restored).
  const trash = s.library?.trashDir.replace(/\/+$/, "");
  if (!it || !s.root || (trash && (key === trash || key.startsWith(`${trash}/`)))) return null;
  return canThumb(it) ? thumbUrl(s.root, it, 1600) : mediaUrl(it);
}

/** A library picture's height over its width (its small copy, loaded to see). */
export async function pictureAspect(it: MediaItem): Promise<number> {
  const url = await itemUrl(it.key);
  if (!url) throw new Error("it isn't in the library any more");
  const img = new Image();
  img.src = url;
  await img.decode();
  return img.naturalHeight / Math.max(1, img.naturalWidth);
}

/** The pictures the editor and the cards draw, shared. */
export const assets = new AssetCache(blobUrl, itemUrl);

/** A picture's bytes as base64, for the backend. */
/** A cover drawn at its full size times `scale`, once its fonts and pictures are in. */
async function renderCover(doc: ScrapDoc, scale = 1): Promise<HTMLCanvasElement> {
  const { w, h } = pageOf(doc);
  await Promise.all([fontsReady(doc), assets.ready(doc)]);
  const canvas = document.createElement("canvas");
  canvas.width = w * scale;
  canvas.height = h * scale;
  drawPage(canvas.getContext("2d")!, doc, canvas.width, canvas.height, assets);
  return canvas;
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not render the cover"))), type, quality));

/** A cover as it looks, saved as a picture where the user picks (PNG or JPEG), at twice its size so it stays sharp (a large board at what a picture can be). */
export async function exportCover(doc: ScrapDoc, target: Target): Promise<void> {
  try {
    const { w, h } = pageOf(doc);
    const canvas = await renderCover(doc, Math.min(2, BOARD_MAX / Math.max(w, h)));
    const [png, jpeg] = await Promise.all([encode(canvas, "image/png").then(base64), encode(canvas, "image/jpeg", 0.92).then(base64)]);
    const name = `${target.name.replace(/[/\\:]/g, "-")}${target.kind === "board" ? "" : target.kind === "album" ? " cover" : " banner"}.png`;
    const path = await api.scrapbookExport(name, png, jpeg);
    if (path) useStore.getState().toast(`Saved ${path.split("/").pop()}`, "ok");
  } catch (err) {
    useStore.getState().toast(`Could not export the cover: ${String(err)}`, "error");
  }
}

const scrapSave = debounced("scrapbook", 300, async (root) => {
  // The scrapbooks of the library they were loaded for: never written into one opened since.
  const lib = useScrapbook.getState().lib;
  if (lib && loadedFor === root) await api.scrapbookSave(root, lib);
}, "The scrapbooks");
function persist() {
  if (loadedFor) scrapSave.schedule(loadedFor);
}

// A sticker remembers the picture it was cut from, and a board the library's pictures it points at:
// they follow them, and a board lets go of pictures gone for good.
onLibrary({
  name: "The scrapbook",
  async moved({ move, here }) {
    await useScrapbook.getState().load();
    if (here()) useScrapbook.getState().follow(move);
  },
  // Read first, as for a move: else what is gone stays on boards not read yet.
  async forgotten({ gone, here }) {
    await useScrapbook.getState().load();
    if (here()) useScrapbook.getState().forget(gone);
  },
});

// Another library: its own scrapbooks, read when asked for.
useStore.subscribe((s, prev) => {
  if (s.root !== prev.root && loadedFor !== s.root) {
    scrapSave.cancel();
    loadedFor = null;
    toldFor = null;
    dropUrls();
    assets.clear();
    useScrapbook.setState({ lib: null });
  }
  // What was open of the last one's pictures closes with it.
  if (s.root !== prev.root) useScrapbook.setState({ editing: null, studio: null });
  // A picture of the library edited, or listed only now: drawn as it is now.
  else if (s.allItems !== prev.allItems) assets.refreshItems();
});

/**
 * A board being made keeps itself as it goes (no Done needed): its layout into the scrapbooks soon
 * after each change, written with them, and to a window showing it at once. Its card's picture is
 * drawn again when it is closed.
 */
const boardKeep = debounced("board", 400, async (root) => {
  const st = useScrapbook.getState();
  const e = st.editing;
  const lib = st.lib;
  if (!e || e.doc.kind !== "board" || !lib || loadedFor !== root) return;
  const doc: ScrapDoc = { ...e.doc, rendered: lib.books[e.doc.id]?.rendered, updated: Date.now() };
  const next = { ...lib, books: { ...lib.books, [doc.id]: doc } };
  useScrapbook.setState({ lib: next });
  scrapSave.schedule(root);
  await scrapSave.flush();
  void import("@tauri-apps/api/event").then(({ emit }) => emit("board-saved", doc)).catch(() => {});
}, "The board");
function keepBoard(doc: ScrapDoc) {
  if (doc.kind === "board" && loadedFor) boardKeep.schedule(loadedFor);
}

/** A sticker's files: its picture, and what it was cut from if kept. */
const stickerFiles = (s: CustomSticker) => [s.blob, ...(s.cut ? [s.cut.picture, s.cut.mask] : [])];

/** Every picture some scrapbook, the sticker shelf or the page being made (its undo steps too) still uses. */
function inUse(lib: ScrapLibrary): Set<string> {
  const e = useScrapbook.getState().editing;
  // Its picture as it was last drawn is its book's to keep: it may have been drawn again since it was opened.
  const making = e ? [e.doc, ...e.past, ...e.future].flatMap((d) => blobsOf({ ...d, rendered: undefined })) : [];
  return new Set([...Object.values(lib.books).flatMap(blobsOf), ...making, ...lib.stickers.flatMap(stickerFiles), ...Object.values(lib.banners).flatMap(blobsOfBanner)]);
}

async function forget(names: string[], lib: ScrapLibrary) {
  const root = useStore.getState().root;
  const used = inUse(lib);
  const unused = names.filter((n) => !used.has(n));
  if (!root || !unused.length) return;
  // The Home shows stickers of the shelf too (every device's): one that can't be read may be using it.
  const home = await import("../home/store").then(({ homeStickerFiles }) => homeStickerFiles(root)).catch(() => null);
  if (!home || useStore.getState().root !== root) return;
  for (const n of unused) {
    if (home.has(n)) continue;
    await api.scrapbookBlobDelete(root, n).catch(() => {});
    const u = urls.get(n);
    if (u) URL.revokeObjectURL(u);
    urls.delete(n);
  }
}

/** What a cover is of, by its scrapbook's id: its album's or tag's name. */
function coverName(book: string): string | undefined {
  const album = Object.entries(useStore.getState().library?.albumCovers ?? {}).find(([, b]) => b === book)?.[0];
  if (album) return album.split("/").pop();
  const tag = Object.entries(useTags.getState().data?.covers ?? {}).find(([, b]) => b === book)?.[0];
  return tag?.split("/").pop();
}

/** The scrapbook an album or a tag has, by id (a board is its own). */
function coverOf(target: Target): string | undefined {
  if (target.kind === "board") return target.id;
  if (target.kind === "album") return useStore.getState().library?.albumCovers?.[target.key];
  return useTags.getState().data?.covers?.[target.id];
}

/** The banner a person or an artist has, by id. */
function bannerOf(target: BannerTarget): string | undefined {
  if (target.kind === "person") return usePeople.getState().doc?.people[target.id]?.banner;
  return useArtists.getState().doc?.artists[target.id]?.banner;
}

function setBanner(target: BannerTarget, banner: string | null) {
  if (target.kind === "person") usePeople.getState().setBanner(target.id, banner);
  else useArtists.getState().setBanner(target.id, banner);
}

function setCover(target: Target, book: string | null) {
  if (target.kind === "board") return;
  if (target.kind === "album") {
    const lib = useStore.getState().library;
    if (!lib) return;
    const albumCovers = { ...(lib.albumCovers ?? {}) };
    if (book) albumCovers[target.key] = book;
    else delete albumCovers[target.key];
    useStore.setState({ library: { ...lib, albumCovers } });
    void useStore.getState().saveLibrary();
    return;
  }
  const d = useTags.getState().data;
  if (!d) return;
  const covers = { ...(d.covers ?? {}) };
  if (book) covers[target.id] = book;
  else delete covers[target.id];
  useTags.setState({ data: { ...d, covers } });
  useTags.getState().save();
}

export const useScrapbook = create<ScrapState>((set, get) => ({
  lib: null,
  editing: null,
  studio: null,
  back: "albums",

  async load() {
    const root = useStore.getState().root;
    if (!root) return EMPTY_LIBRARY;
    if (loadedFor === root && get().lib) return get().lib!;
    let failed: unknown = null;
    const raw = (await api.scrapbookLoad(root).catch((e) => ((failed = e ?? new Error("unreadable")), null))) as Partial<ScrapLibrary> | null;
    if (useStore.getState().root !== root) return EMPTY_LIBRARY;
    // Unread stays unread (`loadedFor` unset, so nothing is saved): an empty one would be written over it.
    if (failed) {
      if (toldFor !== root) useStore.getState().toast(`The scrapbooks couldn't be read: ${String(failed)}`, "error");
      toldFor = root;
      return EMPTY_LIBRARY;
    }
    // Each page as it is kept now (see `migrated`).
    const books = Object.fromEntries(Object.entries(raw?.books ?? {}).map(([id, doc]) => [id, migrated(doc)]));
    const lib: ScrapLibrary = { ...EMPTY_LIBRARY, ...(raw ?? {}), books, stickers: raw?.stickers ?? [], banners: raw?.banners ?? {} };
    loadedFor = root;
    set({ lib });
    return lib;
  },

  async putBlob(name, blob) {
    const root = useStore.getState().root;
    if (!root) throw new Error("no folder is open");
    await api.scrapbookBlobPut(root, name, await base64(blob));
    if (useStore.getState().root !== root) throw new Error("another library was opened meanwhile");
    // A picture put again under a name: the URL made before is let go.
    const old = urls.get(name);
    if (old) URL.revokeObjectURL(old);
    urls.set(name, URL.createObjectURL(blob));
    const e = get().editing;
    if (e) set({ editing: { ...e, added: [...e.added, name] } });
  },

  async open(target) {
    const lib = await get().load();
    const id = coverOf(target);
    const kept = id ? lib.books[id] : undefined;
    const doc: ScrapDoc = kept ? structuredClone(kept) : { id: newId(), kind: target.kind, background: DEFAULT_BACKGROUND, layers: [], updated: Date.now() };
    const from = useStore.getState().screen;
    set({ editing: { target, doc, selected: null, many: [], typing: null, past: [], future: [], mergeKey: null, saving: false, added: [], had: blobsOf(doc) }, back: from === "cover" ? get().back : from });
    useStore.setState({ screen: "cover" });
  },

  change(fn, mergeKey) {
    const e = get().editing;
    if (!e) return;
    const doc = fn(e.doc);
    if (doc === e.doc) return;
    // A drag or a run of typing is one step back, not one per move.
    const merge = !!mergeKey && mergeKey === e.mergeKey;
    set({ editing: { ...e, doc, past: merge ? e.past : [...e.past.slice(-80), e.doc], future: [], mergeKey: mergeKey ?? null } });
    keepBoard(doc);
  },

  select(id, add = false) {
    const e = get().editing;
    if (!e) return;
    if (add && id) {
      const has = e.many.includes(id) || e.selected === id;
      const many = has ? (e.many.length ? e.many : [e.selected!]).filter((x) => x !== id) : [...(e.many.length ? e.many : e.selected ? [e.selected] : []), id];
      set({ editing: { ...e, many, selected: many[many.length - 1] ?? null, mergeKey: null } });
      return;
    }
    set({ editing: { ...e, selected: id, many: id ? [id] : [], typing: id && id === e.typing ? e.typing : null, mergeKey: null } });
  },

  selectMany(ids) {
    const e = get().editing;
    if (e) set({ editing: { ...e, many: ids, selected: ids[ids.length - 1] ?? null, typing: null, mergeKey: null } });
  },

  type(id) {
    const e = get().editing;
    if (e) set({ editing: { ...e, typing: id, ...(id ? { selected: id, many: [id] } : {}), mergeKey: null } });
  },

  undo() {
    const e = get().editing;
    if (!e?.past.length) return;
    const doc = e.past[e.past.length - 1];
    const there = (id: string) => [...doc.layers, ...(doc.bars ?? [])].some((l) => l.id === id);
    set({ editing: { ...e, doc, past: e.past.slice(0, -1), future: [e.doc, ...e.future], mergeKey: null, selected: e.selected && there(e.selected) ? e.selected : null, many: e.many.filter(there), typing: null } });
    keepBoard(doc);
  },

  redo() {
    const e = get().editing;
    if (!e?.future.length) return;
    const [doc, ...future] = e.future;
    const there = (id: string) => [...doc.layers, ...(doc.bars ?? [])].some((l) => l.id === id);
    set({ editing: { ...e, doc, past: [...e.past, e.doc], future, mergeKey: null, selected: e.selected && there(e.selected) ? e.selected : null, many: e.many.filter(there), typing: null } });
    keepBoard(doc);
  },

  async done() {
    const e = get().editing;
    const root = useStore.getState().root;
    if (!e || !get().lib || e.saving) return false;
    /** Still the page being made, in the library it was opened in. */
    const open = () => useStore.getState().root === root && get().editing?.doc.id === e.doc.id;
    set({ editing: { ...e, saving: true } });
    try {
      // A board's picture is what its card shows: no larger than a screen's worth.
      const { w, h } = pageOf(e.doc);
      const picture = await encode(await renderCover(e.doc, e.doc.kind === "board" ? Math.min(1, 1600 / Math.max(w, h)) : 1), "image/jpeg", 0.9);
      if (!open()) return false;
      // A new name each time: whatever showed the old one shows the new one, not a cached copy.
      const rendered = `cover-${e.doc.id}-${Date.now().toString(36)}.jpg`;
      await get().putBlob(rendered, picture);
      // The scrapbooks and the page as they are now: a picture on one may have moved while this was drawn.
      const lib = get().lib;
      const now = get().editing;
      if (!open() || !lib || !now) return false;
      const before = lib.books[e.doc.id];
      const doc: ScrapDoc = { ...now.doc, rendered, updated: Date.now() };
      const next: ScrapLibrary = { ...lib, books: { ...lib.books, [doc.id]: doc } };
      set({ lib: next, editing: null });
      persist();
      setCover(e.target, doc.id);
      // What the cover no longer uses (its old render, photos taken out) goes.
      await forget([...(before ? blobsOf(before) : []), ...now.had, ...now.added], next);
      useStore.setState({ screen: get().back });
      if (doc.kind === "board") {
        // A window showing it shows it as it is now.
        void import("@tauri-apps/api/event").then(({ emit }) => emit("board-saved", doc)).catch(() => {});
        useStore.getState().toast(`Board ${doc.name ?? ""} saved`, "ok");
      } else useStore.getState().toast(`Scrapbook cover saved for ${e.target.name}`, "ok");
      return true;
    } catch (err) {
      useStore.getState().toast(`Could not save the cover: ${String(err)}`, "error");
      const cur = get().editing;
      if (cur) set({ editing: { ...cur, saving: false } });
      return false;
    }
  },

  cancel() {
    const e = get().editing;
    set({ editing: null });
    if (e && get().lib) void forget(e.added, get().lib!);
    useStore.setState({ screen: get().back });
  },

  async removeCover(target) {
    const lib = await get().load();
    const id = coverOf(target);
    setCover(target, null);
    if (!id || !lib.books[id]) return;
    const gone = lib.books[id];
    const books = { ...lib.books };
    delete books[id];
    const next = { ...lib, books };
    set({ lib: next });
    persist();
    await forget(blobsOf(gone), next);
  },

  addSticker(s) {
    const lib = get().lib ?? EMPTY_LIBRARY;
    const next = { ...lib, stickers: [s, ...lib.stickers] };
    set({ lib: next });
    persist();
    // Kept now: no longer something to clean up if the editing is cancelled.
    const e = get().editing;
    if (e) set({ editing: { ...e, added: e.added.filter((n) => n !== s.blob) } });
  },

  async openStudio(opts) {
    await get().load();
    set({ studio: opts });
  },

  closeStudio() {
    set({ studio: null });
  },

  place(stickers) {
    const e = get().editing;
    if (!e || !stickers.length) return;
    const narrow = e.doc.kind === "tag";
    const layers: Layer[] = stickers.map((s, i) => ({
      id: newId(),
      type: "sticker",
      src: { blob: s.blob },
      look: "original",
      outline: true,
      aspect: s.h / s.w,
      x: 0.5 + (i - (stickers.length - 1) / 2) * (narrow ? 0.12 : 0.18),
      y: 0.5 + (Math.random() - 0.5) * 0.1,
      w: narrow ? 0.14 : 0.32,
      rot: Math.round((Math.random() - 0.5) * 16),
    }));
    get().change((d) => ({ ...d, layers: [...d.layers, ...layers] }));
    get().select(layers[layers.length - 1].id);
  },

  saveBanner(target, stickers) {
    const lib = get().lib;
    if (!lib) return;
    const had = bannerOf(target);
    const before = had ? lib.banners[had] : undefined;
    const banners = { ...lib.banners };
    const id = stickers.length ? (before?.id ?? newId()) : null;
    if (id) banners[id] = { id, stickers, updated: Date.now() };
    else if (had) delete banners[had];
    const next = { ...lib, banners };
    set({ lib: next });
    persist();
    if (id !== (had ?? null)) setBanner(target, id);
    // A sticker taken off it that was only there (one gone from the shelf) goes.
    if (before) void forget(blobsOfBanner(before), next);
  },

  async dropBanner(id) {
    const lib = await get().load();
    const gone = lib.banners[id];
    if (!gone) return;
    const banners = { ...lib.banners };
    delete banners[id];
    const next = { ...lib, banners };
    set({ lib: next });
    persist();
    await forget(blobsOfBanner(gone), next);
  },

  setStickers(stickers) {
    const lib = get().lib;
    if (!lib) return;
    const next = { ...lib, stickers };
    set({ lib: next });
    persist();
  },

  async newBoard(name, size) {
    const lib = await get().load();
    const doc: ScrapDoc = { id: newId(), kind: "board", name: name.trim() || "Board", size, background: PIN_BOARD, layers: [], updated: Date.now() };
    const next = { ...lib, books: { ...lib.books, [doc.id]: doc } };
    set({ lib: next });
    persist();
    await get().open({ kind: "board", id: doc.id, name: doc.name! });
  },

  renameBoard(id, name) {
    const lib = get().lib;
    const book = lib?.books[id];
    if (!lib || !book || !name.trim()) return;
    const next = { ...lib, books: { ...lib.books, [id]: { ...book, name: name.trim() } } };
    set({ lib: next });
    persist();
  },

  async removeBoard(id) {
    const lib = await get().load();
    const gone = lib.books[id];
    if (!gone || gone.kind !== "board") return;
    const books = { ...lib.books };
    delete books[id];
    const next = { ...lib, books };
    set({ lib: next });
    persist();
    await forget(blobsOf(gone), next);
  },

  follow(move) {
    const lib = get().lib;
    if (!lib) return;
    const photos = (doc: ScrapDoc): ScrapDoc => {
      if (!doc.layers.some((l) => l.type === "photo" && l.item && move(l.item) != null)) return doc;
      return { ...doc, layers: doc.layers.map((l) => (l.type === "photo" && l.item && move(l.item) != null ? { ...l, item: move(l.item)! } : l)) };
    };
    const books = Object.fromEntries(Object.entries(lib.books).map(([id, doc]) => [id, photos(doc)]));
    const stickers = lib.stickers.map((st) => (st.source && move(st.source) != null ? { ...st, source: move(st.source)! } : st));
    if (!Object.keys(books).every((id) => books[id] === lib.books[id]) || !stickers.every((st, i) => st === lib.stickers[i])) {
      set({ lib: { ...lib, books, stickers } });
      persist();
    }
    // The board being made follows too, and what its undo brings back.
    const e = get().editing;
    if (e) set({ editing: { ...e, doc: photos(e.doc), past: e.past.map(photos), future: e.future.map(photos) } });
  },

  forget(gone) {
    const lib = get().lib;
    if (!lib) return;
    // A link to a picture that is gone has nothing to show: its layer goes. A copy kept on the board stays, as the copy.
    const linked = (l: Layer) => l.type === "photo" && !!l.item && goneKey(gone, l.item);
    const photos = (doc: ScrapDoc): ScrapDoc => {
      if (!doc.layers.some(linked)) return doc;
      return { ...doc, layers: doc.layers.flatMap((l): Layer[] => (!linked(l) ? [l] : l.type === "photo" && l.blob ? [{ ...l, item: undefined }] : [])) };
    };
    const books = Object.fromEntries(Object.entries(lib.books).map(([id, doc]) => [id, photos(doc)]));
    const stickers = lib.stickers.map((st) => {
      if (!st.source || !goneKey(gone, st.source)) return st;
      const { source: _gone, ...rest } = st;
      void _gone;
      return { ...rest, sourceGone: true as const };
    });
    const same = Object.keys(books).every((id) => books[id] === lib.books[id]) && stickers.every((st, i) => st === lib.stickers[i]);
    if (!same) {
      const next = { ...lib, books, stickers };
      set({ lib: next });
      persist();
    }
    // The board being made too.
    const e = get().editing;
    if (e) {
      const doc = photos(e.doc);
      set({ editing: { ...e, past: e.past.map(photos), future: e.future.map(photos) } });
      if (doc !== e.doc) set({ editing: { ...get().editing!, doc, selected: doc.layers.some((l) => l.id === e.selected) ? e.selected : null, many: e.many.filter((id) => doc.layers.some((l) => l.id === id)) } });
    }
  },

  removeSticker(id) {
    const lib = get().lib;
    if (!lib) return;
    const gone = lib.stickers.find((s) => s.id === id);
    const next = { ...lib, stickers: lib.stickers.filter((s) => s.id !== id) };
    set({ lib: next });
    persist();
    // The page being made may be all that uses it: looked at again once that is closed.
    const e = get().editing;
    if (e && gone) set({ editing: { ...e, added: [...e.added, ...stickerFiles(gone)] } });
    // Covers that use it keep their copy of it (their layer names the same file): only an unused one goes.
    if (gone) void forget(stickerFiles(gone), next);
  },

  async replaceSticker(next) {
    const lib = get().lib;
    const old = lib?.stickers.find((s) => s.id === next.id);
    const root = useStore.getState().root;
    if (!lib || !old || !root) return;
    const here = () => useStore.getState().root === root;
    const its = (src: StickerSource) => "blob" in src && src.blob === old.blob;
    const uses = (l: Layer) => l.type === "sticker" && its(l.src);
    const swap = (d: ScrapDoc): ScrapDoc => (d.layers.some(uses) ? { ...d, layers: d.layers.map((l) => (uses(l) ? { ...l, src: { blob: next.blob }, aspect: next.h / next.w } : l)) } : d);
    // Banners are drawn as they are shown: they only take the new picture.
    const swapBanner = (b: Banner): Banner => (b.stickers.some((s) => its(s.src)) ? { ...b, stickers: b.stickers.map((s) => (its(s.src) ? { ...s, src: { blob: next.blob }, aspect: next.h / next.w } : s)) } : b);
    const changed = Object.values(lib.books).filter((b) => b.layers.some(uses)).map((b) => b.id);
    const updated: ScrapLibrary = {
      ...lib,
      books: Object.fromEntries(Object.entries(lib.books).map(([k, b]) => [k, swap(b)])),
      stickers: lib.stickers.map((s) => (s.id === next.id ? next : s)),
      banners: Object.fromEntries(Object.entries(lib.banners).map(([k, b]) => [k, swapBanner(b)])),
    };
    set({ lib: updated });
    persist();
    const e = get().editing;
    if (e) set({ editing: { ...e, doc: swap(e.doc), past: e.past.map(swap), future: e.future.map(swap) } });
    await import("../home/store").then(({ useHome }) => useHome.getState().replaceArt(old.blob, { blob: next.blob }, next.h / next.w)).catch(() => {});
    // The covers it is on, drawn again with it.
    const gone: string[] = [];
    if (changed.length) {
      const { job, gate } = steppedJob({ title: "Covers with the fine-tuned sticker", source: "Scrapbook", total: changed.length });
      for (let i = 0; i < changed.length; i++) {
        if (!(await gate.pass()) || !here()) break;
        const book = get().lib?.books[changed[i]];
        if (book) {
          try {
            const picture = await encode(await renderCover(book), "image/jpeg", 0.9);
            if (!here()) break;
            const rendered = `cover-${book.id}-${Date.now().toString(36)}${i}.jpg`;
            await get().putBlob(rendered, picture);
            const cur = get().lib!;
            const after = { ...cur, books: { ...cur.books, [book.id]: { ...cur.books[book.id], rendered } } };
            set({ lib: after });
            persist();
            if (book.rendered) gone.push(book.rendered);
          } catch {
            // Its picture stays as it was drawn, until it is next saved.
          }
        }
        job.update({ done: i + 1, detail: book ? coverName(book.id) : undefined });
      }
      job.finish();
    }
    if (here() && get().lib) await forget([...gone, ...stickerFiles(old)], get().lib!);
  },
}));

/** The rendered cover of an album or tag, as a URL, once loaded; null without one. */
export async function coverUrl(book: string | undefined): Promise<string | null> {
  if (!book) return null;
  const lib = await useScrapbook.getState().load();
  const rendered = lib.books[book]?.rendered;
  return rendered ? blobUrl(rendered) : null;
}

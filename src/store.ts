import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isCovered, whenShown } from "./lib/covered";
import { cancelAll, clearStale, debounced, flushAll, isStale, sayFailedSaves, whenStale } from "./lib/pending";
import { api, setCurrentRoot, storedPath } from "./lib/api";
import { stat, statsClosing } from "./lib/stats";
import { closeViews, loadViews, setView, view } from "./lib/views";
import { isPdfPage } from "./lib/pdf";
import { versionsKey } from "./lib/versions";
import { joined, ordered, pairKey, seriesIndex, together, without } from "./lib/series";
import { withSource } from "./lib/sources";
import { suggestHotkey } from "./lib/hotkeys";
import { findMoves, firstSeenIn, goneOrphan, identityOf, nextSnapshot, readSnapshot, reusedKeys, seenIn, snapshotSig, type Identity, type Orphan, type Present } from "./lib/reconcile";
import { dirOf, folderMoves, keyAt, mover, rekeyRecord, slashed, splitPath, wentOf, type MovePair } from "./lib/moves";
import { emitForgotten, emitMoved, partsAre } from "./lib/libraryEvents";
import { LIBRARY_PARTS } from "./lib/libraryParts";
import { applyLook, keepLook, resolveMode, startLook, watchSystemMode, type Mode, type ResolvedMode } from "./themes";
import { basename, samePages, shuffled, uid, naturalCompare, plainCompare, readError } from "./lib/format";
import type { Album, AlbumRename, History, ItemSource, Library, LibrarySettings, MediaItem, Target, VaultStatus } from "./lib/types";
import type { Fix } from "./scrapbook/model";
import { useEdit, type Pipeline } from "./editStore";
import { childPause, steppedJob, useJobs } from "./lib/jobs";
import { PART, bucketOf, filedFolder, folderName, fromRoot, inTarget, isFilingName, ownFolderOf, partOf, targetFor, within } from "./lib/filing";
import { invoke } from "@tauri-apps/api/core";
import { cue } from "./lib/sounds";
import { BURST_GAP_S } from "./lib/bursts";
import { useOnline } from "./lib/online";
import { IS_MAC, IS_MOBILE } from "./lib/platform";
import { keptByApp, libraryKeeps, settingChanged } from "./lib/settingsHome";
import { DRIVE_KINDS, driveKindNow, driveKindOrNone, type DriveKind } from "./lib/drive";

export type Screen = "welcome" | "home" | "viewer" | "browse" | "dupes" | "albums" | "files" | "tags" | "people" | "artists" | "find" | "activity" | "scrapbook" | "cover";

/** Where the viewer's queue came from. */
type QueueSource = { kind: "unsorted" } | { kind: "browse" } | { kind: "dupes" } | { kind: "albums" };
export type FitMode = "fit" | "fill";

export interface BrowseFilters {
  location: string;
  kind: "all" | "image" | "raw" | "video";
  folders: string[] | null;
  query: string;
  sortBy: "name" | "date" | "rating" | "size";
  desc: boolean;
  minRating: number;
  unratedOnly: boolean;
  random: boolean;
  zoom: number;
  layout: "masonry" | "grid";
  /** Tags: everything, only tagged, only untagged. */
  tagged: "all" | "tagged" | "untagged";
  /** Tags picked, and whether an item needs all of them or any. */
  tags: string[];
  tagsMode: "and" | "or";
  tagsOut: string[];
  tagsOutMode: "and" | "or";
  /** By any of these artists, or with any of these people in them. */
  artists: string[];
  people: string[];
}
export interface AlbumFilters {
  query: string;
  rootSel: string;
  kind: "all" | "photos" | "videos" | "mixed";
  minRating: number;
  unratedOnly: boolean;
  sortBy: "name" | "date" | "size" | "count" | "rating";
  desc: boolean;
  random: boolean;
  zoom: number;
  /** Tags the album must carry, and must not. */
  tags: string[];
  tagsMode: "and" | "or";
  tagsOut: string[];
  tagsOutMode: "and" | "or";
  /** By any of these artists, or with any of these people on its pages. */
  artists: string[];
  people: string[];
}
const DEFAULT_BROWSE: BrowseFilters = { location: "all", kind: "all", folders: null, query: "", sortBy: "name", desc: false, minRating: 0, unratedOnly: false, random: false, zoom: 220, layout: "masonry", tagged: "all", tags: [], tagsMode: "or", tagsOut: [], tagsOutMode: "or", artists: [], people: [] };
const DEFAULT_ALBUMS: AlbumFilters = { query: "", rootSel: "all", kind: "all", minRating: 0, unratedOnly: false, sortBy: "name", desc: false, random: false, zoom: 260, tags: [], tagsMode: "or", tagsOut: [], tagsOutMode: "or", artists: [], people: [] };

/** The seconds a slideshow can give each picture. */
export const SLIDESHOW_SECONDS = [2, 3, 5, 8, 10, 15, 20, 30, 60];

/** Preferences remembered on this computer: the bars folded away, and the app's own settings (see lib/settingsHome), which show before a library opens. */
export function loadPref<T extends object>(key: string, def: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v && typeof v === "object" ? { ...def, ...v } : def;
  } catch {
    return def;
  }
}
export function savePref(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}


interface Toast {
  id: string;
  text: string;
  tone: "info" | "ok" | "warn" | "error";
}

/** A file or folder moved or renamed in Files, by its paths as the backend gave them. */
export interface FilesMove {
  from: string;
  to: string;
  dir: boolean;
}

type UndoEntry =
  | {
      type: "move";
      label: string;
      moves: [string, string][];
      /** The original a Revert put in the item's place (its undo brings the version back over it). */
      original?: MediaItem;
      item: MediaItem;
      index: number;
      fromKey: string;
      toKey: string;
      /** Moved with others as one (a series): undone with them. */
      batch?: string;
    }
  /** Ratings given (one picture, or many at once): each key's rating and identity before. */
  | { type: "rating"; prev: [string, number | undefined, Identity | undefined][]; items: MediaItem[] }
  /** An album rated: its rating and its translated version's before (one rating for the two). */
  | { type: "albumRating"; prev: [string, number | undefined][] }
  /** Files and folders moved or renamed in Files: each from where to where (paths as the backend gave them). */
  | { type: "files"; label: string; moves: FilesMove[] };

interface State {
  root: string | null;
  library: Library | null;
  screen: Screen;
  /** Where Activity goes back to. */
  activityBack: Screen;
  /** Where the viewer goes back to (Esc, the arrow at the top left): the screen it was opened from. */
  viewerBack: Screen;
  queue: MediaItem[];
  index: number;
  source: QueueSource;
  shuffle: boolean;
  /** Master list of unsorted items, in scan order. */
  unsorted: MediaItem[];
  /** Everything under the root plus outside targets; items in a target carry targetId. */
  allItems: MediaItem[];
  allLoaded: boolean;
  allStale: boolean;
  albums: Album[];
  albumsLoaded: boolean;
  /** The library was changed on another device while open here: nothing more can be saved, and the window's copy is stale. */
  stale: boolean;
  /** Why the library last asked for couldn't be opened, to be said on the start card (not a passing toast). */
  openProblem: string | null;
  fitMode: FitMode;
  /** An album's pages turn in the viewer as the theme's sticker book turns its own (kept on this computer). */
  pageTurns: boolean;
  /** Series kept together: whole in Sort (one key files all of it) and one tile in Browse; else each picture alone. */
  seriesTogether: boolean;
  /** Bursts offered to choose from: shots at most this many seconds apart from one camera (0: off). */
  burstGap: number;
  /** A library picture put on a board: copied onto it, or pointed at (it follows the picture, and leaves a gap if the picture goes). */
  boardPictures: "copy" | "link";
  /** How a new photo or note on a board is held up: pinned or taped, and where; null, neither. */
  boardFix: Fix | null;
  driveOpen: boolean;
  immersive: boolean;
  backupOpen: boolean;
  vaultOpen: boolean;
  pluginsOpen: boolean;
  /** Settings → Updates. */
  updatesOpen: boolean;
  /** Settings → Local models. */
  modelsOpen: boolean;
  /** Loupe zoom: level is image pixels per CSS pixel (0 = fit); pan in CSS px from centre. */
  zoom: { level: number; preferredLevel: number; focal: { x: number; y: number }; pan: { px: number; py: number } };
  setZoom(z: Partial<State["zoom"]>): void;
  /** Z: cycle fit -> 100% -> 200% -> fit at the image centre. */
  cycleZoom(): void;
  /** Viewer edit mode: side-by-side preview and the edit bar. */
  editMode: boolean;
  /** Items the edit applies to (the current item, or a Browse selection). */
  editItems: MediaItem[];
  /** Vault state of the open folder, or of the folder waiting to be unlocked. */
  vault: VaultStatus | null;
  /** A folder with a locked vault that is waiting for a passphrase. */
  pendingRoot: string | null;
  /** Set after a recovery-code unlock: the user should choose a new passphrase. */
  needsNewPassphrase: boolean;
  /**
   * A recovery code just made, shown once, for the library at `root`, until it is ticked as saved:
   * kept here rather than in the Vault page, so Esc, another page or Back can't lose it (Settings
   * stays open on it till then).
   */
  vaultCode: { root: string; code: string } | null;
  /** item key -> last viewed (ms); lives in .quire.history.json next to the media. */
  viewed: Record<string, number>;
  /** Filter state of the list screens, kept until changed (and across launches). */
  browseFilters: BrowseFilters;
  albumFilters: AlbumFilters;
  loading: string | null;
  busy: boolean;
  toasts: Toast[];
  undoStack: UndoEntry[];
  settingsOpen: boolean;
  /** The import dialog, open: with sources chosen already (a folder being organised, say), and what to do after. */
  importOpen: ImportRequest | null;
  /** The guided pass that brings what is in the library already into buckets. */
  organiseOpen: boolean;
  trashOpen: boolean;
  helpOpen: boolean;
  hudHidden: boolean;
  /** An album's last page with → pressed on it (its key): the viewer says "End"; → again goes on to the next album, if any. */
  albumEnd: string | null;
  fullscreen: boolean;
  recentRoots: string[];
  /** What each of them is on, where it is known. */
  recentKinds: Record<string, DriveKind>;
  /** Remember the folder the last target was picked from. */
  lastTargetParent: string | null;
  /** The item whose Info is open. */
  infoItem: MediaItem | null;
  /** A file to show in Files (its absolute path): its folder opened there, it selected. */
  filesShow: string | null;
  /** The album whose Info is open. */
  infoAlbum: Album | null;
  /** Files moved or renamed by the Files screen: every list, the queue, ratings and tags follow the new paths. */
  relocatePaths(pairs: [string, string][]): void;
  /** Where pictures came from (Find), by key; they follow the files from then on. */
  addSources(entries: [string, ItemSource][]): void;
}

interface Actions {
  openRoot(root: string): Promise<void>;
  /**
   * The library closed: done once what it had to write is written and it is let go of. False when
   * something couldn't be written: the library stays open (said), so nothing of it is lost.
   */
  closeRoot(): Promise<boolean>;
  /** A stale library closed without saving, and the same folder opened again. */
  reopenStale(): Promise<void>;
  rescan(quiet?: boolean): Promise<void>;
  saveLibrary(): Promise<void>;
  /** Settings changed: into the open library (see lib/librarySettings), saved when anything differs. */
  keepSettings(patch: Partial<LibrarySettings>): void;
  setIndex(i: number): void;
  next(): void;
  prev(): void;
  toggleShuffle(): void;
  setRating(item: MediaItem, rating: number | null): void;
  /** Many rated at once: one change to the library, one Undo step for all, their fingerprints read after as a job. */
  setRatings(items: MediaItem[], rating: number | null): void;
  /** `folder`: into that folder of yours in the target's bucket (a path from the root), not the target's own. */
  moveCurrent(targetId: string, folder?: string): Promise<void>;
  trashCurrent(): Promise<void>;
  /** `batch`: one of several moved as one (a series), undone together; `folder`: as moveCurrent's. */
  moveItem(item: MediaItem, targetId: string, quiet?: boolean, batch?: string, folder?: string): Promise<boolean>;
  /** `quiet`: no toast of its own; `batch`: one Undo step with the others of the same batch (as `moveItem`). */
  trashItem(item: MediaItem, quiet?: boolean, batch?: string): Promise<boolean>;
  loadAll(force?: boolean): Promise<MediaItem[]>;
  openDupes(): void;
  openAlbums(): void;
  loadAlbums(force?: boolean): Promise<Album[]>;
  addAlbumRoot(absPath: string): void;
  removeAlbumRoot(path: string): void;
  /** An album in the viewer, from its first page or the page `at` (its key). */
  openAlbum(album: Album, at?: string): Promise<void>;
  /** In an album with a translated version (or in that version): read the other one, at the same page. */
  switchTranslation(): Promise<void>;
  /** Viewer over the contents of several albums, in the given order. */
  openAlbums_Slideshow(albums: Album[]): Promise<void>;
  toggleFit(): void;
  setFitMode(fitMode: FitMode): void;
  setPageTurns(on: boolean): void;
  setSeriesTogether(on: boolean): void;
  setBurstGap(seconds: number): void;
  setBoardPictures(v: "copy" | "link"): void;
  setBoardFix(v: Fix | null): void;
  /** These pictures one series (with any series they are in); in the viewer, its members come right after the one on show. */
  makeSeries(keys: string[]): void;
  /** A series put in this order (`keys`: all of it): the order Sort shows it in, its first on its stack in Browse. */
  orderSeries(keys: string[]): void;
  /** These pictures out of their series. */
  leaveSeries(keys: string[]): void;
  /** A suggested series turned down: these pictures aren't suggested with `key` again. */
  notSeries(key: string, others: string[]): void;
  /**
   * Chosen from a burst: the ones in `keep` stay (and aren't offered as a burst again), the rest of
   * `burst` go to the trash, one Undo step. Nothing happens when none is kept.
   */
  chooseFromBurst(burst: string[], keep: string[]): Promise<void>;
  /** A burst kept whole, as a series. */
  keepBurstAsSeries(burst: string[]): void;
  /** These pictures are no burst to choose from: none of them is offered as one again. */
  notABurst(burst: string[]): void;
  /** Album folders with URL-escaped names and their decoded names. */
  albumRenamePlan(): Promise<AlbumRename[]>;
  /** Rename those folders (all of the plan, or a chosen subset) and re-key their ratings. */
  applyAlbumRenames(plan: AlbumRename[]): Promise<number>;
  setAutoDecodeAlbumNames(on: boolean): void;
  setAlbumRatingByKey(key: string, rating: number | null): void;
  /**
   * Link an album to its translated version (or unlink it, with null): linked, the two are one album.
   * Done once the album's tags and artist are split between the two (when unlinked).
   */
  setTranslation(key: string, translation: string | null): Promise<void>;
  recordView(item: MediaItem): void;
  /** The order of a shuffled Browse grid: it changes only when Shuffle is pressed, not when the grid is opened again. */
  browseSeed: number;
  reshuffleBrowse(): void;
  /** Jump to a random item, favouring ones not seen lately. */
  surprise(): Promise<void>;
  toggleImmersive(): void;
  toggleHud(): void;
  setBrowseFilters(patch: Partial<BrowseFilters>): void;
  /** Re-attach ratings and history to files that were moved or renamed outside the app. `unread`: folders the scan couldn't read whole (`api.scanUnread`), where nothing is taken as missing. */
  reconcileKeys(items: MediaItem[], unread?: string[]): Promise<void>;
  navCollapsed: boolean;
  sideCollapsed: boolean;
  /** Top bar only (its own button). */
  toggleNav(): void;
  /** Sidebar only (its own button). */
  toggleSide(): void;
  /** H: hide both, or show both when either is hidden. */
  toggleChrome(): void;
  theme: string;
  /** Light, dark or the system's; and which of the two that is right now. */
  themeMode: Mode;
  mode: ResolvedMode;
  setThemeMode(mode: Mode): void;
  setTheme(id: string): void;
  /** Auto-advance in the viewer: seconds per image; videos play to the end. */
  slideshow: { playing: boolean; interval: number; hideUi: boolean; hidByShow: boolean };
  toggleSlideshow(): void;
  setSlideshowHideUi(on: boolean): void;
  setSlideshowInterval(seconds: number): void;
  setLibraryField(patch: Partial<Library>): void;
  setAlbumFilters(patch: Partial<AlbumFilters>): void;
  refreshVault(): Promise<void>;
  unlockVault(secret: string, recovery: boolean): Promise<boolean>;
  unlockVaultQuick(): Promise<boolean>;
  lockVault(): Promise<void>;
  openFiles(): void;
  /** Files, opened at a file's folder with the file selected (a PDF's page: the PDF). */
  showInFiles(path: string): void;
  openTags(): void;
  /** Scrapbook: the covers made, and the sticker book. */
  openScrapbook(): void;
  openPeople(): void;
  /** The library's Home: its board of blocks (the brand in the top bar, ⇧H). */
  openHome(): void;
  /** The artists, or one artist's page. */
  openArtists(id?: string): void;
  openFind(): void;
  /** Everything running, full page; reached from the progress ring at the top. */
  openActivity(): void;
  closeActivity(): void;
  /** Enter edit mode on these items (shows the first; a save applies to all). */
  openEdit(items: MediaItem[]): void;
  leaveEdit(): void;
  /** A file made from `item` (an edit, or a plugin's result) joins the lists; with `replace` it takes the item's place. */
  absorbEdit(item: MediaItem, made: MediaItem, replace: boolean): void;
  /** A version back to the original kept for it (the version to the trash); ⌘Z undoes it. `quiet`: one of many, said once by the caller. */
  revertItem(item: MediaItem, quiet?: boolean): Promise<boolean>;
  /** Apply an edit to items in turn; updates queue, ratings and lists. */
  applyEdit(items: MediaItem[], op: Pipeline, replace: boolean, onProgress: (done: number, total: number, frac: number) => void): Promise<MediaItem[]>;
  undo(): Promise<void>;
  addTarget(absPath: string): void;
  /** A bucket: a folder at the top of the library, a target whose pictures are filed by year and day. */
  addBucket(name: string): Promise<Target | null>;
  updateTarget(id: string, patch: Partial<Target>): void;
  removeTarget(id: string): void;
  openBrowse(): void;
  openViewer(items: MediaItem[], index: number, source: QueueSource): void;
  /** Back to the screen the viewer was opened from. */
  closeViewer(): void;
  openSortQueue(): void;
  /** `stay`: for this long, not as long as it takes to read, under an id to dismiss it by sooner. */
  toast(text: string, tone?: Toast["tone"], stay?: { id: string; ms: number }): void;
  dismissToast(id: string): void;
  set(partial: Partial<State>): void;
  toggleFullscreen(): Promise<void>;
  /** The trash emptied for good, as a job (Stop ends it between files): how many files went, and what is still in it. */
  emptyTrash(): Promise<{ deleted: number; left: MediaItem[] }>;
}

export type Store = State & Actions;

interface ImportRequest {
  sources?: string[];
  /** After an import ran, as the dialog closes (not when it closes without one); `back`: closed, not left for the pictures. */
  done?: (back: boolean) => void;
  /** Picks downloaded in Find, each with its files: one of several pages marked `album` comes in as an album of its own, the rest as single pictures. */
  works?: { files: string[]; folder: string; album?: boolean }[];
  /** Where the works came from: the platform's name, as its plugin gives it. */
  from?: string;
  /** Once they are in: each downloaded file and where it landed, and those that didn't (stopped, failed). */
  placed?: (pairs: [string, string][], missed: string[]) => void;
  /** As the dialog closes, whether or not anything came in. */
  closed?: () => void;
}

/** Pictures into a bucket, filed by the day; several as a job in Activity (pause, stop). How many went. */
export async function moveIntoBucket(items: MediaItem[], targetId: string): Promise<number> {
  const s = useStore.getState();
  const target = s.library?.targets.find((t) => t.id === targetId);
  if (!target) return 0;
  // In it already (in a folder of its with a key of its own, too): they stay where they are.
  const todo = items.filter((i) => !inTarget(i, target, s.library!.targets) && !i.albumKey);
  if (!todo.length) return 0;
  if (todo.length === 1) return (await s.moveItem(todo[0], targetId)) ? 1 : 0;
  const { job, gate } = steppedJob({ title: `Into ${target.name}`, source: "Buckets", total: todo.length });
  const batch = uid();
  let n = 0;
  try {
    for (const it of todo) {
      if (!(await gate.pass())) break;
      if (await useStore.getState().moveItem(it, targetId, true, batch)) n++;
      job.update({ done: n, items: [{ key: it.key, name: it.name }] });
    }
  } finally {
    job.finish();
  }
  useStore.getState().toast(`${n} into ${target.name}`, "ok");
  return n;
}

/** The first folder of a filed set with room for `need` more files (a pair needs two): the folder itself, then its parts. */
async function roomIn(root: string, base: string, need = 1): Promise<string> {
  for (let k = 1; ; k++) {
    const folder = partOf(base, k);
    const n = await api.listDir(root, folder).then(
      (es) => es.filter((e) => !e.isDir).length,
      () => 0,
    );
    if (n + need <= PART || n === 0) return folder;
  }
}

const RECENT_KEY = "quire.recentRoots";

function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveRecent(list: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
  } catch {
    /* ignore */
  }
}

/** What each recent folder is on (a USB drive, a card, this computer…), as it was when last opened. */
const RECENT_KINDS_KEY = "quire.recentKinds";

function loadRecentKinds(): Record<string, DriveKind> {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KINDS_KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v && typeof v === "object" ? v : {}).filter(([, k]) => DRIVE_KINDS.includes(k as DriveKind))) as Record<string, DriveKind>;
  } catch {
    return {};
  }
}

/** The folder just opened, asked what it is on: kept for the recent list, with only the folders still on it. */
function noteDriveKind(root: string) {
  void driveKindNow(root)
    .then((d) => {
      const { recentRoots, recentKinds } = useStore.getState();
      if (!recentRoots.includes(root)) return;
      // A drive that can't be told (off macOS, "internal" may be an external disk) keeps the plain folder icon.
      const kind = driveKindOrNone(d, root);
      const kinds = Object.fromEntries(recentRoots.slice(0, 8).flatMap((r) => (r === root ? (kind ? [[r, kind]] : []) : recentKinds[r] ? [[r, recentKinds[r]]] : []))) as Record<string, DriveKind>;
      useStore.setState({ recentKinds: kinds });
      try {
        localStorage.setItem(RECENT_KINDS_KEY, JSON.stringify(kinds));
      } catch {
        /* its icon is the plain folder, then */
      }
    })
    .catch(() => {});
}

/** The recent list emptied. The folders themselves, and what is kept in them, stay as they are. */
export function clearRecent() {
  useStore.setState({ recentRoots: [], recentKinds: {} });
  try {
    localStorage.removeItem(RECENT_KEY);
    localStorage.removeItem(RECENT_KINDS_KEY);
  } catch {
    /* ignore */
  }
}

const itemOrder = (a: MediaItem, b: MediaItem) => plainCompare(a.dir, b.dir) || naturalCompare(a.name, b.name);

function sortItems(items: MediaItem[]): MediaItem[] {
  return items.slice().sort(itemOrder);
}

/** A sorted list with one more item, put in its place: a move or an edit needn't sort the whole library again. */
function withSorted(sorted: MediaItem[], item: MediaItem): MediaItem[] {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (itemOrder(sorted[mid], item) <= 0) lo = mid + 1;
    else hi = mid;
  }
  const out = sorted.slice();
  out.splice(lo, 0, item);
  return out;
}


/** An album's pages in reading order: a folder's pictures, or a PDF's pages (drawn from it). */
export async function albumPages(root: string, album: Album): Promise<MediaItem[]> {
  const items = album.pdf ? await api.pdfPages(root, album.path) : sortItems(await api.scanDir(root, album.path));
  return items.map((i) => ({ ...i, albumKey: album.key }));
}

/** The pages around `index` that are one album's, `[first, last]`; on anything but an album's page, the whole queue. */
export function albumRun(queue: MediaItem[], index: number): [number, number] {
  const album = queue[index]?.albumKey;
  if (!album) return [0, Math.max(0, queue.length - 1)];
  let first = index;
  let last = index;
  while (first > 0 && queue[first - 1].albumKey === album) first--;
  while (last < queue.length - 1 && queue[last + 1].albumKey === album) last++;
  return [first, last];
}

/** The queue as it was before Shuffle, to go back to when it is turned off. */
let beforeShuffle: MediaItem[] | null = null;

/** `queue` in the order `before` had: what has gone since is left out, what came since follows, by name. */
export function inOrderOf(before: MediaItem[] | null, queue: MediaItem[]): MediaItem[] {
  const now = new Map(queue.map((q) => [q.key, q]));
  const out: MediaItem[] = [];
  for (const b of before ?? []) {
    const q = now.get(b.key);
    if (!q) continue;
    out.push(q);
    now.delete(b.key);
  }
  return [...out, ...sortItems([...now.values()])];
}

/**
 * The albums of a slideshow from Albums not read yet: the next one's pages are read once the last one
 * read is reached, so the slideshow starts at once however many albums it has. `after`: the album
 * (its original) whose pages end the queue; the queue ending otherwise (another album opened, the
 * viewer left, shuffled) ends the plan.
 */
let albumsAhead: { root: string; albums: Album[]; after: string } | null = null;
let readingAhead = false;

function aheadHolds(plan: NonNullable<typeof albumsAhead>): boolean {
  const st = useStore.getState();
  const last = st.queue[st.queue.length - 1]?.albumKey;
  return st.root === plan.root && st.screen === "viewer" && st.source.kind === "albums" && !!last && originalOf(last) === plan.after;
}

/** The next album with pages, onto the end of the queue (one that can't be read is said and passed over). */
async function readAhead() {
  const plan = albumsAhead;
  if (!plan || readingAhead) return;
  readingAhead = true;
  try {
    while (plan.albums.length && albumsAhead === plan) {
      const album = plan.albums.shift()!;
      const pages = await albumPages(plan.root, album).catch((e) => {
        useStore.getState().toast(`${album.name} couldn't be read, so it is left out: ${e}`, "warn");
        return [];
      });
      if (albumsAhead !== plan) return;
      if (!aheadHolds(plan)) {
        albumsAhead = null;
        return;
      }
      if (!pages.length) continue;
      plan.after = originalOf(album.key);
      useStore.setState({ queue: [...useStore.getState().queue, ...pages] });
      return;
    }
  } finally {
    readingAhead = false;
    if (albumsAhead === plan && !plan.albums.length) albumsAhead = null;
  }
}

/** More albums of the slideshow are still to come onto the queue. */
export const albumsComing = () => !!albumsAhead && (readingAhead || albumsAhead.albums.length > 0);

/** A PDF's page stays in its PDF: moved, trashed or edited only as the whole album (said so). */
function pdfPageStays(item: MediaItem): boolean {
  if (!isPdfPage(item)) return false;
  useStore.getState().toast("A PDF's pages stay in their PDF: trash the whole album in Albums, or move it in Files", "warn");
  return true;
}
/** Where the viewer's back goes: the screen it was opened from; opened again from the viewer (or Activity), where it went before. */
const backTo = (s: State): Screen => (s.screen === "viewer" || s.screen === "activity" ? s.viewerBack : s.screen);

const historySave = debounced("history", 2000, async (root) => {
  if (useStore.getState().root !== root) return;
  const history: History = { version: 1, viewed: useStore.getState().viewed };
  // Not written: kept to be tried again, and a library closing now stays open (said then).
  await api.saveHistory(root, history);
}, "What was seen");
function scheduleHistorySave() {
  const root = useStore.getState().root;
  if (root) historySave.schedule(root);
}

/** The library, written a moment after the last change: for the library it belonged to, never one opened since. */
const librarySave = debounced("library", 250, async (root) => {
  const { root: now, library } = useStore.getState();
  if (now !== root || !library) return;
  // Not written: still waiting, to be tried again, and a library closing now stays open.
  await api.saveLibrary(root, library);
}, "The library");

/** What the backend says of a file made by a version of Quire newer than this one (it is never saved over). */
const NEWER_QUIRE = "newer Quire";

/** A key pressed while the last move is still going: not done, and said (once until the move is done), not dropped without a word. */
let saidMoving = false;
function stillMoving(): false {
  if (!saidMoving) useStore.getState().toast("Still moving the last one…", "warn");
  saidMoving = true;
  return false;
}

/** One of the app's own settings, written on this computer: not when it is an open library's that changed. */
function keepHere(key: string, text: string) {
  if (!keptByApp()) return;
  try {
    localStorage.setItem(key, text);
  } catch {
    /* kept for this run only */
  }
}

function loadBoardFix(): Fix | null {
  try {
    const v = JSON.parse(localStorage.getItem("quire.boardFix") ?? "") as Fix | null;
    return v === null || (v && (v.kind === "pin" || v.kind === "tape") && ["one", "top", "all"].includes(v.where)) ? v : { kind: "pin", where: "one" };
  } catch {
    return { kind: "pin", where: "one" };
  }
}

function loadBoardPictures(): "copy" | "link" {
  try {
    return localStorage.getItem("quire.boardPictures") === "link" ? "link" : "copy";
  } catch {
    return "copy";
  }
}

function loadBurstGap(): number {
  try {
    const v = Number(localStorage.getItem("quire.burstGap") ?? BURST_GAP_S);
    return Number.isFinite(v) && v >= 0 && v <= 10 ? v : BURST_GAP_S;
  } catch {
    return BURST_GAP_S;
  }
}

function loadSeriesTogether(): boolean {
  try {
    return localStorage.getItem("quire.seriesTogether") !== "0";
  } catch {
    return true;
  }
}

function loadPageTurns(): boolean {
  try {
    return localStorage.getItem("quire.pageTurns") !== "0";
  } catch {
    return true;
  }
}

function loadFit(): FitMode {
  try {
    return localStorage.getItem("quire.fit") === "fill" ? "fill" : "fit";
  } catch {
    return "fit";
  }
}

/**
 * Opening or unlocking waits on the library's drive. One that stops answering (macOS stuck reading
 * it, as a FAT drive once was) would leave that waiting for good with no word: after 15 seconds it
 * says what is going on and what to do. Call the result when the wait is over.
 */
function driveWatch(): () => void {
  const t = setTimeout(() => {
    const s = useStore.getState();
    if (s.loading) useStore.setState({ loading: "Waiting for the drive to answer…" });
    s.toast(
      IS_MAC
        ? "The drive isn't answering: macOS is still waiting on it. If this stays, unplug the drive or restart the Mac, then check it with First Aid in Disk Utility before opening it again."
        : "The drive isn't answering: the system is still waiting on it. If this stays, unplug the drive or restart the computer, then check the drive for errors before opening it again.",
      "error",
    );
  }, 15_000);
  return () => clearTimeout(t);
}

/** The wrong passphrases or recovery codes typed on this device since the vault last opened, said as it opens again. */
export function sayWrongTries(n: number) {
  if (n > 0) useStore.getState().toast(`${n} wrong ${n === 1 ? "try" : "tries"} on this device since the last unlock`, "warn");
}

/** The library's documents in words, for saying what came back (or what couldn't be saved). */
export function docWords(names: string[]): string[] {
  const words: Record<string, string> = { tags: "your tags", "tags-before-split": "your tags", home: "the Home", scrapbook: "the scrapbook", board: "a board", snapshot: "where files were", artists: "artists", people: "people", faces: "faces", find: "Find", "find-seen": "Find", history: "what was seen", library: "the library file", versions: "versions", cache: "the cache", views: "what the screens were left showing", stats: "viewing statistics" };
  const out = names.map((n) => (/^tag(index|vectors|journal)/.test(n) ? "the tag index" : n.startsWith("plugin-") ? "plugins' settings" : (words[n.replace(/\.broken$/, "")] ?? n)));
  return [...new Set(out)];
}

/** What a vault took in as it opened, said once. */
function sayAdopted(a: import("./lib/types").VaultAdopted) {
  const back = docWords([...a.documents, ...a.restored]);
  if (!back.length && !a.pictures) return;
  const parts = [...back, ...(a.pictures ? [`${a.pictures} scrapbook picture${a.pictures === 1 ? "" : "s"} (stickers, covers, artists' icons)`] : [])];
  const aside = a.restored.length ? ` The ones made since in their place are kept aside in the vault.` : "";
  useStore.getState().toast(`Brought into the vault from before it was made: ${parts.join(", ")}.${aside}`, "ok");
}

/** Libraries whose vault is moving its files into folders now (see tidyVault). */
const tidying = new Set<string>();

/** The vault's files still all in one folder, as earlier versions kept them, moved into their folders (a job in Activity). */
async function tidyVault(root: string) {
  if (tidying.has(root)) return;
  tidying.add(root);
  try {
    if (await api.vaultUnsharded(root).catch(() => false)) await api.vaultShard(root);
  } catch (e) {
    useStore.getState().toast(`Not all of the vault's files moved into folders: ${String(e)}. The rest moves the next time it opens.`, "warn");
  } finally {
    tidying.delete(root);
  }
}

/** Libraries whose encrypted files are being or were given their fingerprints since the app started (see markVault). */
const marking = new Set<string>();

/**
 * Encrypted files the vault's index has no fingerprint for yet (made before it kept them) given one,
 * once per run of the app for a library, quietly, as a job in Activity. The computer does it, not a phone
 * or tablet; not while another vault job runs; a backend without the command just doesn't.
 */
async function markVault(root: string) {
  if (IS_MOBILE || marking.has(root)) return;
  marking.add(root);
  const vault = await api.vaultStatus(root).catch(() => null);
  // Not started now (nothing to note, or not now): the next time the library opens looks again.
  if (!vault?.unlocked || !vault.unmarked || useStore.getState().root !== root || useJobs.getState().jobs.some((j) => j.source === "Vault")) {
    marking.delete(root);
    return;
  }
  try {
    const { missing } = await api.vaultMark(vault.unmarked);
    if (missing > 0) useStore.getState().toast(`${missing.toLocaleString("en-GB")} encrypted file${missing === 1 ? " is" : "s are"} missing from the vault: see Drive health`, "warn");
  } catch {
    /* stopped, or a backend without the command: the files are read as before */
  }
}

/**
 * A library closed on a phone or tablet. iOS has no eject: what it can have is the vault's last writes
 * done, the drive let go of, and being told when it can be unplugged. While something is still at work
 * on the drive, it is left to finish. `saved`: whether everything the library had to write was.
 */
async function letGoOfDrive(saved: boolean) {
  const { runningNow } = await import("./lib/activity");
  if (runningNow()) return useStore.getState().toast("Closed, but something in Activity is still running: let it finish before unplugging the drive.", "warn");
  await api.vaultLock();
  await api.iosCloseFolder();
  if (saved) useStore.getState().toast("Everything is saved. You can unplug the drive.", "ok");
  else useStore.getState().toast("Not everything could be saved, but you can unplug the drive.", "warn");
}

/** Lock pressed once while something couldn't be saved: pressed again, the vault locks without it. */
let lockAnyway = false;

/**
 * The library let go of, once what it had to write is written (or, a vault locked anyway, couldn't
 * be): its hold on the drive released, and nothing of it left on show. `saved`: whether all of it was.
 */
function letGo(saved: boolean): Promise<void> {
  // A stale library couldn't be saved, whatever the stores say.
  saved &&= !isStale();
  closeViews();
  // A board's window shows the library's pictures, above other apps: it goes with the library.
  if (!IS_MOBILE) void import("./scrapbook/boardWindow").then((m) => m.closeBoardWindows()).catch(() => {});
  const released = api.libraryRelease().catch(() => {});
  if (IS_MOBILE) void released.then(() => letGoOfDrive(saved)).catch((e) => useStore.getState().toast(String(e), "error"));
  setCurrentRoot(null);
  lockAnyway = false;
  clearStale();
  useStore.setState({
    stale: false,
    vault: null,
    pendingRoot: null,
    // Closed while it was still being read: the start card would wait for it for good.
    loading: null,
    vaultOpen: false,
    root: null,
    library: null,
    unsorted: [],
    allItems: [],
    allLoaded: false,
    albums: [],
    albumsLoaded: false,
    viewed: {},
    immersive: false,
    queue: [],
    index: 0,
    screen: "welcome",
    undoStack: [],
    settingsOpen: false,
    importOpen: null,
    organiseOpen: false,
    trashOpen: false,
    // Every page of Settings, so none stays open over the Welcome; and nothing of the library goes on.
    driveOpen: false,
    backupOpen: false,
    pluginsOpen: false,
    modelsOpen: false,
    updatesOpen: false,
    editMode: false,
    editItems: [],
    slideshow: { ...useStore.getState().slideshow, playing: false },
  });
  // The app's own settings show again, and are the ones a change is kept in.
  void import("./lib/librarySettings").then((m) => m.leaveSettings());
  return released;
}

/**
 * The look this window starts in: a board's own window is handed its library's, as its page is
 * (else the system turning light or dark would show the board in the app's look).
 */
const [startTheme, startMode] = startLook(new URLSearchParams(location.search));

export const useStore = create<Store>((set, get) => ({
  root: null,
  library: null,
  screen: "welcome",
  activityBack: "browse",
  viewerBack: "browse",
  queue: [],
  index: 0,
  source: { kind: "unsorted" },
  shuffle: false,
  unsorted: [],
  allItems: [],
  allLoaded: false,
  allStale: false,
  albums: [],
  albumsLoaded: false,
  stale: false,
  openProblem: null,
  fitMode: loadFit(),
  pageTurns: loadPageTurns(),
  seriesTogether: loadSeriesTogether(),
  burstGap: loadBurstGap(),
  boardPictures: loadBoardPictures(),
  boardFix: loadBoardFix(),
  driveOpen: false,
  immersive: false,
  backupOpen: false,
  vaultOpen: false,
  pluginsOpen: false,
  updatesOpen: false,
  modelsOpen: false,
  zoom: { level: 0, preferredLevel: 2, focal: { x: 0.5, y: 0.5 }, pan: { px: 0, py: 0 } },
  editMode: false,
  editItems: [],
  vault: null,
  pendingRoot: null,
  needsNewPassphrase: false,
  vaultCode: null,
  viewed: {},
  navCollapsed: loadPref<{ v: boolean }>("quire.navCollapsed", { v: false }).v,
  sideCollapsed: loadPref<{ v: boolean }>("quire.sideCollapsed", { v: false }).v,
  theme: startTheme,
  themeMode: startMode,
  mode: resolveMode(startMode),
  slideshow: { playing: false, hidByShow: false, ...loadPref<{ interval: number; hideUi: boolean }>("quire.slideshow", { interval: 5, hideUi: true }) },
  browseFilters: DEFAULT_BROWSE,
  // Random order is new each time the app opens, and stays until Random is pressed again.
  browseSeed: Math.floor(Math.random() * 2 ** 31) + 1,
  infoItem: null,
  filesShow: null,
  infoAlbum: null,
  albumFilters: DEFAULT_ALBUMS,
  loading: null,
  busy: false,
  toasts: [],
  undoStack: [],
  settingsOpen: false,
  importOpen: null,
  organiseOpen: false,
  trashOpen: false,
  helpOpen: false,
  hudHidden: false,
  albumEnd: null,
  fullscreen: false,
  recentRoots: loadRecent(),
  recentKinds: loadRecentKinds(),
  lastTargetParent: null,

  set: (partial) => set(partial),

  toast(said, tone = "info", stay) {
    // A read of an encrypted file the vault refused as not its own (a picture opened, a copy made) said plainly.
    const text = readError(said);
    if (tone === "error") cue("error");
    const id = stay?.id ?? uid();
    // Said while the vault is idle, it waits to be read until the app shows again: the latest few.
    set((s) => ({ toasts: [...(isCovered() ? s.toasts.slice(-4) : s.toasts), { id, text, tone }] }));
    // Long enough to read: longer for a long one.
    whenShown(() => setTimeout(() => get().dismissToast(id), stay?.ms ?? Math.max(tone === "error" ? 6000 : 2500, text.length * 50)));
  },
  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  async openRoot(root) {
    set({ openProblem: null });
    // What the library open now still has to write goes first, so nothing lands in the new one; what
    // couldn't be written keeps it open (it would be lost with it).
    const failed = await flushAll();
    if (failed.length && get().root) {
      get().toast(`Not saved: ${docWords(failed).join(", ")}. This library stays open: open the other again to try once more.`, "error");
      return;
    }
    // Held by this copy of the app, before anything of it is read: another copy (a dev build beside
    // the released app) can't have it open meanwhile, and one with it open already says so here.
    try {
      await api.libraryClaim(root);
    } catch (e) {
      get().toast(String(e), "error");
      return;
    }
    set({ loading: "Reading library…" });
    const slow = driveWatch();
    try {
      // Its files from when the app was Media Sorter get Quire's names, before anything of it is read.
      const named = await api.libraryAdoptNames(root);
      if (named?.kept.length) {
        get().toast(`Some of this library's files from Media Sorter were left as they were, because Quire has its own by those names: ${named.kept.join(", ")}`, "warn");
      }
      setCurrentRoot(root);
      const vault = await api.vaultStatus(root).catch(() => null);
      if (vault?.exists && !vault.unlocked) {
        // Development aid: QUIRE_PASSPHRASE skips the prompt.
        const dev = await api.devPassphrase().catch(() => null);
        let unlocked = false;
        if (dev) {
          try {
            await api.vaultUnlock(root, dev);
            unlocked = true;
          } catch {
            /* fall through to the prompt */
          }
        }
        if (!unlocked) {
          // Ask for the passphrase first; unlockVault calls openRoot again.
          set({ loading: null, vault, pendingRoot: root, screen: "welcome" });
          return;
        }
      }
      set({ vault, pendingRoot: null });
      // What an earlier version left in the clear beside the vault (its tags, Home, scrapbook…),
      // taken in before anything of the library is read.
      if (vault?.exists) {
        const adopted = await api.vaultAdopt(root).catch(() => null);
        if (adopted) sayAdopted(adopted);
      }
      const library = await api.loadLibrary(root);
      set({ loading: "Scanning folder…" });
      // Where it opens: its Home, Sort, or the screen it was left on, as its Home says. Read beside the
      // rest, unless another library is open: its Home stays its own if this one doesn't open.
      const homeStore = import("./home/store");
      const readHome = () => homeStore.then(({ useHome }) => useHome.getState().load(true, root)).catch(() => null);
      const homeEarly = get().root ? null : readHome();
      // What its screens were left showing (before they show), what was seen, and what waits in Sort.
      const [, history, scanned, { REMEMBERED }] = await Promise.all([loadViews(root), api.loadHistory(root).catch(() => null), api.scanUnsorted(root, library), homeStore]);
      const unsorted = sortItems(scanned);
      const home = await (homeEarly ?? readHome());
      const last = home?.last?.screen;
      const opensOn: Screen = home?.opensOn === "sort" ? "viewer" : home?.opensOn === "last" && last && REMEMBERED.has(last) ? (last as Screen) : "home";
      const recent = [root, ...get().recentRoots.filter((r) => r !== root)];
      saveRecent(recent);
      clearStale();
      set({
        stale: false,
        root,
        library: joinRatings(library),
        viewed: history?.viewed ?? {},
        unsorted,
        queue: unsorted,
        index: 0,
        source: { kind: "unsorted" },
        shuffle: false,
        screen: opensOn,
        loading: null,
        undoStack: [],
        recentRoots: recent,
        // Straight into Sort with nowhere to file to: the targets first (the Home says so itself).
        settingsOpen: opensOn === "viewer" && library.targets.length === 0,
        browseFilters: { ...DEFAULT_BROWSE, ...view<Partial<BrowseFilters>>("browseFilters", {}) },
        albumFilters: { ...DEFAULT_ALBUMS, ...view<Partial<AlbumFilters>>("albumFilters", {}) },
        allItems: [],
        allLoaded: false,
        allStale: false,
        albums: [],
        albumsLoaded: false,
      });
      // Its settings (the theme, sounds, going online…) shown; the app's own for those it never had set.
      (await import("./lib/librarySettings")).adoptSettings();
      // A phone's library is always the drive plugged into it, and it has no recent list.
      if (!IS_MOBILE) noteDriveKind(root);
      get().toast(`${unsorted.length} unsorted items`, "ok");
      // Full scan in the background: feeds Browse and re-attaches ratings to moved files.
      void get().loadAll(true);
      if (vault?.exists) void tidyVault(root).then(() => markVault(root));
    } catch (e) {
      set({ loading: null });
      // Made by a newer Quire: nothing of it is open or touched, and the start card says so.
      if (String(e).includes(NEWER_QUIRE) && !get().root) {
        set({ openProblem: "This library was last opened with a newer Quire: update Quire to open it.", screen: "welcome" });
        setCurrentRoot(null);
        void api.libraryRelease().catch(() => {});
      } else get().toast(String(e), "error");
      // The library still open keeps its hold (the claim moved to the one that didn't open).
      const open = get().root;
      if (open && open !== root) void api.libraryClaim(open).catch(() => {});
    } finally {
      slow();
    }
  },

  async closeRoot() {
    const root = get().root;
    statsClosing();
    // An open vault closes with it, and a kept connection (Going online) ends: noted in the library
    // while it is still there to be written to.
    if (get().vault?.unlocked) useOnline.getState().disconnect();
    // Written before anything is forgotten (a rating given just now is kept, and a write still under
    // way finishes first), then let go of. What couldn't be written keeps the library open.
    const failed = await flushAll();
    if (get().root !== root) return false;
    if (failed.length) {
      get().toast(`Not saved: ${docWords(failed).join(", ")}. The library stays open: close it again to try once more.`, "error");
      return false;
    }
    await letGo(true);
    return true;
  },

  async reopenStale() {
    const root = get().root;
    if (!root) return;
    // What waits is dropped, not written: it would only be refused.
    cancelAll();
    statsClosing();
    await letGo(false);
    if (!IS_MOBILE) await get().openRoot(root);
  },

  async rescan(quiet = false) {
    const { root, library, source } = get();
    if (!root || !library) return;
    set({ loading: "Scanning folder…" });
    const at = movesMade;
    try {
      const unsorted = sortItems(await api.scanUnsorted(root, library));
      if (get().root !== root) return;
      // Something moved while it looked: what it found is from before (the file moved would come back).
      if (movesMade !== at) return get().rescan(quiet);
      const patch: Partial<State> = { unsorted, loading: null, allStale: true, albumsLoaded: false };
      if (source.kind === "unsorted") {
        const cur = get().queue[get().index];
        const queue = get().shuffle ? shuffled(unsorted) : unsorted;
        const idx = cur ? Math.max(0, queue.findIndex((i) => i.key === cur.key)) : 0;
        Object.assign(patch, { queue, index: idx });
      }
      set(patch);
      if (!quiet) get().toast(`${unsorted.length} unsorted items`, "ok");
    } catch (e) {
      set({ loading: null });
      get().toast(String(e), "error");
    }
  },

  async saveLibrary() {
    const { root, library } = get();
    if (!root || !library) return;
    librarySave.schedule(root);
  },

  keepSettings(patch) {
    const library = get().library;
    if (!library) return;
    const kept = library.settings ?? {};
    const changed = (Object.keys(patch) as (keyof LibrarySettings)[]).some((k) => JSON.stringify(patch[k]) !== JSON.stringify(kept[k]));
    if (!changed) return;
    set({ library: { ...library, settings: { ...kept, ...patch } } });
    void get().saveLibrary();
  },

  setIndex(i) {
    const n = get().queue.length;
    if (n === 0) return set({ index: 0 });
    set({ index: ((i % n) + n) % n });
  },
  next() {
    const { queue, index, source, albumEnd, slideshow } = get();
    const cur = queue[index];
    // Albums read in the viewer stop at each one's last page ("End" shows); → again goes on to the
    // next album in the queue, and the last one's end stays (a slideshow pauses there).
    if (source.kind === "albums" && cur?.albumKey && queue[index + 1]?.albumKey !== cur.albumKey) {
      const more = index + 1 < queue.length || albumsComing();
      if (albumEnd !== cur.key) {
        set({ albumEnd: cur.key });
        if (!more && slideshow.playing) get().toggleSlideshow();
        return;
      }
      if (index + 1 < queue.length) get().setIndex(index + 1);
      else if (!more && slideshow.playing) get().toggleSlideshow();
      return;
    }
    get().setIndex(index + 1);
  },
  prev() {
    const { queue, index, source } = get();
    // An album's first page doesn't go round to its last.
    if (source.kind === "albums" && index === 0 && queue[0]?.albumKey) return;
    get().setIndex(index - 1);
  },

  toggleShuffle() {
    const { shuffle, queue, index, source, unsorted } = get();
    const cur = queue[index];
    let next: MediaItem[];
    if (shuffle) {
      const inQueue = new Set(queue.map((q) => q.key));
      next = source.kind === "unsorted" ? unsorted.filter((u) => inQueue.has(u.key)) : inOrderOf(beforeShuffle, queue);
    } else {
      beforeShuffle = queue;
      next = shuffled(queue);
    }
    const idx = cur ? Math.max(0, next.findIndex((i) => i.key === cur.key)) : 0;
    set({ shuffle: !shuffle, queue: next, index: idx });
    get().toast(!shuffle ? "Shuffle on" : "Shuffle off");
  },

  setRating(item, rating) {
    get().setRatings([item], rating);
  },

  setRatings(items, rating) {
    const { library } = get();
    if (!library || !items.length) return;
    cue("rate");
    const ratings = { ...library.ratings };
    const ids = { ...(library.ids ?? {}) };
    const prev: [string, number | undefined, Identity | undefined][] = [];
    for (const item of items) {
      const was = ratings[item.key];
      // The same again (a key held down): nothing changes, so nothing to undo or fingerprint.
      if (was === (rating ?? undefined) && (rating == null || ids[item.key])) continue;
      prev.push([item.key, was, ids[item.key]]);
      if (rating == null) {
        delete ratings[item.key];
        delete ids[item.key];
      } else {
        ratings[item.key] = rating;
        ids[item.key] = { ...identityOf(item), f: ids[item.key]?.f };
      }
    }
    if (!prev.length) return;
    set((s) => ({
      library: { ...library, ratings, ids },
      undoStack: [...s.undoStack.slice(-49), { type: "rating", prev, items }],
    }));
    get().saveLibrary();
    // Content fingerprints in the background, so a rating can follow a renamed copy too.
    if (rating != null) void fingerprintRated(items.filter((i) => !ids[i.key].f));
  },

  async moveCurrent(targetId, folder) {
    const { queue, index, seriesTogether, library, busy } = get();
    const item = queue[index];
    // An album's page stays in its album: the album moves whole, as its folder in Files.
    if (!item || item.albumKey) return;
    // Heard as the key is pressed, not once the files have moved.
    if (!busy && library?.targets.some((t) => t.id === targetId)) cue("move");
    // Kept together, a series goes as one: every picture of it in the queue, undone as one too.
    const series = seriesTogether ? seriesIndex(library?.series).get(item.key) : undefined;
    const members = series ? queue.filter((q) => series.includes(q.key)) : [];
    if (members.length < 2) return void (await get().moveItem(item, targetId, false, undefined, folder));
    const batch = uid();
    let n = 0;
    for (const m of members) if (await get().moveItem(m, targetId, true, batch, folder)) n++;
    const target = library?.targets.find((t) => t.id === targetId);
    if (n) get().toast(`→ ${target?.name ?? "moved"}: the series of ${n}`, "ok");
  },

  async trashCurrent() {
    const item = get().queue[get().index];
    if (!item) return;
    // Heard as the key is pressed, not once the files have moved.
    if (!get().busy && !isPdfPage(item)) cue("trash");
    await get().trashItem(item);
  },

  async moveItem(item, targetId, quiet = false, batch, folder) {
    if (pdfPageStays(item)) return false;
    const { root, library, busy } = get();
    const target = library?.targets.find((t) => t.id === targetId);
    if (!root || !library || !target) return false;
    if (busy) return stillMoving();
    // Into a bucket, a folder of yours in one, or a target inside one: filed under the year and day
    // it went in, in that folder. A target outside every bucket takes it as it is.
    const bucket = bucketOf(target, library.targets);
    const base = bucket && folder && within(folder, target.path) ? folder : target.path;
    // There already (anywhere in the target, or in the folder chosen): it stays in the folder it was filed in.
    if (bucket && (base !== target.path ? ownFolderOf(item.dir, bucket.path) === base : inTarget(item, target, library.targets))) return true;
    const name = base === target.path ? target.name : [target.name, ...base.slice(target.path.length + 1).split("/")].join(" › ");
    set({ busy: true });
    try {
      const dest = bucket ? await roomIn(root, filedFolder(base, new Date()), item.files.length) : target.path;
      if (get().root !== root) return false;
      const res = await api.moveItem(root, item, dest);
      // Another library opened meanwhile: this one finds the file where it is now when it opens again.
      if (get().root !== root) return false;
      // The target it is in now: the deepest one holding it (a folder of yours may have a key of its own).
      applyMove(res.moved, item, { ...res.item, targetId: targetFor(res.item.key, library.targets)?.id ?? targetId }, `Moved to ${name}`, false, batch);
      if (!quiet) get().toast(`→ ${name}`, "ok");
      return true;
    } catch (e) {
      get().toast(String(e), "error");
      return false;
    } finally {
      set({ busy: false });
    }
  },

  async trashItem(item, quiet = false, batch) {
    if (pdfPageStays(item)) return false;
    const { root, library, busy } = get();
    if (!root || !library) return false;
    if (busy) return stillMoving();
    set({ busy: true });
    try {
      const res = await api.trashItem(root, library, item);
      if (get().root !== root) return false;
      applyMove(res.moved, item, res.item, "Deleted", true, batch);
      set({ albumsLoaded: false });
      if (!quiet) get().toast("Moved to trash", "warn");
      return true;
    } catch (e) {
      get().toast(String(e), "error");
      return false;
    } finally {
      set({ busy: false });
    }
  },

  async loadAll(force = false) {
    const { root, library, allLoaded, allStale, allItems } = get();
    if (!root || !library) return [];
    if (allLoaded && !allStale && !force) return allItems;
    set({ loading: "Scanning folder…" });
    const at = movesMade;
    try {
      const items = sortItems(await api.scanAll(root, library, true));
      // Another library opened while this one was scanned: its files aren't this one's.
      if (get().root !== root) return allItems;
      // Something moved while it looked: what it found is from before (the file moved would come back).
      if (movesMade !== at) return get().loadAll(true);
      set({ allItems: items, allLoaded: true, allStale: false, loading: null });
      // A backend that can't say what it couldn't read says nothing.
      const unread = await Promise.resolve()
        .then(() => api.scanUnread(root))
        .then((u) => (Array.isArray(u) ? u : []), () => []);
      void get().reconcileKeys(items, unread);
      return items;
    } catch (e) {
      set({ loading: null });
      get().toast(String(e), "error");
      return allItems;
    }
  },

  openDupes() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "dupes", settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openAlbums() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "albums", settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  async loadAlbums(force = false) {
    const { root, library, albumsLoaded, albums } = get();
    if (!root || !library) return [];
    if (albumsLoaded && !force) return albums;
    try {
      if (library.autoDecodeAlbumNames) {
        const plan = await api.albumRenamePlan(root, library);
        if (plan.length) await get().applyAlbumRenames(plan);
      }
      const list = await api.scanAlbums(root, get().library ?? library);
      if (get().root !== root) return albums;
      set({ albums: list, albumsLoaded: true });
      return list;
    } catch (e) {
      get().toast(String(e), "error");
      return albums;
    }
  },

  addAlbumRoot(absPath) {
    const { root, library } = get();
    if (!root || !library) return;
    const path = storedPath(root, absPath);
    if (library.albumRoots.includes(path)) return;
    set({ library: { ...library, albumRoots: [...library.albumRoots, path] }, albumsLoaded: false });
    get().saveLibrary();
    void get().rescan(true);
  },

  removeAlbumRoot(path) {
    const { library } = get();
    if (!library) return;
    set({ library: { ...library, albumRoots: library.albumRoots.filter((p) => p !== path) }, albumsLoaded: false });
    get().saveLibrary();
    void get().rescan(true);
  },


  async openAlbum(album, at) {
    const { root } = get();
    if (!root) return;
    const viewerBack = backTo(get());
    try {
      const items = await albumPages(root, album);
      set({ screen: "viewer", queue: items, index: Math.max(0, at ? items.findIndex((i) => i.key === at) : 0), source: { kind: "albums" }, shuffle: false, viewerBack });
    } catch (e) {
      get().toast(String(e), "error");
    }
  },

  async switchTranslation() {
    const { root, library, queue, index } = get();
    const cur = queue[index];
    if (!root || !cur?.albumKey) return;
    const links = library?.albumTranslations ?? {};
    const otherKey = links[cur.albumKey] ?? Object.keys(links).find((k) => links[k] === cur.albumKey);
    if (!otherKey) return;
    const albums = get().albums.length ? get().albums : await get().loadAlbums();
    const other = albums.find((a) => a.key === otherKey);
    if (!other) {
      get().toast("The other version of this album is gone", "warn");
      return;
    }
    try {
      const items = await albumPages(root, other);
      if (!items.length) return get().toast(`${other.name} is empty`, "warn");
      // Only this album's pages are swapped (a slideshow's other albums stay), at the same page: by
      // its number, else its place. The queue as it is now: it may have changed while the pages were read.
      const now = get().queue;
      const at = now.findIndex((q) => q.key === cur.key);
      if (at < 0) return;
      const [first, last] = albumRun(now, at);
      const run = now.slice(first, last + 1);
      set({ queue: [...now.slice(0, first), ...items, ...now.slice(last + 1)], index: first + (samePages(run, items).get(at - first) ?? 0) });
    } catch (e) {
      get().toast(String(e), "error");
    }
  },

  async albumRenamePlan() {
    const { root, library } = get();
    if (!root || !library) return [];
    try {
      return await api.albumRenamePlan(root, library);
    } catch (e) {
      get().toast(String(e), "error");
      return [];
    }
  },

  async applyAlbumRenames(plan) {
    const { root } = get();
    if (!root || plan.length === 0) return 0;
    try {
      const done = await api.albumRenameApply(plan);
      if (get().root !== root) return done.length;
      set({ albumsLoaded: false, allStale: true });
      // The albums and everything kept below them.
      followMoves(done.map((r) => [r.fromKey, r.toKey] as MovePair), false, true);
      if (done.length) get().toast(`Renamed ${done.length} album folder${done.length === 1 ? "" : "s"}`, "ok");
      return done.length;
    } catch (e) {
      get().toast(String(e), "error");
      return 0;
    }
  },

  setAutoDecodeAlbumNames(on) {
    const { library } = get();
    if (!library) return;
    set({ library: { ...library, autoDecodeAlbumNames: on }, albumsLoaded: false });
    get().saveLibrary();
  },

  async openAlbums_Slideshow(albums) {
    const { root } = get();
    if (!root || albums.length === 0) return;
    const viewerBack = backTo(get());
    albumsAhead = null;
    set({ loading: "Reading albums…" });
    // The first album with pages opens and plays; the rest are read one at a time as the slideshow
    // comes to them (readAhead), never all at once.
    const rest = albums.slice();
    let items: MediaItem[] = [];
    let first: Album | undefined;
    while (!items.length && (first = rest.shift())) {
      const album = first;
      items = await albumPages(root, album).catch((e) => {
        get().toast(`${album.name} couldn't be read, so it is left out: ${e}`, "warn");
        return [];
      });
      if (get().root !== root) return set({ loading: null });
    }
    set({ loading: null });
    if (!items.length || !first) return get().toast("Nothing to show in these albums", "warn");
    set({ screen: "viewer", queue: items, index: 0, source: { kind: "albums" }, shuffle: false, viewerBack });
    if (rest.length) albumsAhead = { root, albums: rest, after: originalOf(first.key) };
    if (!get().slideshow.playing) get().toggleSlideshow();
    void readAhead();
  },

  setAlbumRatingByKey(album, rating) {
    const { library } = get();
    if (!library) return;
    cue("rate");
    // One rating for an album and its translated version, kept on the original.
    const key = originalOf(album);
    const albumRatings = { ...library.albumRatings };
    const translation = library.albumTranslations?.[key];
    const touched = translation ? [key, translation] : [key];
    // The same again (a key held down): nothing to undo.
    if (albumRatings[key] === (rating ?? undefined) && (!translation || albumRatings[translation] == null)) return;
    const prev = touched.map((k) => [k, albumRatings[k]] as [string, number | undefined]);
    if (translation) delete albumRatings[translation];
    if (rating == null) delete albumRatings[key];
    else albumRatings[key] = rating;
    set((s) => ({ library: { ...library, albumRatings }, undoStack: [...s.undoStack.slice(-49), { type: "albumRating", prev }] }));
    get().saveLibrary();
  },

  setTranslation(key, translation): Promise<void> {
    const lib = get().library;
    if (!lib) return Promise.resolve();
    const was = lib.albumTranslations?.[key];
    const albumTranslations = { ...(lib.albumTranslations ?? {}) };
    if (translation) albumTranslations[key] = translation;
    else delete albumTranslations[key];
    // Unlinked, a translated version keeps a copy of what the two had; linked, its own join its original's.
    const albumRatings = { ...lib.albumRatings };
    if (was && was !== translation && albumRatings[key] != null) albumRatings[was] = albumRatings[key];
    set({ library: joinRatings({ ...lib, albumTranslations, albumRatings }) });
    void get().saveLibrary();
    if (!was || was === translation) return Promise.resolve();
    // Of this library only: another opened meanwhile has its own tags and artists.
    const root = get().root;
    return Promise.all([
      import("./tagsStore").then(({ useTags }) => (get().root === root ? useTags.getState().splitVersion(key, was) : undefined)),
      import("./artistsStore").then(({ useArtists }) => (get().root === root ? useArtists.getState().splitVersion(key, was) : undefined)),
    ]).then(() => undefined);
  },

  addSources(entries) {
    const lib = get().library;
    if (!lib || !entries.length) return;
    const byKey = new Map(get().allItems.map((i) => [i.key, i]));
    const ids = { ...(lib.ids ?? {}) };
    for (const [k] of entries) {
      const it = byKey.get(k);
      if (it && !ids[k]) ids[k] = identityOf(it);
    }
    // A work that came in as an album says its language: the album's, unless it has one already.
    const albumLanguages = { ...(lib.albumLanguages ?? {}) };
    for (const [k, src] of entries) {
      const root = src.language ? lib.albumRoots.map((r) => r.replace(/\/+$/, "")).find((r) => k.startsWith(`${r}/`)) : undefined;
      const rest = root ? k.slice(root.length + 1) : "";
      if (root && rest.includes("/")) albumLanguages[`${root}/${rest.slice(0, rest.indexOf("/"))}`] ??= src.language!;
    }
    // A picture from another work already: this one is the same work posted elsewhere, kept beside it.
    const sources = { ...(lib.sources ?? {}) };
    for (const [k, src] of entries) sources[k] = withSource(sources[k], src);
    set({ library: { ...lib, ids, sources, albumLanguages } });
    get().saveLibrary();
    // Their platform's tags linked to yours come with them.
    void import("./tagsStore").then(({ useTags }) => useTags.getState().applySources(entries));
  },

  relocatePaths(pairs) {
    const { root } = get();
    if (!root || !pairs.length) return;
    // Moved under a scan still looking (one outside the library too, which follows no key).
    movesMade++;
    // Paths are matched with `/` between their parts, whatever the backend gave (Windows gives `\`).
    const rel = (abs: string) => keyAt(root, abs);
    // An item under an old path (the file itself, or a folder above it) gets the new one.
    const moved = (p: string): string | null => {
      const q = slashed(p);
      for (const [from, to] of pairs) {
        const f = slashed(from).replace(/\/+$/, "");
        if (q === f) return to;
        if (q.startsWith(`${f}/`)) return to.replace(/[/\\]+$/, "") + p.slice(f.length);
      }
      return null;
    };
    const base = slashed(root).replace(/\/+$/, "");
    const inside = (p: string) => slashed(p).startsWith(`${base}/`);
    // A sort target outside the library whose folder (or a folder above it) moved points at its new
    // place; one inside it follows below, with everything else kept by its path.
    const lib = get().library;
    const targets = lib?.targets.map((t) => {
      const to = moved(t.path);
      return to ? { ...t, path: to } : t;
    });
    const targetsMoved = !!lib && targets!.some((t, i) => t !== lib.targets[i]);
    // Where things are after the move, to say what is in which target, and what the Sort queue
    // leaves out (anything in a target, the trash or an album folder) before and after.
    const after = (path: string) => (path.startsWith("/") ? path : (() => { const to = moved(`${base}/${path}`); return to && inside(to) ? rel(to) : path; })());
    const targetsAfter = (targets ?? []).map((t) => ({ ...t, path: after(t.path) }));
    const rootsBefore = (lib?.albumRoots ?? []).map((r) => fromRoot(root, r));
    const rootsAfter = rootsBefore.map(after);
    const sortedBefore = (key: string) => !!lib && (!!targetFor(key, lib.targets) || within(key, lib.trashDir) || rootsBefore.some((r) => within(key, r)));
    const sortedAfter = (key: string) => !!lib && (!!targetFor(key, targetsAfter) || within(key, after(lib.trashDir)) || rootsAfter.some((r) => within(key, r)));
    const fix = (it: MediaItem): MediaItem => {
      const primary = moved(it.primary);
      if (!primary) return it;
      const key = rel(primary);
      // In the target that holds it now (moved in Files into a bucket, say, or out of one).
      const targetId = lib && inside(primary) ? targetFor(key, targetsAfter)?.id : it.targetId;
      return { ...it, primary, key, files: it.files.map((f) => moved(f) ?? f), dir: key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "", targetId };
    };
    const keyPairs: [string, string][] = [];
    const walk = (list: MediaItem[]) => list.map((it) => { const n = fix(it); if (n !== it) keyPairs.push([it.key, n.key]); return n; });
    const allItems = walk(get().allItems);
    // Moved into a target (or the trash, an album folder): out of the Sort queue, the picture shown kept if it is still there.
    const left = (before: MediaItem[], now: MediaItem[]) => now.filter((it, i) => it === before[i] || !inside(it.primary) || !sortedAfter(it.key));
    const unsorted0 = get().unsorted;
    const unsorted = left(unsorted0, walk(unsorted0));
    const queue0 = get().queue;
    const walked = walk(queue0);
    const queue = get().source.kind === "unsorted" ? left(queue0, walked) : walked;
    const current = walked[get().index];
    const at = current ? queue.indexOf(current) : -1;
    const index = queue.length === 0 ? 0 : at >= 0 ? at : Math.min(get().index, queue.length - 1);
    // Undo can't bring back from where its files no longer are: steps whose files moved since are let go.
    const undoStack = get().undoStack.filter((e) =>
      e.type === "move" ? !e.moves.some(([, to]) => moved(to) != null) : e.type === "files" ? !e.moves.some((m) => moved(m.to) != null) : e.type === "albumRating" ? !e.prev.some(([k]) => moved(k.startsWith("/") ? k : `${base}/${k}`) != null) : !e.items.some((i) => moved(i.primary) != null),
    );
    set({ queue, index, allItems, unsorted, undoStack, infoItem: get().infoItem ? fix(get().infoItem!) : null, albumsLoaded: false, ...(targetsMoved ? { library: { ...lib!, targets: targets! } } : {}) });
    if (targetsMoved) void get().saveLibrary();
    // Files and whole folders: what is kept by key goes with them, whether loaded or not.
    followMoves(pairs.filter(([from, to]) => inside(from) && inside(to)).map(([from, to]) => [rel(from), rel(to)] as MovePair), false, true);
    // Moved out of a target to where Sort looks: found by a scan (what was in a folder needn't be
    // loaded), begun after the move is followed so it isn't taken for one from before it.
    if (pairs.some(([from, to]) => inside(from) && inside(to) && sortedBefore(rel(from)) && !sortedAfter(rel(to)))) void get().rescan(true);
  },

  recordView(item) {
    const { root } = get();
    if (!root) return;
    const viewed = { ...get().viewed, [item.key]: Date.now() };
    set({ viewed });
    scheduleHistorySave();
  },

  reshuffleBrowse() {
    set({ browseSeed: Math.floor(Math.random() * 2 ** 31) + 1 });
  },

  async surprise() {
    const all = await get().loadAll();
    if (all.length === 0) {
      get().toast("Nothing to show yet", "warn");
      return;
    }
    const { viewed } = get();
    const now = Date.now();
    // Never viewed counts like a month untouched; recently viewed is unlikely but possible.
    const weights = all.map((i) => {
      const t = viewed[i.key];
      return t ? Math.min(30, Math.max(1, (now - t) / 86_400_000)) : 30;
    });
    let r = Math.random() * weights.reduce((a, b) => a + b, 0);
    let pick = all.length - 1;
    for (let k = 0; k < weights.length; k++) {
      r -= weights[k];
      if (r <= 0) {
        pick = k;
        break;
      }
    }
    const rest = shuffled(all.filter((_, k) => k !== pick));
    // Shuffle off later: everything in name order (there was no order before this one).
    beforeShuffle = null;
    set({ screen: "viewer", queue: [all[pick], ...rest], index: 0, source: { kind: "browse" }, shuffle: true, settingsOpen: false, trashOpen: false, viewerBack: backTo(get()) });
    get().toast("Surprise!", "ok");
  },

  async refreshVault() {
    const root = get().root ?? get().pendingRoot;
    if (!root) return;
    const vault = await api.vaultStatus(root).catch(() => null);
    set({ vault });
  },

  async unlockVault(secret, recovery) {
    const root = get().pendingRoot ?? get().root;
    if (!root) return false;
    const slow = driveWatch();
    let wrong: number;
    try {
      wrong = recovery ? await api.vaultUnlockRecovery(root, secret) : await api.vaultUnlock(root, secret);
    } catch (e) {
      slow();
      get().toast(String(e), "error");
      return false;
    }
    slow();
    sayWrongTries(wrong);
    set({ pendingRoot: null, needsNewPassphrase: recovery });
    await get().openRoot(root);
    if (recovery) set({ vaultOpen: true });
    return true;
  },

  async unlockVaultQuick() {
    const root = get().pendingRoot ?? get().root;
    if (!root) return false;
    const slow = driveWatch();
    let wrong: number;
    try {
      wrong = await api.vaultUnlockQuick(root);
    } catch (e) {
      slow();
      get().toast(String(e), "error");
      return false;
    }
    slow();
    sayWrongTries(wrong);
    set({ pendingRoot: null, needsNewPassphrase: false });
    await get().openRoot(root);
    return true;
  },

  async lockVault() {
    // What is on show noted, and a kept connection (Going online) ended, in the library while it is
    // still there to keep that: the subscriber below would only hear of the lock once it is gone.
    statsClosing();
    useOnline.getState().disconnect();
    // What is still waiting to be saved goes into the vault first: once it is locked, nothing of the
    // library is written beside it (the backend refuses).
    const failed = await flushAll();
    if (failed.length && !lockAnyway) {
      lockAnyway = true;
      get().toast(`Not locked yet: ${docWords(failed).join(", ")} couldn't be saved. Lock again to lock without ${failed.length === 1 ? "it" : "them"}.`, "error");
      return;
    }
    await api.vaultLock().catch(() => {});
    // Locked anyway, as asked a second time: what couldn't be saved can't be now, and is let go (said).
    cancelAll();
    if (failed.length) get().toast(`Vault locked. Not saved: ${docWords(failed).join(", ")}`, "warn");
    else get().toast("Vault locked");
    await letGo(!failed.length);
  },

  setZoom(z) {
    set({ zoom: { ...get().zoom, ...z } });
  },

  cycleZoom() {
    const z = get().zoom;
    const next = z.level === 0 ? 1 : z.level === 1 ? 2 : 0;
    set({ zoom: { ...z, level: next, preferredLevel: next || z.preferredLevel, pan: { px: 0, py: 0 }, focal: { x: 0.5, y: 0.5 } } });
    get().toast(next === 0 ? "Fit" : `${next * 100}%`);
  },

  openEdit(items) {
    if (!items.length || items.some(pdfPageStays)) return;
    useEdit.getState().reset();
    const st = get();
    if (st.screen !== "viewer" || !st.queue.some((q) => q.key === items[0].key)) {
      // From a list screen: view the selection, first item up front.
      set({ screen: "viewer", queue: items, index: 0, source: { kind: "browse" }, shuffle: false, viewerBack: backTo(st) });
    } else {
      set({ index: st.queue.findIndex((q) => q.key === items[0].key) });
    }
    set({ editMode: true, editItems: items, hudHidden: false, immersive: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  leaveEdit() {
    useEdit.getState().reset();
    set({ editMode: false, editItems: [] });
  },

  absorbEdit(item, made, replace) {
    const s = get();
    const lib = s.library!;
    const ratings = { ...lib.ratings };
    const ids = { ...(lib.ids ?? {}) };
    // Taking its place under another name, its rating goes with it; under the same name (Overwrite,
    // a Revert, a plugin's replace) it stays where it is.
    if (replace && made.key !== item.key && item.key in ratings) {
      ratings[made.key] = ratings[item.key];
      delete ratings[item.key];
    }
    // What identifies it is the new file's now (its fingerprint made again), whatever its name.
    if (replace && ids[item.key]) {
      delete ids[item.key];
      ids[made.key] = { ...identityOf(made), f: undefined };
    }
    // Queue: replace in place, or insert the copy right after the original.
    const qi = s.queue.findIndex((q) => q.key === item.key);
    const queue = s.queue.slice();
    if (qi >= 0) {
      if (replace) queue[qi] = made;
      else queue.splice(qi + 1, 0, made);
    }
    const drop = (list: MediaItem[]) => (replace ? list.filter((i) => i.key !== item.key) : list);
    set({
      library: { ...lib, ratings, ids },
      queue,
      index: replace ? s.index : Math.min(s.index, queue.length - 1),
      unsorted: !item.targetId && !item.albumKey ? withSorted(drop(s.unsorted), made) : drop(s.unsorted),
      allItems: withSorted(drop(s.allItems), made),
      ...(replace ? { undoStack: undoFollows(s.undoStack, item, made) } : {}),
    });
    get().saveLibrary();
    if (replace) followMoves([[item.key, made.key]], true, true);
  },

  async revertItem(item, quiet = false) {
    const { root, library } = get();
    if (!root || !library) return false;
    try {
      const r = await api.versionRevert(root, library, item);
      if (get().root !== root) return false;
      const at = get().queue.findIndex((q) => q.key === item.key);
      get().absorbEdit(item, r.item, true);
      set({ undoStack: [...get().undoStack.slice(-49), { type: "move", label: `Back to ${r.item.name}`, moves: r.moves, original: r.item, item, index: at >= 0 ? at : get().index, fromKey: item.key, toKey: r.item.key }] });
      if (quiet) return true;
      void import("./versionsStore").then(({ useVersions }) => useVersions.getState().load(true));
      get().toast(`Back to ${r.item.name}; ⌘Z undoes it`, "ok");
      return true;
    } catch (e) {
      if (!quiet) get().toast(`Couldn't revert ${item.name}: ${e}`, "error");
      return false;
    }
  },

  async applyEdit(items, op, replace, onProgress) {
    const { root } = get();
    if (!root) return [];
    const results: MediaItem[] = [];
    // In Activity too: a video edit can take minutes. The bar moves within an item as it goes.
    // Pause and Stop reach ffmpeg mid-edit (suspended, or ended) and hold or end the batch between items.
    const backend = `edit-${Date.now()}`;
    const { job, gate } = steppedJob({
      title: items.length === 1 ? `Editing ${items[0].name}` : `Editing ${items.length} items`,
      source: "Edit",
      total: items.length,
      ...(items.some((i) => i.kind === "video") ? childPause() : {}),
      onPause: (on) => void invoke("job_pause", { id: backend, on }).catch(() => {}),
      onStop: () => void invoke("job_stop", { id: backend }).catch(() => {}),
    });
    try {
      for (let k = 0; k < items.length; k++) {
        if (!(await gate.pass())) break;
        const item = items[k];
        const library = get().library;
        // Another library opened: the rest aren't its pictures, nor is one just made.
        if (get().root !== root || !library) break;
        job.update({ done: k, detail: `${k + 1} of ${items.length}: ${item.name}`, items: [{ key: item.key, name: item.name }] });
        try {
          const r = await api.editApply(
            root,
            library,
            item,
            op,
            replace,
            (f) => {
              onProgress(k, items.length, f);
              job.update({ done: k + f });
            },
            backend,
          );
          if (get().root !== root) break;
          get().absorbEdit(item, r.item, replace);
          results.push(r.item);
          void import("./versionsStore").then(({ useVersions }) => useVersions.getState().load(true));
        } catch (e) {
          if (!gate.stopped) get().toast(`${item.name}: ${e}`, "error");
        }
      }
    } finally {
      job.finish();
    }
    onProgress(items.length, items.length, 1);
    return results;
  },

  openFiles() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "files", settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  showInFiles(path) {
    get().openFiles();
    set({ filesShow: path.replace(/(\.pdf)#\d+$/i, "$1") });
  },

  openTags() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "tags", hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
    void get().loadAll();
  },

  openScrapbook() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "scrapbook", hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
    void get().loadAll();
  },

  openPeople() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "people", hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openHome() {
    if (!get().root) return;
    if (get().editMode) get().leaveEdit();
    set({ screen: "home", settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openArtists(id) {
    if (get().editMode) get().leaveEdit();
    set({ screen: "artists", hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
    void import("./artistsStore").then(({ useArtists }) => id !== undefined && useArtists.getState().setOpen(id));
  },

  openFind() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "find", hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openActivity() {
    const from = get().screen;
    if (from === "activity") return;
    if (get().editMode) get().leaveEdit();
    set({ screen: "activity", activityBack: from, hudHidden: false, immersive: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  closeActivity() {
    // Straight back: the screen's lists and the viewer's queue are still in the store.
    set({ screen: get().activityBack === "activity" ? "browse" : get().activityBack });
  },

  setLibraryField(patch) {
    const { library } = get();
    if (!library) return;
    set({ library: { ...library, ...patch } });
    get().saveLibrary();
  },

  toggleSlideshow() {
    const cur = get().slideshow;
    const playing = !cur.playing;
    if (playing) {
      // Hide the HUD for the show (like H), and remember whether we were the ones who hid it.
      const hidByShow = cur.hideUi && !get().hudHidden;
      if (hidByShow) set({ hudHidden: true });
      // Info doesn't stand over a slideshow.
      set({ slideshow: { ...cur, playing, hidByShow }, infoItem: null, infoAlbum: null });
      get().toast(`Slideshow: ${cur.interval}s per image. ${IS_MOBILE ? "Tap the picture for the controls, hold Play for the speed" : "Enter pauses, H shows the controls"}`);
    } else {
      if (cur.hidByShow && get().hudHidden && !get().immersive) set({ hudHidden: false });
      set({ slideshow: { ...cur, playing, hidByShow: false } });
      get().toast("Slideshow paused");
    }
  },

  setSlideshowInterval(seconds) {
    const slideshow = { ...get().slideshow, interval: seconds };
    set({ slideshow });
    keepHere("quire.slideshow", JSON.stringify({ interval: seconds, hideUi: slideshow.hideUi }));
    settingChanged({ slideshow: { interval: seconds, hideUi: slideshow.hideUi } });
  },

  setSlideshowHideUi(on) {
    const slideshow = { ...get().slideshow, hideUi: on };
    set({ slideshow });
    keepHere("quire.slideshow", JSON.stringify({ interval: slideshow.interval, hideUi: on }));
    settingChanged({ slideshow: { interval: slideshow.interval, hideUi: on } });
  },

  setTheme(id) {
    const mode = applyLook(id, get().themeMode);
    set({ theme: id, mode });
    if (keptByApp()) keepLook(id, get().themeMode);
    settingChanged({ theme: id });
  },

  setThemeMode(themeMode) {
    const mode = applyLook(get().theme, themeMode);
    set({ themeMode, mode });
    if (keptByApp()) keepLook(get().theme, themeMode);
    settingChanged({ mode: themeMode });
  },

  toggleNav() {
    const navCollapsed = !get().navCollapsed;
    set({ navCollapsed });
    savePref("quire.navCollapsed", { v: navCollapsed });
  },

  toggleSide() {
    const sideCollapsed = !get().sideCollapsed;
    set({ sideCollapsed });
    savePref("quire.sideCollapsed", { v: sideCollapsed });
  },

  toggleChrome() {
    const { navCollapsed, sideCollapsed } = get();
    const hide = !(navCollapsed && sideCollapsed);
    set({ navCollapsed: hide, sideCollapsed: hide });
    savePref("quire.navCollapsed", { v: hide });
    savePref("quire.sideCollapsed", { v: hide });
  },

  async reconcileKeys(items, unread = []) {
    // One at a time: a second look (Browse opened while the first ran) starts once the first is done,
    // from what it left.
    const run = reconciling.then(() => reconcileNow(items, unread));
    reconciling = run.catch(() => {});
    try {
      await run;
    } catch (e) {
      get().toast(`Couldn't look for files moved outside the app: ${String(e)}`, "error");
    }
  },

  setBrowseFilters(patch) {
    const browseFilters = { ...get().browseFilters, ...patch };
    set({ browseFilters });
    setView("browseFilters", browseFilters);
  },

  setAlbumFilters(patch) {
    const albumFilters = { ...get().albumFilters, ...patch };
    set({ albumFilters });
    setView("albumFilters", albumFilters);
  },

  toggleImmersive() {
    const immersive = !get().immersive;
    // Immersive is the picture alone: Info closes.
    set({ immersive, hudHidden: immersive, ...(immersive ? { infoItem: null, infoAlbum: null } : {}) });
    if (immersive) get().toast("Immersive mode. Press C to leave");
  },

  toggleHud() {
    const hudHidden = !get().hudHidden;
    // Showing the HUD also leaves immersive mode; hiding it alone keeps the theme background.
    set({ hudHidden, immersive: hudHidden ? get().immersive : false });
  },

  setPageTurns(on) {
    keepHere("quire.pageTurns", on ? "1" : "0");
    set({ pageTurns: on });
    settingChanged({ pageTurns: on });
  },

  setSeriesTogether(on) {
    keepHere("quire.seriesTogether", on ? "1" : "0");
    set({ seriesTogether: on });
    settingChanged({ seriesTogether: on });
  },

  setBurstGap(seconds) {
    keepHere("quire.burstGap", String(seconds));
    set({ burstGap: seconds });
    settingChanged({ burstGap: seconds });
  },

  setBoardPictures(v) {
    keepHere("quire.boardPictures", v);
    set({ boardPictures: v });
    settingChanged({ boardPictures: v });
  },

  setBoardFix(v) {
    keepHere("quire.boardFix", JSON.stringify(v));
    set({ boardFix: v });
    settingChanged({ boardFix: v });
  },

  makeSeries(keys) {
    const { library, queue, index, seriesTogether } = get();
    if (!library || keys.length < 2) return;
    const series = joined(library.series ?? [], keys);
    set({ library: { ...library, series } });
    get().saveLibrary();
    // Together, the rest of it follows the picture on show in the viewer.
    const cur = queue[index];
    const made = series[series.length - 1];
    if (!seriesTogether || !cur || !made.includes(cur.key)) return;
    const members = new Set(made);
    const rest = queue.filter((q) => !members.has(q.key) || q.key === cur.key);
    const after = made.filter((k) => k !== cur.key).flatMap((k) => queue.filter((q) => q.key === k));
    const at = rest.indexOf(cur);
    set({ queue: [...rest.slice(0, at + 1), ...after, ...rest.slice(at + 1)], index: at });
  },

  orderSeries(keys) {
    const { library, queue, index } = get();
    if (!library?.series?.length) return;
    const series = ordered(library.series, keys);
    if (series.every((s, i) => s === library.series![i])) return;
    // In the viewer, its pictures take the new order where they stand; the one on show stays on show.
    const cur = queue[index];
    const spots = queue.flatMap((q, i) => (keys.includes(q.key) ? [i] : []));
    const inOrder = keys.flatMap((k) => queue.filter((q) => q.key === k));
    const next = queue.slice();
    spots.forEach((at, i) => (next[at] = inOrder[i]));
    set({ library: { ...library, series }, queue: next, index: cur ? Math.max(0, next.indexOf(cur)) : index });
    get().saveLibrary();
  },

  leaveSeries(keys) {
    const { library } = get();
    if (!library?.series?.length) return;
    set({ library: { ...library, series: without(library.series, keys) } });
    get().saveLibrary();
  },

  notSeries(key, others) {
    const { library } = get();
    if (!library || !others.length) return;
    const seriesNot = [...new Set([...(library.seriesNot ?? []), ...others.map((o) => pairKey(key, o))])];
    set({ library: { ...library, seriesNot } });
    get().saveLibrary();
  },

  async chooseFromBurst(burst, keep) {
    const { library, allItems, queue } = get();
    if (!library || !keep.length) return;
    const byKey = new Map([...allItems, ...queue].map((i) => [i.key, i]));
    const gone = burst.filter((k) => !keep.includes(k)).map((k) => byKey.get(k)).filter((i): i is MediaItem => !!i);
    // Marked first: what was kept isn't offered again even if a trashing below fails.
    set({ library: { ...library, burstsDone: [...new Set([...(library.burstsDone ?? []), ...keep])] } });
    get().saveLibrary();
    const batch = uid();
    let n = 0;
    for (const item of gone) if (await get().trashItem(item, true, batch)) n++;
    if (n) cue("trash");
    get().toast(n ? `Kept ${keep.length}, ${n} to the trash (⌘Z brings ${n === 1 ? "it" : "them"} back)` : `Kept ${keep.length}`, n ? "warn" : "ok");
  },

  keepBurstAsSeries(burst) {
    get().makeSeries(burst);
    get().notABurst(burst);
  },

  notABurst(burst) {
    const { library } = get();
    if (!library || !burst.length) return;
    set({ library: { ...library, burstsDone: [...new Set([...(library.burstsDone ?? []), ...burst])] } });
    get().saveLibrary();
  },

  toggleFit() {
    const fitMode: FitMode = get().fitMode === "fit" ? "fill" : "fit";
    get().setFitMode(fitMode);
    get().toast(fitMode === "fit" ? "Fit: whole image visible" : "Fill: edge to edge, may crop");
  },

  setFitMode(fitMode) {
    keepHere("quire.fit", fitMode);
    set({ fitMode });
    settingChanged({ fit: fitMode });
  },

  async undo() {
    const top = get().undoStack[get().undoStack.length - 1];
    const root = get().root;
    if (!top || !get().library || get().busy) return;
    set({ busy: true });
    try {
      // Several moved as one (a series) come back as one.
      const batch = top.type === "move" ? top.batch : undefined;
      let n = 0;
      do {
        undoing = get().undoStack[get().undoStack.length - 1];
        await undoTop();
        n++;
      } while (batch && get().root === root && isBatch(get().undoStack[get().undoStack.length - 1], batch));
      if (top.type === "move") get().toast(`Undid: ${top.label}${n > 1 ? ` (${n} pictures)` : ""}`, "ok");
      if (top.type === "files") get().toast(`Undid: ${top.label}`, "ok");
    } catch (e) {
      // Off the list: one step that can't be undone mustn't stand in front of every one before it.
      const failed = undoing;
      set({ undoStack: get().undoStack.filter((x) => x !== failed) });
      const what = failed?.type === "move" ? `"${failed.label}" (${failed.item.name})` : failed?.type === "files" ? `"${failed.label}"` : "the rating";
      get().toast(`Couldn't undo ${what}: ${e}. It is off the undo list; its files are where they are now.`, "error");
    } finally {
      set({ busy: false });
    }
  },

  async addBucket(name) {
    const { root, library } = get();
    const path = folderName(name);
    if (!root || !library || !path) return null;
    if (isFilingName(path)) {
      get().toast(`"${path}" reads as one of the year or day folders filing makes: name the bucket something else`, "warn");
      return null;
    }
    const had = library.targets.find((t) => t.path === path);
    if (had) {
      if (!had.bucket) get().updateTarget(had.id, { bucket: true });
      return { ...had, bucket: true };
    }
    await api.fsMkdir(root, root, path);
    const target: Target = { id: uid(), name: path, path, hotkey: suggestHotkey(path, library.targets.map((t) => t.hotkey)), bucket: true };
    set({ library: { ...library, targets: [...library.targets, target] } });
    await get().saveLibrary();
    return target;
  },

  addTarget(absPath) {
    const { root, library } = get();
    if (!root || !library) return;
    const path = storedPath(root, absPath);
    if (library.targets.some((t) => t.path === path)) {
      get().toast("That folder is already a target", "warn");
      return;
    }
    const name = basename(absPath) || absPath;
    const target: Target = {
      id: uid(),
      name,
      path,
      hotkey: suggestHotkey(name, library.targets.map((t) => t.hotkey)),
    };
    set({
      library: { ...library, targets: [...library.targets, target] },
      lastTargetParent: absPath.replace(/[/\\][^/\\]+$/, ""),
    });
    get().saveLibrary();
    // A target inside the root is excluded from the unsorted queue.
    if (!path.startsWith("/") && !/^[A-Za-z]:/.test(path)) void get().rescan(true);
  },

  updateTarget(id, patch) {
    const { library } = get();
    if (!library) return;
    set({
      library: { ...library, targets: library.targets.map((t) => (t.id === id ? { ...t, ...patch } : t)) },
    });
    get().saveLibrary();
  },

  removeTarget(id) {
    const { library } = get();
    if (!library) return;
    set({ library: { ...library, targets: library.targets.filter((t) => t.id !== id) } });
    get().saveLibrary();
    void get().rescan(true);
  },

  openBrowse() {
    if (get().editMode) get().leaveEdit();
    set({ screen: "browse", settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openViewer(items, index, source) {
    set({ screen: "viewer", queue: items, index, source, shuffle: false, viewerBack: backTo(get()) });
  },

  closeViewer() {
    if (get().editMode) get().leaveEdit();
    const to = get().viewerBack;
    set({ screen: to === "viewer" || to === "welcome" ? "browse" : to, settingsOpen: false, trashOpen: false, immersive: false, hudHidden: false, slideshow: { ...get().slideshow, playing: false, hidByShow: false } });
  },

  openSortQueue() {
    const { unsorted, shuffle, seriesTogether, library, root } = get();
    const shown = shuffle ? shuffled(unsorted) : unsorted;
    const queue = seriesTogether ? together(shown, seriesIndex(library?.series)) : shown;
    set({ screen: "viewer", queue, index: sortPlace?.root === root ? placeIn(queue, sortPlace) : 0, source: { kind: "unsorted" } });
  },

  async toggleFullscreen() {
    const win = getCurrentWindow();
    const fs = await win.isFullscreen();
    await win.setFullscreen(!fs);
    set({ fullscreen: !fs });
  },

  async emptyTrash() {
    const { root, library } = get();
    if (!root || !library) return { deleted: 0, left: [] };
    const before = (await api.scanTrash(root, library)) ?? [];
    let deleted = 0;
    let failed: unknown = null;
    try {
      deleted = await api.emptyTrash(root, library);
    } catch (e) {
      failed = e;
    }
    // Emptied, everything that was in it is gone for good: what is known of it, everywhere. Stopped
    // or failed half way, what did go is forgotten all the same (else a file moved onto its name
    // later would take it over), and what is still in it keeps what is known of it.
    const left = (await api.scanTrash(root, library).catch(() => null)) ?? before;
    const trashDir = library.trashDir.replace(/\/+$/, "");
    if (!left.length) forgetGone({ keys: [], folders: [trashDir] });
    else forgetGone(wentOf(before.map((i) => i.key), left.map((i) => i.key), trashDir));
    if (failed) throw failed;
    return { deleted, left };
  },
}));

libraryKeeps((patch) => useStore.getState().keepSettings(patch));
sayFailedSaves((text) => useStore.getState().toast(text, "error"));
// The parts of the app that keep things by key: loaded when they aren't yet, and told of moves and of
// what is gone; one failing is said.
partsAre(LIBRARY_PARTS, (text) => useStore.getState().toast(text, "error"));
whenStale(() => useStore.setState({ stale: true }));

/** Looks for moved files run one after another. */
let reconciling: Promise<void> = Promise.resolve();

/** How long a file deleted outside the app stays known (its rating waiting for it to come back). */
const FORGET_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** Things gone for good: items by key, and folders (an album's too) with everything under them. */
export interface Gone {
  keys: string[];
  folders: string[];
}

/** Whether a key (an item's, an album's, a folder's) is one of what is gone, or under it. */
function goneTest(g: Gone): (key: string) => boolean {
  const keys = new Set(g.keys);
  const folders = g.folders.map((f) => f.replace(/\/+$/, "")).filter(Boolean);
  // A PDF's pages ("book.pdf#3") go with it.
  return (k) => keys.has(k) || keys.has(pdfOf(k) ?? k) || folders.some((f) => k === f || k.startsWith(`${f}/`));
}

/**
 * What the library knows of things gone for good (purged from the trash, deleted in Files, missing a
 * month), forgotten everywhere it is kept: the library file (ratings, identities, sources, series,
 * what was seen; an album's rating, language, cover and translation link; where trashed things came
 * from), Undo's steps that would bring them back; and every part of the app that keeps things by key
 * (tags and the tag index, artists, people and faces, the Home's filters and pins, the scrapbook's
 * boards, the duplicate check's fingerprints, versions, plugins) is told, each in its own file (see
 * lib/libraryEvents). A store added later signs up there and is listed in lib/libraryParts, or what
 * it keeps outlives what it was of.
 */
export function forgetGone(g: Gone) {
  if (!g.keys.length && !g.folders.length) return;
  stat({ e: "gone", keys: g.keys, folders: g.folders });
  const gone = goneTest(g);
  // An album translation whose original goes is unlinked first, as the reader's Unlink does: it
  // keeps the album's rating, tags and artist (kept on the original's key), not lost with it.
  const links = Object.entries(useStore.getState().library?.albumTranslations ?? {}).filter(([original, translation]) => gone(original) && !gone(translation));
  const split = Promise.all(links.map(([original]) => useStore.getState().setTranslation(original, null).catch(() => {})));
  const s = useStore.getState();
  const lib = s.library;
  const root = s.root;
  if (!lib || !root) return;
  const drop = <T,>(rec: Record<string, T> | undefined) => (rec ? Object.fromEntries(Object.entries(rec).filter(([k]) => !gone(k))) : rec);
  const pairsKept = (list: string[] | undefined) => list?.filter((p) => !p.split("|").some(gone));
  const series = lib.series && without(lib.series, lib.series.flat().filter(gone));
  const albumTranslations = lib.albumTranslations && Object.fromEntries(Object.entries(lib.albumTranslations).filter(([k, v]) => !gone(k) && !gone(v)));
  useStore.setState({
    library: {
      ...lib,
      ratings: drop(lib.ratings)!,
      ids: drop(lib.ids)!,
      sources: drop(lib.sources),
      series,
      seriesNot: pairsKept(lib.seriesNot),
      burstsDone: lib.burstsDone?.filter((k) => !gone(k)),
      albumRatings: drop(lib.albumRatings)!,
      albumLanguages: drop(lib.albumLanguages),
      albumCovers: drop(lib.albumCovers),
      albumTranslations,
      albumNotVersions: pairsKept(lib.albumNotVersions),
      trashFrom: drop(lib.trashFrom),
    },
    viewed: drop(s.viewed)!,
    // A step that would bring back what is gone can't be undone any more: off the list, not in the way.
    undoStack: s.undoStack.filter((e) => (e.type === "move" ? !gone(e.toKey) : e.type === "files" ? !e.moves.some((m) => gone(keyAt(root, m.to))) : !e.prev.some(([k]) => gone(k)))),
  });
  scheduleHistorySave();
  void s.saveLibrary();
  // Tags and artists forget once it is unlinked (`unlinked`): the translation has its copy of the album's first.
  void emitForgotten({ keys: g.keys, folders: g.folders, gone, here: () => useStore.getState().root === root, unlinked: split });
}

/** Files gone for good, by key (see `forgetGone`). */
export function forgetKeys(keys: string[]) {
  forgetGone({ keys, folders: [] });
}

/**
 * Files moved outside the app (in Finder, say): what is kept under their old keys is found by what
 * is known of each file (lib/reconcile) and follows them, as a move in the app does. Then the
 * snapshot of what is where now is kept for next time. What the scan couldn't see (`unread`
 * folders, a sort target whose drive isn't there, PDFs while the albums aren't known) is left
 * exactly as it was: not missing, not looked for, not forgotten.
 */
async function reconcileNow(items: MediaItem[], unread: string[]): Promise<void> {
  const { library, root } = useStore.getState();
  if (!library || !root) return;
  const [{ useTags, isAlbumTagKey, typeOf }, { useDupes }, { useArtists }, { usePeople }, { useVersions }] = await Promise.all([import("./tagsStore"), import("./dupesStore"), import("./artistsStore"), import("./peopleStore"), import("./versionsStore")]);
  // Artists, people and versions can't hold up finding moves: without them, their pictures are found by the rest.
  await Promise.all([useTags.getState().load(), useDupes.getState().loadCache(), useArtists.getState().load().catch(() => null), usePeople.getState().load().catch(() => null), useVersions.getState().load().catch(() => null)]);
  // No snapshot (or none readable): as before there were any.
  const snap = readSnapshot(await Promise.resolve().then(() => api.snapshotLoad(root)).catch(() => null));
  const st = useStore.getState();
  if (st.root !== root || !st.library) return;
  const lib = st.library;
  const d = useTags.getState().data;
  const cache = useDupes.getState().cacheRoot === root ? useDupes.getState().cache : {};
  // A PDF isn't a scan item, but it is known by the walk's own list of them (wherever it lies, in an
  // album's folder or not) and by the albums (size and time with it): its pages ("book.pdf#3") are
  // there while it is, and it is looked for and followed as a file. Neither list known (an older
  // backend, no albums yet): PDFs are left as they were, not missing.
  const walked: Present[] | null = await Promise.resolve()
    .then(() => api.scanPdfs(root, lib))
    .then((list) => (Array.isArray(list) ? list.map((f) => ({ key: f.key, dir: dirOf(f.key), size: f.size, modified: f.modified, primary: f.primary })) : null))
    .catch(() => null);
  if (useStore.getState().root !== root) return;
  const albumPdfs: Present[] = st.albumsLoaded ? st.albums.filter((a) => a.pdf).map((a) => ({ key: a.key, dir: dirOf(a.key), size: a.bytes, modified: a.modified, primary: a.path })) : [];
  const have = new Set((walked ?? []).map((f) => f.key));
  const pdfs: Present[] | null = walked || st.albumsLoaded ? [...(walked ?? []), ...albumPdfs.filter((a) => !have.has(a.key))] : null;
  const files: Present[] = pdfs?.length ? [...items, ...pdfs] : items;
  const present = new Set(files.map((i) => i.key));
  const here = (k: string) => present.has(k) || present.has(pdfOf(k) ?? k);
  // A file in the trash is where it is (the trash isn't scanned): never a missing file to look for,
  // else a twin of it elsewhere takes its rating and series place.
  const trashPrefix = `${lib.trashDir.replace(/\/+$/, "")}/`;
  // Nor is one this look didn't reach: in a sort target outside the library whose drive is unplugged
  // (or the library opened on the phone), in a folder the scan couldn't read, a PDF while the albums
  // aren't known. Not missing, only not looked at.
  const away = unreached(lib.targets, items);
  const unreadDirs = unread.map((u) => u.replace(/[/\\]+$/, ""));
  const unseen = (k: string) => away(k) || unreadDirs.some((u) => !u || under(k, u)) || (!pdfs && /\.pdf(#\d+)?$/i.test(k));
  // Kept by a file: a rating, a source, an artist, tags of yours (a bucket folder's tag says where
  // it is, not what it is), a named face or someone said to be in it, a version link, a series place.
  const places = new Set(d?.places ?? []);
  const ownTags = (k: string) => !isAlbumTagKey(k) && !!d?.tags[k]?.some((id) => !places.has(typeOf(id)));
  const assigned = useArtists.getState().doc?.items ?? {};
  const people = usePeople.getState();
  const named = people.docRoot === root && people.doc ? people.doc : null;
  const faced = new Set(named ? [...people.faces.filter((f) => named.faces[f.id]).map((f) => f.key), ...Object.keys(named.present ?? {})] : []);
  const versions = useVersions.getState();
  const versioned = new Set(versions.linksFor === root ? Object.values(versions.links).flatMap((l) => [l.madeAt, l.fromAt]) : []);
  const inSeries = new Set([...(lib.series ?? []).flat(), ...(lib.seriesNot ?? []).flatMap((p) => p.split("|")), ...(lib.burstsDone ?? [])]);
  const kept = (k: string) => k in lib.ratings || k in (lib.sources ?? {}) || k in assigned || ownTags(k) || faced.has(k) || versioned.has(k);
  const keys = new Set([...Object.keys(lib.ratings), ...Object.keys(lib.sources ?? {}), ...Object.keys(assigned), ...Object.keys(d?.tags ?? {}).filter(ownTags), ...faced, ...versioned, ...inSeries]);
  // What is kept for an album (its rating, language, cover, translation link, tags): a PDF's is the
  // PDF's, found as a file; a folder's follows the folder, which is read from its pages found moved,
  // so a vacated album's pages are looked for too, rated or not.
  const albumKeys = new Set([...Object.keys(lib.albumRatings), ...Object.keys(lib.albumLanguages ?? {}), ...Object.keys(lib.albumCovers ?? {}), ...Object.entries(lib.albumTranslations ?? {}).flat(), ...Object.keys(d?.tags ?? {}).filter(isAlbumTagKey).map((k) => k.slice(6))]);
  // A page is kept as its PDF: what is kept for "book.pdf#3" is looked for as "book.pdf".
  const pdfKept = new Set<string>();
  for (const k of [...keys, ...albumKeys]) {
    const pdf = /\.pdf$/i.test(k) ? k : pdfOf(k);
    if (!pdf) continue;
    pdfKept.add(pdf);
    keys.delete(k);
    keys.add(pdf);
  }
  const occupied = new Set<string>();
  for (const k of present) for (let dir = dirOf(k); dir && !occupied.has(dir); dir = dirOf(dir)) occupied.add(dir);
  // Folders kept off the Home or out of People's face scan: renamed outside the app, their files are
  // looked for as an album's are, so the folder found again takes its setting along (else it would
  // show under its new name, as nothing kept by its files would lead to it).
  const { homeFilterFolders } = await import("./home/store");
  const hidden = [...(await homeFilterFolders(root)), ...(named?.exclude ?? []), ...Object.keys(named?.kinds ?? {})].map((f) => f.replace(/\/+$/, ""));
  if (useStore.getState().root !== root) return;
  const vacated = new Set([...albumKeys, ...hidden].filter((a) => a && !pdfKept.has(a) && !occupied.has(a) && !unseen(a)));
  const inVacated = (k: string) => {
    for (let dir = dirOf(k); dir && vacated.size; dir = dirOf(dir)) if (vacated.has(dir)) return true;
    return false;
  };
  if (snap && vacated.size) for (const k of [...snapshotKeys(snap), ...Object.keys(snap.gone)]) if (inVacated(k)) keys.add(k);
  const keeps = (k: string) => kept(k) || inSeries.has(k) || pdfKept.has(k) || inVacated(k);
  // Missing files and what is known of each, best first: the snapshot (as it was last time, and
  // when last seen), its record of files gone with something kept, a rating's identity, the tag
  // index's, the duplicate scanner's (with its content fingerprint).
  const orphans = new Map<string, Orphan>();
  const know = (k: string, id: Orphan) => {
    if (k && !here(k) && !pdfOf(k) && !isAlbumTagKey(k) && !k.startsWith(trashPrefix) && !unseen(k)) orphans.set(k, { ...id, ...(orphans.get(k) ?? {}) });
  };
  for (const k of keys) {
    if (here(k)) continue;
    const seen = seenIn(snap, k);
    if (seen && snap) know(k, { s: seen[0], m: seen[1], lastSeen: snap.at, lastScan: snap.scan });
    const g = snap?.gone[k];
    if (g) know(k, goneOrphan(g));
  }
  for (const [k, id] of Object.entries(lib.ids ?? {})) know(k, id);
  for (const [k, id] of Object.entries(d?.indexed ?? {})) know(k, { s: id.s, m: id.m });
  for (const [k, c] of Object.entries(cache)) know(k, { s: c.size, m: c.modified, f: c.fp });
  // Kept from before files had identities: found by name where its neighbours went (an old
  // rating also by a name one of a kind on both sides, as it always was).
  for (const k of keys) know(k, k in lib.ratings ? { byName: true } : {});
  // A name given to another picture: the one that had it is looked for where it went (the app's
  // own edits say what the file is now, so they aren't taken for one).
  if (snap)
    for (const [k, o] of reusedKeys(snap, files, (it) => keeps(it.key) && !unseen(it.key) && !(lib.ids?.[it.key]?.s === it.size && lib.ids[it.key].m === it.modified))) orphans.set(k, o);
  let moves: [string, string][] = [];
  let stopped = false;
  if (orphans.size) {
    const taken = new Set(files.filter((i) => keeps(i.key)).map((i) => i.key));
    const { job, gate } = steppedJob({ title: `Looking for ${orphans.size} file${orphans.size === 1 ? "" : "s"} moved outside the app`, source: "Library", total: orphans.size * 2 });
    try {
      moves = await findMoves({
        orphans,
        items: files,
        taken,
        firstSeen: (key) => (snap ? firstSeenIn(snap, key) : undefined),
        fingerprint: (p) => api.fileFingerprint(p),
        pass: (done, total) => (job.update({ done, total }), gate.pass()),
      });
    } finally {
      job.finish();
    }
    stopped = gate.stopped;
    if (useStore.getState().root !== root) return;
    if (moves.length) {
      // Found with its size or time changed but not its content (its sidecars tidied away, its time
      // rounded by another drive): what was made of it (fingerprints, a video's frames, the tag
      // index's) is told so; else all of it would be made again.
      const byKey = new Map(files.map((i) => [i.key, i]));
      const restamp: [string, number, number][] = [];
      for (const [from, to] of moves) {
        const now = byKey.get(to);
        if (!now) continue;
        const c = cache[from];
        if (c && (c.size !== now.size || c.modified !== now.modified)) Object.assign(c, { size: now.size, modified: now.modified });
        const ix = d?.indexed[from];
        if (ix && (ix.s !== now.size || ix.m !== now.modified)) {
          Object.assign(ix, { s: now.size, m: now.modified });
          restamp.push([from, now.size, now.modified]);
        }
      }
      if (restamp.length) await Promise.resolve().then(() => api.tagsIndexRestamp(root, restamp)).catch(() => {});
      // Folders moved whole (an album renamed): their own keys follow too. What this look couldn't
      // see counts as still there.
      const stays = snap ? [...present, ...snapshotKeys(snap).filter(unseen)] : present;
      followMoves([...folderMoves(moves, stays, snap ? snapshotKeys(snap) : []), ...moves]);
      useStore.getState().toast(`${moves.length} file${moves.length === 1 ? "" : "s"} moved outside the app: their ratings, tags and scan results went with them`, "ok");
    }
  }
  // Deleted outside the app and not seen for a month: what was kept for it is let go (a rating, its
  // identity, where it came from, tags, faces, artist, its place in a series), else every file ever
  // deleted in Finder would be looked for on every scan for ever. The snapshot says since when each
  // was missing. One this look didn't see is waiting, not gone; and a look stopped part way may not
  // have got to it, so it lets nothing go.
  const now = Date.now();
  const found = new Set(moves.map(([from]) => from));
  const stale = stopped
    ? []
    : Object.entries(snap?.gone ?? {})
        .filter(([k, g]) => !here(k) && !found.has(k) && !k.startsWith(trashPrefix) && !unseen(k) && now - g[2] > FORGET_AFTER_MS)
        .map(([k]) => k);
  if (stale.length && useStore.getState().root === root) {
    forgetKeys(stale);
    useStore.getState().toast(`${stale.length} file${stale.length === 1 ? "" : "s"} deleted outside the app over a month ago: what was kept for ${stale.length === 1 ? "it" : "them"} was let go`, "ok");
  }
  // A series member missing (deleted outside the app, not found anywhere, not in the trash) leaves
  // its series as a rating goes, after a month: a ghost would keep its partner counted as "in a
  // series" for ever, but one look that couldn't see it (a drive slow to mount) mustn't take a
  // series apart. So its place counts as something kept, and the snapshot ages it. A PDF's page
  // goes with its PDF.
  const lib2 = useStore.getState().library ?? lib;
  const inSeries2 = new Set([...(lib2.series ?? []).flat(), ...(lib2.seriesNot ?? []).flatMap((p) => p.split("|")), ...(lib2.burstsDone ?? [])]);
  const placed = (k: string) => inSeries2.has(k) && !k.startsWith(trashPrefix);
  // The reused names found: the file there now is another picture.
  const renewed = new Set(moves.map(([from]) => from).filter((k) => present.has(k)));
  // What is where now, and what is missing with something kept (not what was just found).
  const letGo = new Set(stale);
  const next = nextSnapshot(snap, files, (k) => (keeps(k) || placed(k)) && !found.has(k) && !letGo.has(k), now, { unseen, renewed });
  // A member missing that no snapshot ever saw (there was none, or it was missing already): from now.
  const movedTo = new Set(moves.map(([, to]) => to));
  for (const k of inSeries2) if (placed(k) && !kept(k) && !here(k) && !pdfOf(k) && !movedTo.has(k) && !unseen(k) && !next.gone[k] && !letGo.has(k)) next.gone[k] = [0, 0, now];
  if (!snap || snapshotSig(next) !== snapshotSig(snap)) await Promise.resolve().then(() => api.snapshotSave(root, next)).catch(() => {});
}

/** The PDF a page key is of ("book.pdf" for "book.pdf#3"), if it is one. */
const pdfOf = (key: string) => /^(.+\.pdf)#\d+$/i.exec(key)?.[1];

/** A key at or under a folder, on a separator. */
const under = (k: string, dir: string) => k === dir || k.startsWith(`${dir}/`) || k.startsWith(`${dir}\\`);

/** Every file key a snapshot knows of. */
function snapshotKeys(snap: { files: Record<string, Record<string, unknown>> }): string[] {
  const out: string[] = [];
  for (const [dir, names] of Object.entries(snap.files)) for (const name of Object.keys(names)) out.push(dir ? `${dir}/${name}` : name);
  return out;
}

/** Whether a key is in a sort target outside the library that a scan (these items) didn't reach. */
function unreached(targets: Target[], items: MediaItem[]): (key: string) => boolean {
  const path = (t: Target) => t.path.replace(/[/\\]+$/, "");
  const outside = targets.filter((t) => t.path.startsWith("/") || /^[A-Za-z]:/.test(t.path));
  if (!outside.length) return () => false;
  // Reached: a file of it (or of a target inside it) was found.
  const reached = new Set(items.map((i) => i.targetId));
  const away = outside.filter((t) => !targets.some((u) => reached.has(u.id) && under(path(u), path(t)))).map(path);
  return (k) => away.some((dir) => under(k, dir));
}

/** Moves made (in the app, or found made): a scan begun before one is of how things were. */
let movesMade = 0;

/**
 * Everything kept by a file's or folder's key goes with it when it moves, in the app or found moved
 * after the fact (a pair: a file's key, or a folder's and everything under it). The library (ratings,
 * identities, album ratings, languages and translation links, album roots, sort targets, the trash
 * and where trashed things came from), the history and Browse's folders here; then every part that
 * keeps things by key (Show similar, the tags with the tag index, the duplicate scanner, people and
 * faces, the Home, artists, the scrapbook, versions, plugins), each in its own file (see
 * lib/libraryEvents). Those not loaded yet are loaded for it, and load what they keep first: they
 * would otherwise stay behind under the old keys. `files`: every pair is a single file (a picture
 * sorted, trashed, edited), so what is kept is looked up by its key and not passed over whole.
 * `made`: the app made these moves itself, each onto a name free on the drive, so what is still kept
 * under a new key is of a file gone since, and what moved takes its place (see `rekeyRecord`).
 */
export function followMoves(pairs: MovePair[], files = false, made = false) {
  const move = mover(pairs, files, made);
  if (!pairs.some(([a, b]) => a !== b)) return;
  movesMade++;
  // The viewing log is only added to: it notes the move, and its reader follows it.
  stat({ e: "moved", pairs: pairs.filter(([a, b]) => a !== b) });
  const s = useStore.getState();
  const root = s.root;
  const lib = s.library;
  if (lib) {
    const ratings = rekeyRecord(lib.ratings, move);
    const ids = rekeyRecord(lib.ids ?? {}, move);
    const albumRatings = rekeyRecord(lib.albumRatings, move);
    const albumLanguages = rekeyRecord(lib.albumLanguages ?? {}, move);
    const albumCovers = rekeyRecord(lib.albumCovers ?? {}, move);
    const sources = rekeyRecord(lib.sources ?? {}, move);
    const links = lib.albumTranslations ?? {};
    const linksMoved = Object.entries(links).some(([k, v]) => move(k) != null || move(v) != null);
    const albumTranslations = linksMoved ? Object.fromEntries(Object.entries(links).map(([k, v]) => [move(k) ?? k, move(v) ?? v])) : null;
    const notVersions = lib.albumNotVersions ?? [];
    const notVersionsMoved = notVersions.some((k) => k.split("|").some((x) => move(x) != null));
    const albumNotVersions = notVersionsMoved ? notVersions.map((k) => k.split("|").map((x) => move(x) ?? x)).map(([a, b]) => versionsKey(a, b)) : null;
    // A series, and pictures said not to be one, by their pictures' keys.
    const seriesMoved = (lib.series ?? []).some((list) => list.some((k) => move(k) != null));
    const series = seriesMoved ? lib.series!.map((list) => list.map((k) => move(k) ?? k)) : null;
    const notSeriesMoved = (lib.seriesNot ?? []).some((k) => k.split("|").some((x) => move(x) != null));
    const seriesNot = notSeriesMoved ? lib.seriesNot!.map((k) => k.split("|").map((x) => move(x) ?? x)).map(([a, b]) => pairKey(a, b)) : null;
    // Pictures of a burst already chosen from, by their keys.
    const burstsDone = (lib.burstsDone ?? []).some((k) => move(k) != null) ? lib.burstsDone!.map((k) => move(k) ?? k) : null;
    const rootsMoved = lib.albumRoots.some((r) => move(r) != null);
    // A sort target (a bucket too) in the library follows its folder.
    const targetsMoved = lib.targets.some((t) => !t.path.startsWith("/") && move(t.path) != null);
    // What is in the trash, by its key there; where it came from follows a folder moved (a file's
    // own old place isn't another file's new one), and so does the trash itself.
    const trashKeys = rekeyRecord(lib.trashFrom ?? {}, move);
    const fromMoved = !move.keys && Object.values(trashKeys ?? lib.trashFrom ?? {}).some((k) => move(k) != null);
    const trashFrom = fromMoved ? Object.fromEntries(Object.entries(trashKeys ?? lib.trashFrom ?? {}).map(([k, v]) => [k, move(v) ?? v])) : trashKeys;
    const trashDir = move.keys ? null : move(lib.trashDir);
    if (ratings || ids || albumRatings || albumLanguages || albumCovers || sources || albumTranslations || albumNotVersions || series || seriesNot || burstsDone || rootsMoved || targetsMoved || trashFrom || trashDir) {
      useStore.setState({
        library: {
          ...lib,
          ratings: ratings ?? lib.ratings,
          ids: ids ?? lib.ids,
          albumRatings: albumRatings ?? lib.albumRatings,
          albumLanguages: albumLanguages ?? lib.albumLanguages,
          albumCovers: albumCovers ?? lib.albumCovers,
          sources: sources ?? lib.sources,
          albumTranslations: albumTranslations ?? lib.albumTranslations,
          albumNotVersions: albumNotVersions ?? lib.albumNotVersions,
          series: series ?? lib.series,
          seriesNot: seriesNot ?? lib.seriesNot,
          burstsDone: burstsDone ?? lib.burstsDone,
          albumRoots: rootsMoved ? lib.albumRoots.map((r) => move(r) ?? r) : lib.albumRoots,
          targets: targetsMoved ? lib.targets.map((t) => (!t.path.startsWith("/") && move(t.path) != null ? { ...t, path: move(t.path)! } : t)) : lib.targets,
          trashFrom: trashFrom ?? lib.trashFrom,
          trashDir: trashDir ?? lib.trashDir,
        },
      });
      void useStore.getState().saveLibrary();
    }
  }
  const viewed = rekeyRecord(s.viewed, move);
  if (viewed) {
    useStore.setState({ viewed });
    scheduleHistorySave();
  }
  // Browse's folders picked follow theirs (a file moving moves no folder).
  const browsed = s.browseFilters.folders;
  if (!move.keys && browsed?.some((k) => move(k) != null)) s.setBrowseFilters({ folders: browsed.map((k) => move(k) ?? k) });
  // Then every part that keeps things by key, each in its own file (see lib/libraryEvents).
  void emitMoved({ pairs, move, root, here: () => useStore.getState().root === root });
}

/** A file moved by the app (or brought back from the trash): what is kept by its key follows it. */
export function applyMove(moves: [string, string][], from: MediaItem, to: MediaItem, label: string, trashed = false, batch?: string) {
  const s = useStore.getState();
  const library = s.library!;
  const ratings = { ...library.ratings };
  if (from.key in ratings) {
    ratings[to.key] = ratings[from.key];
    delete ratings[from.key];
  }
  const ids = { ...(library.ids ?? {}) };
  if (from.key in ids) {
    ids[to.key] = ids[from.key];
    delete ids[from.key];
  }
  const viewed = { ...s.viewed };
  if (from.key in viewed) {
    viewed[to.key] = viewed[from.key];
    delete viewed[from.key];
    scheduleHistorySave();
  }
  // Into the trash a picture keeps its place in its series, as its rating: Undo brings both back.
  const series = trashed && library.series?.some((list) => list.includes(from.key)) ? library.series.map((list) => list.map((k) => (k === from.key ? to.key : k))) : library.series;
  // Where it came from is kept while it is in the trash, so Restore puts it back there; restored (or
  // moved on from the trash), the note goes.
  const trashFrom = { ...(library.trashFrom ?? {}) };
  if (trashed) trashFrom[to.key] = from.key;
  delete trashFrom[from.key];
  const removedAt = s.queue.findIndex((q) => q.key === from.key);
  const queue = s.queue.filter((q) => q.key !== from.key);
  const unsorted = s.unsorted.filter((u) => u.key !== from.key);
  const kept = s.allItems.filter((i) => i.key !== from.key);
  const allItems = trashed ? kept : withSorted(kept, to);
  const index = queue.length === 0 ? 0 : Math.min(s.index, queue.length - 1);
  useStore.setState({
    library: { ...library, ratings, ids, series, trashFrom },
    viewed,
    queue,
    unsorted,
    allItems,
    index,
    undoStack: [
      ...s.undoStack.slice(-49),
      { type: "move", label, moves, item: from, index: removedAt >= 0 ? removedAt : s.index, fromKey: from.key, toKey: to.key, ...(batch ? { batch } : {}) },
    ],
  });
  void useStore.getState().saveLibrary();
  // Tags, faces, artists, fingerprints and the rest go with it, into the trash too: Restore (to
  // wherever) and Undo bring them back the same way, and Empty Trash forgets them with it.
  followMoves([[from.key, to.key]], true, true);
}

/**
 * An album and its translated version are one album: its tags, artist and rating sit on the
 * original, and lists show it once. The original of an album (itself when it isn't a translation).
 */
let originals: { links: Record<string, string> | undefined; of: Map<string, string> } | null = null;
export function originalOf(albumKey: string): string {
  const links = useStore.getState().library?.albumTranslations;
  if (!originals || originals.links !== links) originals = { links, of: new Map(Object.entries(links ?? {}).map(([o, t]) => [t, o])) };
  return originals.of.get(albumKey) ?? albumKey;
}

/**
 * Albums once each: a translated version is read through its original. One whose original is gone
 * (trashed, moved away, renamed in Finder) stands for itself: folded away, it would be lost to the list.
 */
export const eachOnce = (albums: Album[]) => {
  const here = new Set(albums.map((a) => a.key));
  return albums.filter((a) => {
    const o = originalOf(a.key);
    return o === a.key || !here.has(o);
  });
};

/** A translated version's rating joins its original's (the original's own wins). */
function joinRatings(lib: Library): Library {
  const links = Object.entries(lib.albumTranslations ?? {});
  if (!links.some(([, t]) => lib.albumRatings[t] != null)) return lib;
  const albumRatings = { ...lib.albumRatings };
  for (const [o, t] of links) {
    if (albumRatings[t] == null) continue;
    albumRatings[o] ??= albumRatings[t];
    delete albumRatings[t];
  }
  return { ...lib, albumRatings };
}

/** Convenience selectors */
export const selectCurrent = (s: Store) => s.queue[s.index];
export const selectRating = (s: Store) => {
  const cur = s.queue[s.index];
  return cur && s.library ? s.library.ratings[cur.key] : undefined;
};

/**
 * Rated pictures' content fingerprints, read one after another and put in the library at once (one
 * copy of it, one save). Many (a selection rated) are a job in Activity.
 */
async function fingerprintRated(items: MediaItem[]) {
  if (!items.length) return;
  const root = useStore.getState().root;
  const many = items.length > 1 ? steppedJob({ title: `Reading ${items.length} rated pictures, so their ratings follow them`, source: "Browse", total: items.length }) : null;
  const found = new Map<string, string>();
  try {
    for (const [n, item] of items.entries()) {
      if (many && !(await many.gate.pass())) break;
      many?.job.update({ done: n, items: [{ key: item.key, name: item.name }] });
      const f = await Promise.resolve()
        .then(() => api.fileFingerprint(item.primary))
        .catch(() => null);
      if (f) found.set(item.key, f);
    }
  } finally {
    many?.job.finish();
  }
  const lib = useStore.getState().library;
  if (!found.size || !lib?.ids || useStore.getState().root !== root) return;
  const ids = { ...lib.ids };
  let changed = false;
  for (const [key, f] of found)
    if (ids[key]) {
      ids[key] = { ...ids[key], f };
      changed = true;
    }
  if (!changed) return;
  useStore.setState({ library: { ...lib, ids } });
  void useStore.getState().saveLibrary();
}

/**
 * The undo steps after a file took another's place (an edit saved over it, a version brought back):
 * those of the one replaced are the new one's now, back through every place it was in, or undoing them
 * would miss it once its name changed.
 */
function undoFollows(stack: UndoEntry[], was: MediaItem, made: MediaItem): UndoEntry[] {
  const parts = (path: string) => /^(.*?)([^/\\]*?)(\.[^./\\]+)?$/.exec(path)!;
  const [, , stem, ext = ""] = parts(made.primary);
  const sameStem = parts(was.primary)[2] === stem;
  /** What the new file is called in a place the old one was in, under a name of its own there. */
  const as = (path: string) => {
    const [, dir, name] = parts(path);
    return `${dir}${sameStem ? name : stem}${ext}`;
  };
  let key = was.key;
  let path = was.primary;
  // The last step first: before it, the file was where that step took it from.
  const out = stack.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i];
    if (e.type === "rating" && e.prev.some(([k]) => k === key)) {
      const now = key === was.key ? made.key : as(key);
      out[i] = {
        ...e,
        prev: e.prev.map(([k, rating, id]) => (k === key ? [now, rating, id && { ...identityOf(made), f: undefined }] : [k, rating, id])),
        items: e.items.map((it) => (it.key === key ? { ...made, key: now } : it)),
      };
    } else if (e.type === "files") {
      const m = e.moves.find((x) => !x.dir && x.to === path);
      if (!m) continue;
      out[i] = { ...e, moves: e.moves.map((x) => (x === m ? { ...x, from: as(m.from), to: path === was.primary ? made.primary : as(path) } : x)) };
      key = keyAt(useStore.getState().root!, m.from);
      path = m.from;
    } else if (e.type === "move" && e.toKey === key) {
      // A Revert's own files are the version's and the original's: it, and what was before it, stay.
      if (e.original) break;
      const now = path === was.primary ? made.primary : as(path);
      const from = e.moves.find(([, to]) => to === path)?.[0];
      if (!from) break;
      out[i] = {
        ...e,
        // Files that went with the one replaced (a pair's other half) aren't there to go back.
        moves: e.moves.filter(([, to]) => to === path || !e.item.files.some((f) => splitPath(f).name === splitPath(to).name)).map(([a, b]) => (b === path ? [as(a), now] : [a, b])),
        item: { ...made, key: as(e.fromKey), primary: as(from), files: [as(from)], dir: e.item.dir, targetId: e.item.targetId, albumKey: e.item.albumKey },
        fromKey: as(e.fromKey),
        toKey: key === was.key ? made.key : as(key),
      };
      key = e.fromKey;
      path = from;
    }
  }
  return out;
}

const isBatch = (e: UndoEntry | undefined, batch: string) => e?.type === "move" && e.batch === batch;

/** The step Undo is on now: off the list if it fails, wherever it is on it by then. */
let undoing: UndoEntry | undefined;

/** The last thing done, undone (the store's undo, one entry at a time). */
async function undoTop() {
  const { undoStack, library, root } = useStore.getState();
  const get = useStore.getState;
  const set = useStore.setState;
  const entry = undoStack[undoStack.length - 1];
  if (!entry || !library) return;
  if (entry.type === "albumRating") {
    const albumRatings = { ...library.albumRatings };
    for (const [key, rating] of entry.prev) {
      if (rating == null) delete albumRatings[key];
      else albumRatings[key] = rating;
    }
    set({ library: { ...library, albumRatings }, undoStack: undoStack.slice(0, -1) });
    get().saveLibrary();
    get().toast("Album rating restored");
  } else if (entry.type === "rating") {
    const ratings = { ...library.ratings };
    const ids = { ...(library.ids ?? {}) };
    for (const [key, rating, id] of entry.prev) {
      if (rating == null) delete ratings[key];
      else ratings[key] = rating;
      if (id) ids[key] = id;
      else delete ids[key];
    }
    set({ library: { ...library, ratings, ids }, undoStack: undoStack.slice(0, -1) });
    get().saveLibrary();
    get().toast(entry.prev.length === 1 ? "Rating restored" : `${entry.prev.length} ratings restored`);
  } else if (entry.type === "files") {
    await undoFiles(entry);
  } else {
    await api.restoreFiles(entry.moves);
    // The library as it is now: a rating given or an import made while the files went back stays.
    const library = get().library;
    // Another library opened meanwhile: the files went back, and the last one finds them when it is next opened.
    if (!library || get().root !== root) return;
    const ratings = { ...library.ratings };
    if (entry.toKey in ratings) {
      ratings[entry.fromKey] = ratings[entry.toKey];
      delete ratings[entry.toKey];
    }
    const ids = { ...(library.ids ?? {}) };
    if (entry.toKey in ids) {
      ids[entry.fromKey] = ids[entry.toKey];
      delete ids[entry.toKey];
    }
    const viewed = { ...get().viewed };
    if (entry.toKey in viewed) {
      viewed[entry.fromKey] = viewed[entry.toKey];
      delete viewed[entry.toKey];
      scheduleHistorySave();
    }
    // (A revert's original stood in its place: it goes as the version comes back.)
    const queue = get().queue.filter((q) => q.key !== entry.toKey);
    const at = Math.min(entry.index, queue.length);
    queue.splice(at, 0, entry.item);
    const unsorted = !entry.item.targetId && !entry.item.albumKey ? sortItems([...get().unsorted.filter((u) => u.key !== entry.toKey), entry.item]) : get().unsorted;
    const allItems = sortItems([...get().allItems.filter((i) => i.key !== entry.toKey), entry.item]);
    // Out of the trash again: the note of where it came from goes.
    const trashFrom = library.trashFrom && entry.toKey in library.trashFrom ? Object.fromEntries(Object.entries(library.trashFrom).filter(([k]) => k !== entry.toKey)) : library.trashFrom;
    set({
      library: { ...library, ratings, ids, trashFrom },
      viewed,
      queue,
      index: at,
      unsorted,
      allItems,
      undoStack: entry.original ? undoFollows(get().undoStack.filter((e) => e !== entry), entry.original, entry.item) : get().undoStack.filter((e) => e !== entry),
    });
    get().saveLibrary();
    // Back where it was: its tags and fingerprints too (a trashed one kept them there).
    if (entry.toKey !== entry.fromKey) followMoves([[entry.toKey, entry.fromKey]], true, true);
    void import("./versionsStore").then(({ useVersions }) => useVersions.getState().load(true));
  }
}

/**
 * Files and folders moved or renamed in Files, put back: the files by their paths, all of them or
 * none (a pair goes back together, and nothing is put over a file there now); each folder back into
 * its folder and given its name again. What went back is followed, also when one couldn't.
 */
async function undoFiles(entry: Extract<UndoEntry, { type: "files" }>) {
  const root = useStore.getState().root;
  if (!root) return;
  useStore.setState({ undoStack: useStore.getState().undoStack.filter((e) => e !== entry) });
  const back: [string, string][] = [];
  try {
    const files = entry.moves.filter((m) => !m.dir);
    if (files.length) {
      await api.restoreFiles(files.map((m) => [m.from, m.to]));
      back.push(...files.map((m) => [m.to, m.from] as [string, string]));
    }
    for (const m of entry.moves.filter((m) => m.dir)) {
      const was = splitPath(m.from);
      let at = m.to;
      if (splitPath(at).dir !== was.dir) at = await api.moveDir(root, at, was.dir || "/", "Files");
      if (splitPath(at).name !== was.name) at = await api.fsRename(root, at, was.name);
      back.push([m.to, at]);
    }
  } finally {
    if (back.length && useStore.getState().root === root) {
      useStore.getState().relocatePaths(back);
      // Out of the trash again (put there in Files): the note of where each came from goes.
      const lib = useStore.getState().library;
      const keys = back.map(([, at]) => keyAt(root, at));
      const notes = Object.keys(lib?.trashFrom ?? {}).filter((k) => keys.some((b) => within(k, b)));
      if (lib && notes.length) {
        useStore.setState({ library: { ...lib, trashFrom: Object.fromEntries(Object.entries(lib.trashFrom ?? {}).filter(([k]) => !notes.includes(k))) } });
        void useStore.getState().saveLibrary();
      }
      useStore.setState({ allStale: true, albumsLoaded: false });
    }
  }
}

/** Files and folders moved or renamed in Files, on the undo list as one step (⌘Z puts them all back). */
export function noteFilesMoved(label: string, moves: FilesMove[]) {
  const done = moves.filter((m) => m.from !== m.to);
  if (done.length) useStore.setState((s) => ({ undoStack: [...s.undoStack.slice(-49), { type: "files", label, moves: done }] }));
}

// Another picture on show (turned to, moved on from, another opened, the viewer left): the loupe
// starts at fit again, and an album's "End" goes.
useStore.subscribe((st, prev) => {
  const now = st.screen === "viewer" ? st.queue[st.index]?.key : undefined;
  const was = prev.screen === "viewer" ? prev.queue[prev.index]?.key : undefined;
  if (now === was || (!st.zoom.level && !st.albumEnd)) return;
  useStore.setState({ zoom: st.zoom.level ? { ...st.zoom, level: 0, pan: { px: 0, py: 0 } } : st.zoom, albumEnd: null });
});

// A slideshow from Albums: the next album read once the last one read is reached; its plan ends
// with the queue it was for.
useStore.subscribe((st) => {
  const plan = albumsAhead;
  if (!plan) return;
  if (!aheadHolds(plan)) {
    albumsAhead = null;
    return;
  }
  const at = st.queue[st.index]?.albumKey;
  if (at && originalOf(at) === plan.after) void readAhead();
});

/** Where Sort was (the picture on show and its place), to open there again after a visit elsewhere. */
let sortPlace: { root: string | null; key: string; index: number } | null = null;
useStore.subscribe((st) => {
  if (st.screen !== "viewer" || st.source.kind !== "unsorted") return;
  const cur = st.queue[st.index];
  if (cur && (sortPlace?.key !== cur.key || sortPlace.index !== st.index || sortPlace.root !== st.root)) sortPlace = { root: st.root, key: cur.key, index: st.index };
});

/** The picture Sort was on, if it is still waiting; else the one now in its place (the next after it), or the last. */
export function placeIn(queue: MediaItem[], place: { key: string; index: number }): number {
  const at = queue.findIndex((q) => q.key === place.key);
  return at >= 0 ? at : Math.max(0, Math.min(place.index, queue.length - 1));
}

// A move done: a key pressed during the next is said again.
useStore.subscribe((st, prev) => {
  if (prev.busy && !st.busy) saidMoving = false;
});

// The vault locked (by Lock, or by the app): what was connected (Going online) is no longer, so after
// it is unlocked again every platform asks before it goes online, even one kept connected.
useStore.subscribe((st, prev) => {
  if (prev.vault?.unlocked && !st.vault?.unlocked) useOnline.getState().disconnect();
});

// The system switching between light and dark: the look follows when it is set to the system's.
watchSystemMode(() => {
  const s = useStore.getState();
  // Shown, not set: nothing was chosen, so nothing is kept.
  if (s.themeMode === "system") useStore.setState({ mode: applyLook(s.theme, "system") });
});

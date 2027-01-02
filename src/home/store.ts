import { create } from "zustand";
import { debounced } from "../lib/pending";
import { api } from "../lib/api";
import { onLibrary } from "../lib/libraryEvents";
import { useStore } from "../store";
import { HOME_DEVICE } from "../lib/platform";
import { COLS, MOBILE_KINDS, add, chosenAgain, emptyDoc, followIds, followMoves, forgetGone, move, NARROW_COLS, presetBlocks, readingOrder, resize, restoreRefs, settle, upgrade, type Block, type BlockType, type FolderFilter, type HomeDoc, type HomeSticker, type PresetId } from "./board";

/**
 * The Home of the library open: its board (kept with the library, in its vault when it has one),
 * Arrange, and ⌘Z while arranging. `doc` is null until read; `fresh` when the library has none yet
 * (the presets are offered).
 */
interface HomeState {
  doc: HomeDoc | null;
  docRoot: string | null;
  fresh: boolean;
  arranging: boolean;
  /** The block picked while arranging: its settings show in the drawer, arrows move it. */
  picked: string | null;
  /** The board as it was before each change made while arranging, latest last. */
  history: HomeDoc[];
  /** Each block's Shuffles this session (by its id): its pick stays as shuffled until the app closes, Home left and come back to or not. */
  salts: Record<string, number>;
  /** Read for the library open, or for `root` as it opens. */
  load(force?: boolean, root?: string): Promise<HomeDoc | null>;
  start(preset: PresetId): void;
  setArranging(on: boolean): void;
  pick(id: string | null): void;
  undo(): void;
  addBlock(type: BlockType, where?: { x: number; y: number }): string | null;
  moveBlock(id: string, x: number, y: number, cols?: number): void;
  resizeBlock(id: string, w: number, h: number, cols?: number): void;
  updateBlock(id: string, patch: Partial<Block>): void;
  removeBlock(id: string): void;
  addSticker(s: HomeSticker): void;
  updateSticker(id: string, patch: Partial<HomeSticker>): void;
  removeSticker(id: string): void;
  /** A sticker to the front (over the others) or the back. */
  restack(id: string, front: boolean): void;
  setFolders(folders: FolderFilter): void;
  setOpensOn(on: HomeDoc["opensOn"]): void;
  /** Fit the board to the window (see HomeDoc.fit). */
  setFit(on: boolean): void;
  /** A sticker of the shelf fine-tuned: wherever it is on a Home, its new picture. */
  replaceArt(blob: string, src: { blob: string }, aspect: number): Promise<void>;
  /** The screen gone to or left just now, remembered for "Where you were". */
  leftFor(screen: string): void;
  /** A block's next pick (its Shuffle). */
  shuffle(id: string): void;
  follow(pairs: [string, string][]): void;
  /** Folders, albums and pictures gone for good, out of its filters and pins. */
  forget(gone: (key: string) => boolean): void;
  /**
   * Tags, people or artists renamed, merged or gone: its filters (and its charts' tag folders) go by what they are now.
   * Gives back what takes the change back (on every device's Home).
   */
  refer(of: "tags" | "people" | "artists", to: (id: string) => string | null, folder?: (type: string) => string | null): () => void;
}

/** How many columns this device's board has. */
export const homeCols = HOME_DEVICE === "phone" ? NARROW_COLS : COLS;

/** The Homes a library can have: each device's own. */
const DEVICES = [undefined, "phone", "tablet"] as const;

/** One change of the other devices' Homes at a time: a second, quick one reads what the first wrote. */
let othersBusy: Promise<unknown> = Promise.resolve();

/**
 * The Homes of the library's other devices changed too (what they hold follows the library), kept
 * as they are otherwise. Resolves to what each was before, for taking the change back.
 */
function changeOtherHomes(root: string, change: (d: HomeDoc, device: string) => HomeDoc): Promise<Map<string, HomeDoc>> {
  const run = async () => {
    const before = new Map<string, HomeDoc>();
    for (const device of DEVICES) {
      if (device === HOME_DEVICE) continue;
      const raw = await Promise.resolve()
        .then(() => api.homeLoad(root, device))
        .catch(() => null);
      if (!raw || typeof raw !== "object" || !Array.isArray((raw as HomeDoc).blocks)) continue;
      const doc = upgrade({ ...emptyDoc(), ...(raw as Partial<HomeDoc>) });
      const next = change(doc, device ?? "");
      if (JSON.stringify(next) === JSON.stringify(doc)) continue;
      before.set(device ?? "", doc);
      await Promise.resolve(api.homeSave(root, next, device)).catch(() => {});
    }
    return before;
  };
  const p = othersBusy.then(run, run);
  othersBusy = p.catch(() => {});
  return p;
}

/**
 * The folders each device's Home names in its folder filter: reconciling looks for their files when
 * one is renamed outside the app, so the filter follows it (else a folder kept off the Home would
 * show again under its new name).
 */
export async function homeFilterFolders(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const device of DEVICES) {
    const doc = device === HOME_DEVICE ? await useHome.getState().load().catch(() => null) : ((await Promise.resolve().then(() => api.homeLoad(root, device)).catch(() => null)) as Partial<HomeDoc> | null);
    const list = doc?.folders?.list;
    if (Array.isArray(list)) out.push(...list.filter((f): f is string => typeof f === "string" && !!f));
  }
  return out;
}

/** The pictures of the sticker shelf on the Homes of every device (and what ⌘Z brings back on this one). Throws when one can't be read. */
export async function homeStickerFiles(root: string): Promise<Set<string>> {
  await othersBusy;
  const used = new Set<string>();
  const add = (doc: Partial<HomeDoc> | null) => {
    for (const s of doc?.stickers ?? []) if (s.src && "blob" in s.src) used.add(s.src.blob);
  };
  const { doc, docRoot, history } = useHome.getState();
  const mine = docRoot === root && doc;
  if (mine) [doc, ...history].forEach(add);
  for (const device of DEVICES) if (device !== HOME_DEVICE || !mine) add((await api.homeLoad(root, device)) as Partial<HomeDoc> | null);
  return used;
}

/** The library whose Home could not be read was already said so. */
let toldFor: string | null = null;

const homeSave = debounced("home", 400, async (root) => {
  const { doc, docRoot } = useHome.getState();
  if (doc && docRoot === root) await api.homeSave(root, doc, HOME_DEVICE);
}, "The Home");

export const useHome = create<HomeState>((set, get) => {
  /** A change to the board, kept with the library soon; while arranging, one ⌘Z takes back. */
  const change = (fn: (d: HomeDoc) => HomeDoc, undoable = true) => {
    const d = get().doc;
    if (!d || get().docRoot !== useStore.getState().root) return;
    set({ doc: fn(d), fresh: false, history: undoable && get().arranging ? [...get().history.slice(-49), d] : get().history });
    homeSave.schedule(get().docRoot!);
  };
  /** What the Home refers to changed (a folder renamed, a person gone): on the board, and on what ⌘Z brings back. */
  const throughout = (fn: (d: HomeDoc) => HomeDoc) => {
    const d = get().doc;
    if (!d) return;
    if (get().history.length) set({ history: get().history.map(fn) });
    const next = fn(d);
    if (JSON.stringify(next) !== JSON.stringify(d)) change(() => next, false);
  };
  const blocks = (fn: (b: Block[]) => Block[]) => change((d) => ({ ...d, blocks: fn(d.blocks) }));

  return {
    doc: null,
    docRoot: null,
    fresh: false,
    arranging: false,
    picked: null,
    history: [],
    salts: {},

    async load(force, opening) {
      const root = opening ?? useStore.getState().root;
      if (!root) return null;
      if (!force && get().docRoot === root && get().doc) return get().doc;
      let failed: unknown = null;
      const raw = await Promise.resolve()
        .then(() => api.homeLoad(root, HOME_DEVICE))
        .catch((e) => ((failed = e ?? new Error("unreadable")), null));
      if (!opening && useStore.getState().root !== root) return null;
      // A Home that could not be read stays unread: an empty one in its place would be saved over it.
      if (failed) {
        if (toldFor !== root) useStore.getState().toast(`The Home couldn't be read: ${String(failed)}`, "error");
        toldFor = root;
        return null;
      }
      const had = raw && typeof raw === "object" && Array.isArray((raw as HomeDoc).blocks);
      // Its version stays as read: one made by a newer Quire isn't saved back as this one's.
      const doc: HomeDoc = had ? upgrade({ ...emptyDoc(), ...(raw as Partial<HomeDoc>) }) : emptyDoc();
      set({ doc, docRoot: root, fresh: !had, arranging: false, history: [] });
      return doc;
    },

    start(preset) {
      const blocks = presetBlocks(preset);
      // On a phone or a tablet, what can be there, each put in the first gap it fits, for its width.
      const here = HOME_DEVICE ? readingOrder(blocks.filter((b) => MOBILE_KINDS.includes(b.type))).reduce<Block[]>((placed, b) => add(placed, b.type, undefined, homeCols).blocks, []) : blocks;
      change((d) => ({ ...d, blocks: here }));
    },

    setArranging(on) {
      set({ arranging: on, picked: null, history: on ? get().history : [] });
    },

    pick(id) {
      set({ picked: id });
    },

    undo() {
      const h = get().history;
      if (!h.length) return;
      const prev = h[h.length - 1];
      change(() => prev, false);
      set({ history: h.slice(0, -1) });
    },

    addBlock(type, where) {
      let id: string | null = null;
      blocks((b) => {
        const r = add(b, type, where, homeCols);
        id = r.id;
        return r.blocks;
      });
      return id;
    },

    moveBlock(id, x, y, cols) {
      const b = get().doc?.blocks.find((o) => o.id === id);
      if (b && (b.x !== x || b.y !== y)) blocks((all) => move(all, id, x, y, cols));
    },

    resizeBlock(id, w, h, cols) {
      const b = get().doc?.blocks.find((o) => o.id === id);
      if (b && (b.w !== w || b.h !== h)) blocks((all) => resize(all, id, w, h, cols));
    },

    updateBlock(id, patch) {
      blocks((all) =>
        all.map((b) => {
          if (b.id !== id) return b;
          const next = { ...b, ...patch };
          // Choosing again what a filter was narrowed by (it had gone) makes it show pictures again.
          if (patch.filter) next.filter = chosenAgain(b.filter, patch.filter);
          if (patch.numbers) next.numbers = patch.numbers.map((n) => (n.filter ? { ...n, filter: chosenAgain(b.numbers?.find((o) => o.id === n.id)?.filter, n.filter) } : n));
          return next;
        }),
      );
    },

    removeBlock(id) {
      // The rest close up behind it.
      blocks((all) => settle(all.filter((b) => b.id !== id)));
      if (get().picked === id) set({ picked: null });
    },

    addSticker(st) {
      change((d) => ({ ...d, stickers: [...(d.stickers ?? []), st] }));
      set({ picked: st.id });
    },

    updateSticker(id, patch) {
      change((d) => ({ ...d, stickers: (d.stickers ?? []).map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
    },

    removeSticker(id) {
      change((d) => ({ ...d, stickers: (d.stickers ?? []).filter((s) => s.id !== id) }));
      if (get().picked === id) set({ picked: null });
    },

    restack(id, front) {
      change((d) => {
        const list = d.stickers ?? [];
        const s = list.find((x) => x.id === id);
        const rest = list.filter((x) => x.id !== id);
        return s ? { ...d, stickers: front ? [...rest, s] : [s, ...rest] } : d;
      });
    },

    setFolders(folders) {
      change((d) => ({ ...d, folders }));
    },

    setOpensOn(opensOn) {
      change((d) => ({ ...d, opensOn }));
    },

    setFit(fit) {
      change((d) => ({ ...d, fit: fit || undefined }), false);
    },

    leftFor(screen) {
      change((d) => ({ ...d, last: { screen, at: Date.now() } }), false);
    },

    shuffle(id) {
      const salts = get().salts;
      set({ salts: { ...salts, [id]: (salts[id] ?? 0) + 1 } });
    },

    follow(pairs) {
      const root = useStore.getState().root;
      if (root) void changeOtherHomes(root, (o) => followMoves(o, pairs));
      throughout((d) => followMoves(d, pairs));
    },

    forget(gone) {
      const root = useStore.getState().root;
      if (root) void changeOtherHomes(root, (o) => forgetGone(o, gone));
      throughout((d) => forgetGone(d, gone));
    },

    async replaceArt(blob, src, aspect) {
      const root = useStore.getState().root;
      const swap = (d: HomeDoc): HomeDoc => (d.stickers?.some((s) => s.src && "blob" in s.src && s.src.blob === blob) ? { ...d, stickers: d.stickers.map((s) => (s.src && "blob" in s.src && s.src.blob === blob ? { ...s, src, aspect } : s)) } : d);
      throughout(swap);
      if (root) await changeOtherHomes(root, swap);
    },

    refer(of, to, folder) {
      const root = useStore.getState().root;
      const others = root ? changeOtherHomes(root, (o) => followIds(o, of, to, folder)) : Promise.resolve(new Map<string, HomeDoc>());
      const d = get().doc;
      const before = get().history;
      throughout((x) => followIds(x, of, to, folder));
      const after = get().history;
      return () => {
        // What the references were before, put back on the blocks and stickers that held them; the rest of the board as it is now.
        if (d) change((now) => restoreRefs(now, d), false);
        set({ history: get().history.map((h) => (after.includes(h) ? before[after.indexOf(h)] : h)) });
        if (root)
          void others.then((theirs) =>
            changeOtherHomes(root, (o, device) => {
              const was = theirs.get(device);
              return was ? restoreRefs(o, was) : o;
            }),
          );
      };
    },
  };
});

// The Home's folders, sources and pinned pictures (this device's and the other devices' Homes) go
// with the files they are of, and let go of those gone for good.
onLibrary({
  name: "The Home",
  moved: ({ pairs }) => useHome.getState().follow(pairs),
  forgotten: ({ gone }) => useHome.getState().forget(gone),
});

/** The screens "Where you were" goes back to. */
export const REMEMBERED = new Set(["browse", "albums", "dupes", "files", "tags", "people", "artists", "find", "scrapbook"]);

useStore.subscribe((s, prev) => {
  // Another library: its own Home (unless it was read as the library opened).
  if (s.root !== prev.root) {
    if (useHome.getState().docRoot !== s.root) useHome.setState({ doc: null, docRoot: null, fresh: false, arranging: false, history: [] });
  }
  // The list screen gone to, or left just now, remembered for "Where you were".
  else if (s.screen !== prev.screen) {
    const was = [s.screen, prev.screen].find((x) => REMEMBERED.has(x));
    if (was) useHome.getState().leftFor(was);
  }
});

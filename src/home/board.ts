import type { PictureFilter } from "../components/PictureFilters";
import type { CustomSticker, ScrapDoc, StickerSource } from "../scrapbook/model";

/**
 * The Home's board: blocks on a grid of twelve columns, each a window onto the library with its
 * action a key away, placed and sized by the reader. Kept with the library (see store.ts). Pure:
 * the kinds of block, the presets to start from, and where blocks go when one moves, grows or comes.
 */

export type BlockType =
  | "sort"
  | "import"
  | "who"
  | "faces"
  | "dupes"
  | "series"
  | "findnew"
  | "artists"
  | "basket"
  | "shared"
  | "reading"
  | "viewed"
  | "last"
  | "jumpin"
  | "onthisday"
  | "source"
  | "slideshow"
  | "picture"
  | "scrapbook"
  | "board"
  | "boards"
  | "activity"
  | "drive"
  | "backup"
  | "shortcuts"
  | "theme"
  | "stat";

/** What a number on the Home counts. */
export type Measure = "pictures" | "videos" | "albums" | "size" | "viewed" | "read" | "time" | "people" | "characters" | "tags" | "artists";
/**
 * One number of a statistic: what it counts, of which pictures (its own filters), as the count
 * or as a share (of the library's, for pictures and videos; of the pictures counted, for viewed; of
 * the albums, for read), under its own words. `period`: time spent over the last week or month only.
 */
export interface StatLine {
  id: string;
  measure: Measure;
  share?: boolean;
  caption?: string;
  filter?: BlockFilter;
  period?: "week" | "month";
}
/** What a chart splits the library by. */
export type Breakdown = "types" | "folders" | "ratings" | "added" | "tags" | "people" | "artists" | "kinds" | "time";
/** A chart: what it splits by, drawn how; `bytes`: by room on the drive, not by how many; `tagType`: the tag folder shown; `who`: people, characters or both. */
export interface StatChart {
  of: Breakdown;
  as: "pie" | "bars" | "line";
  bytes?: boolean;
  tagType?: string;
  who?: "person" | "character";
}
/** The shapes each split can take, the first its own. */
export const CHART_SHAPES: Record<Breakdown, StatChart["as"][]> = {
  types: ["pie", "bars"],
  folders: ["pie", "bars"],
  ratings: ["bars", "pie"],
  added: ["line", "bars"],
  tags: ["bars", "pie"],
  people: ["bars", "pie"],
  artists: ["bars", "pie"],
  kinds: ["pie", "bars"],
  time: ["line", "bars"],
};
export const MEASURES: Record<Measure, { name: string; caption: string; share?: string; filtered?: boolean }> = {
  pictures: { name: "Pictures", caption: "pictures", share: "of the pictures", filtered: true },
  videos: { name: "Videos", caption: "videos", share: "of the videos", filtered: true },
  albums: { name: "Albums", caption: "albums" },
  size: { name: "Size on the drive", caption: "of pictures and videos", filtered: true },
  viewed: { name: "Viewed", caption: "viewed", share: "viewed", filtered: true },
  read: { name: "Albums read", caption: "albums read", share: "of the albums read" },
  time: { name: "Time spent", caption: "looking", filtered: true },
  people: { name: "People", caption: "people" },
  characters: { name: "Characters", caption: "characters" },
  tags: { name: "Tags", caption: "tags" },
  artists: { name: "Artists", caption: "artists" },
};
export const BREAKDOWNS: Record<Breakdown, { name: string; filtered?: boolean; sized?: boolean }> = {
  types: { name: "File types", filtered: true, sized: true },
  folders: { name: "Top folders", filtered: true, sized: true },
  ratings: { name: "Ratings", filtered: true },
  added: { name: "Added over time", filtered: true },
  tags: { name: "Tags, by how much carries each", filtered: true },
  people: { name: "People, by their pictures", filtered: true },
  artists: { name: "Artists, by their works", filtered: true },
  kinds: { name: "People and characters" },
  time: { name: "Time spent, by week" },
};
/** A statistic's numbers as it comes, and the chart it starts with when it is made one. */
export const DEFAULT_NUMBERS: StatLine[] = [
  { id: "a", measure: "pictures" },
  { id: "b", measure: "videos" },
  { id: "c", measure: "albums" },
  { id: "d", measure: "people" },
];
export const DEFAULT_CHART: StatChart = { of: "types", as: "pie" };

/**
 * Which pictures a block shows: Browse's filters (tags, people, artists, rating, folders, type,
 * where, words), or one album's pages (`album`, its key; otherwise album pages are left out, as in
 * Browse).
 */
export type BlockFilter = Partial<PictureFilter> & {
  album?: string;
  /** What it was narrowed by (a tag, a person, an artist, an album or folders) is gone: it shows nothing until chosen again, not everything. */
  gone?: true;
};

/** How a block chose its pictures before it had filters: one tag, person, artist, album or folder. */
type OldSource = { kind: "everything" | "tag" | "person" | "artist" | "album" | "folder"; id?: string };

export interface Block {
  id: string;
  type: BlockType;
  /** In grid cells: column and row of its top left, and how many of each it spans. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Its own name for it, in place of the kind's. */
  title?: string;
  filter?: BlockFilter;
  /** One picture: the one pinned (its key); else one a day from the source. */
  pinned?: string;
  /** Shortcuts: the screens on it. */
  screens?: string[];
  /** Jump in: the saved searches on it (their ids). */
  searches?: string[];
  /** A board: the one it shows (its id), or RANDOM_BOARD, a new one each time the Home opens; none, the one last changed. */
  board?: string;
  /** From extensions: the shared panel it shows. */
  panel?: string;
  /** Its name not shown: the block is all content. */
  bare?: boolean;
  /** Its pictures in a mosaic (each its own shape), where the block is big enough; else a grid. */
  layout?: "mosaic";
  /** Its pictures in at most this many rows, however tall the block: fewer, bigger ones. */
  maxRows?: number;
  /** Pictures: a random handful of them (shuffled for more); else the newest first. */
  order?: "random";
  /** A statistic: the chart it shows; without one, its numbers, one after the other (`DEFAULT_NUMBERS` if none are set). */
  chart?: StatChart;
  numbers?: StatLine[];
}

/** Which folders the Home's pictures may come from: all, all but these, or only these. */
export interface FolderFilter {
  mode: "all" | "hide" | "only";
  list: string[];
}

/**
 * A sticker on the Home, anywhere over the board: one picked (`src`), or a random one (`random`),
 * a new one each time the Home opens, from built-in categories and/or the reader's own cut-outs
 * (those cut from pictures its filter lets through). A random one is never the same as another
 * sticker on the Home (picked or random) while there are others to pick, unless `repeats`.
 */
export interface HomeSticker {
  id: string;
  src?: StickerSource;
  random?: { categories?: string[]; filter?: BlockFilter; repeats?: boolean };
  /** Height over width (a random one's is its pick's). */
  aspect: number;
  /** "original", or a theme's look. */
  look: string;
  outline: boolean;
  flip?: boolean;
  /** Its middle: across the board (a fraction of its width) and down it (in rows of the grid). */
  x: number;
  y: number;
  /** Its width, a fraction of the board's. */
  w: number;
  rot: number;
}

/** "Mine": a random sticker's category for the reader's own cut-outs. */
export const MINE = "mine";

export interface HomeDoc {
  version: 1;
  blocks: Block[];
  stickers?: HomeSticker[];
  folders: FolderFilter;
  /** What the library opens on. */
  opensOn: "home" | "sort" | "last";
  /** Fit: the rows stretch so the board fills the window, once every block fits at the smallest row. */
  fit?: boolean;
  /** The screen last left for good, for "Where you were" and opening there. */
  last?: { screen: string; at: number };
}

export const COLS = 12;
/** A window too narrow for twelve (and the phone's board): half as many, the blocks following in reading order. A tablet's has all twelve. */
export const NARROW_COLS = 6;

/** The kinds of block that can be on a phone's or a tablet's Home: what shows what it can do there. */
export const MOBILE_KINDS: BlockType[] = ["sort", "findnew", "basket", "shared", "reading", "viewed", "last", "jumpin", "onthisday", "source", "slideshow", "picture", "activity", "shortcuts", "theme", "stat"];

export type BlockGroup = "work" | "pickup" | "rediscover" | "stats" | "status" | "utility";
export const GROUPS: { id: BlockGroup; name: string }[] = [
  { id: "work", name: "Work waiting" },
  { id: "pickup", name: "Pick up" },
  { id: "rediscover", name: "Rediscover" },
  { id: "stats", name: "Statistics" },
  { id: "status", name: "Status" },
  { id: "utility", name: "Shortcuts" },
];

export interface Kind {
  name: string;
  about: string;
  group: BlockGroup;
  /** Its size when it comes, and the least it can be. */
  w: number;
  h: number;
  minW: number;
  minH: number;
  /** Its pictures can be narrowed with filters. */
  sourced?: boolean;
}

export const KINDS: Record<BlockType, Kind> = {
  sort: { name: "Waiting to sort", about: "What has come in and waits to be filed, newest first; Sort starts on it.", group: "work", w: 6, h: 5, minW: 3, minH: 3 },
  import: { name: "Import", about: "Bring pictures in from a card, a phone or a folder.", group: "work", w: 3, h: 2, minW: 2, minH: 2 },
  who: { name: "Who is this?", about: "Faces found that nobody has named yet, in groups.", group: "work", w: 3, h: 3, minW: 2, minH: 2 },
  faces: { name: "Faces to check", about: "Faces that look like someone named, and faces given someone that look like none of theirs.", group: "work", w: 3, h: 3, minW: 2, minH: 2 },
  dupes: { name: "Duplicates", about: "The groups the last duplicate check found.", group: "work", w: 4, h: 3, minW: 3, minH: 2 },
  series: { name: "Series to keep?", about: "Pictures waiting to sort that look like others: kept together, they are a series.", group: "work", w: 4, h: 3, minW: 3, minH: 2 },
  findnew: { name: "New on Find", about: "What your saved searches found since you last looked.", group: "work", w: 6, h: 3, minW: 3, minH: 2 },
  artists: { name: "New artists", about: "The latest to come in with what you imported.", group: "work", w: 3, h: 3, minW: 2, minH: 2 },
  basket: { name: "In the basket", about: "Works you put in Find's basket, a row per platform under its logo.", group: "work", w: 6, h: 3, minW: 2, minH: 2 },
  shared: { name: "From extensions", about: "What extensions share on the Home: a panel they fill together, each in a row under its icon.", group: "work", w: 6, h: 3, minW: 2, minH: 2 },
  reading: { name: "Continue reading", about: "The albums you were reading, at the page you got to.", group: "pickup", w: 3, h: 4, minW: 2, minH: 3 },
  viewed: { name: "Recently viewed", about: "What you looked at last.", group: "pickup", w: 6, h: 3, minW: 2, minH: 2 },
  last: { name: "Where you were", about: "The screen you were on when you left.", group: "pickup", w: 3, h: 2, minW: 2, minH: 2 },
  jumpin: { name: "Jump in", about: "Saved searches you pick, from any platform: one click runs it in Find.", group: "pickup", w: 4, h: 2, minW: 2, minH: 2 },
  onthisday: { name: "On this day", about: "Pictures from this day in other years.", group: "rediscover", w: 6, h: 4, minW: 3, minH: 2, sourced: true },
  source: { name: "Pictures", about: "Pictures of the library, the newest first or a random handful (shuffle for more), narrowed by Browse's filters (tags, people, artists, rating, folders and more) or one album: your favourites, a person, a folder.", group: "rediscover", w: 6, h: 4, minW: 2, minH: 2, sourced: true },
  slideshow: { name: "Slideshow", about: "One picture at a time, changing slowly; Play opens them full screen.", group: "rediscover", w: 4, h: 5, minW: 2, minH: 3, sourced: true },
  picture: { name: "One picture", about: "A picture you pin, or a new one each day.", group: "rediscover", w: 3, h: 4, minW: 2, minH: 2, sourced: true },
  scrapbook: { name: "Scrapbook", about: "The album covers you made in the Scrapbook.", group: "rediscover", w: 6, h: 4, minW: 2, minH: 3 },
  board: { name: "A board", about: "One of your Scrapbook boards, large: the one last changed, one you pick, or a random one. Click it to work on it.", group: "pickup", w: 6, h: 4, minW: 2, minH: 2 },
  boards: { name: "Boards", about: "Your Scrapbook boards, the last changed first, and a button that starts a new one.", group: "pickup", w: 6, h: 3, minW: 3, minH: 2 },
  activity: { name: "Activity", about: "What is running, with pause and stop.", group: "status", w: 4, h: 3, minW: 3, minH: 2 },
  drive: { name: "The drive", about: "Space left on the library's drive, and its health.", group: "status", w: 3, h: 2, minW: 2, minH: 2 },
  backup: { name: "Backup", about: "When the library was last backed up.", group: "status", w: 3, h: 2, minW: 2, minH: 2 },
  shortcuts: { name: "Shortcuts", about: "Buttons to the screens you use most.", group: "utility", w: 3, h: 3, minW: 2, minH: 2 },
  theme: { name: "Theme", about: "The app's look, each theme shown in its own: pick one here. Its key goes to the next.", group: "utility", w: 4, h: 3, minW: 2, minH: 2 },
  stat: { name: "A statistic", about: "The library in figures: numbers (pictures, videos, albums, people, tags, size, what you viewed, time spent; as counts or shares, of the pictures you choose), or a chart of it split up (file types, folders, ratings, tags, people, artists, added over time, time spent) as a pie, bars or a line.", group: "stats", w: 4, h: 3, minW: 2, minH: 2, sourced: true },
};

/**
 * Boards in a strip `along` pixels long and `across` deep, each whole in its own shape (`shapes`: its
 * length along the strip over its depth), all equally deep: as many as fit at a fair size (`least` of
 * the depth at the least), the first ones first; fewer and larger when there isn't room for more; one
 * alone made smaller to fit. How many, and how deep they are.
 */
export function boardStrip(shapes: number[], along: number, across: number, gap = 8, least = 0.55): { n: number; depth: number } {
  const floor = Math.min(across, Math.max(60, across * least));
  for (let n = shapes.length; n >= 1; n--) {
    const length = shapes.slice(0, n).reduce((sum, a) => sum + a, 0);
    const depth = Math.min(across, (along - gap * (n - 1)) / length);
    if (depth >= floor || n === 1) return { n, depth: Math.max(0, depth) };
  }
  return { n: 0, depth: across };
}

/** A board block's pick that changes: a new board each time the Home opens. */
export const RANDOM_BOARD = "random";

/** The screens a Shortcuts block can hold, and the ones it starts with. */
export const SHORTCUT_SCREENS = ["browse", "albums", "dupes", "files", "tags", "people", "artists", "scrapbook", "find"] as const;
export const DEFAULT_SHORTCUTS = ["browse", "albums", "people", "find"];

export type PresetId = "sorting" | "reading" | "collector" | "gallery" | "everything";
type Spot = Omit<Block, "id">;
const at = (type: BlockType, x: number, y: number, w: number, h: number, more: Partial<Spot> = {}): Spot => ({ type, x, y, w, h, ...more });

export const PRESETS: { id: PresetId; name: string; about: string; blocks: Spot[] }[] = [
  {
    id: "everything",
    name: "Everything",
    about: "Every kind of block, to keep what you like.",
    blocks: [
      at("sort", 0, 0, 6, 5),
      at("who", 6, 0, 3, 3),
      at("reading", 9, 0, 3, 3),
      at("onthisday", 6, 3, 6, 5),
      at("activity", 0, 5, 3, 3),
      at("stat", 3, 5, 3, 3),
      at("findnew", 0, 8, 6, 3),
      at("dupes", 6, 8, 3, 3),
      at("faces", 9, 8, 3, 3),
      at("stat", 0, 11, 6, 4, { chart: { of: "types", as: "pie" } }),
      at("slideshow", 6, 11, 3, 4),
      at("picture", 9, 11, 3, 4),
      at("viewed", 0, 15, 6, 3),
      at("source", 6, 15, 6, 3, { title: "Newest" }),
      at("source", 0, 18, 6, 3, { title: "Favourites", filter: { minRating: 8 }, order: "random" }),
      at("scrapbook", 6, 18, 6, 3),
      at("source", 0, 21, 4, 3, { title: "A random handful", order: "random" }),
      at("series", 4, 21, 4, 3),
      at("artists", 8, 21, 4, 3),
      at("import", 0, 24, 3, 2),
      at("last", 3, 24, 3, 2),
      at("drive", 6, 24, 3, 2),
      at("backup", 9, 24, 3, 2),
      at("shortcuts", 0, 26, 3, 3),
      at("basket", 3, 26, 9, 3),
      at("jumpin", 0, 29, 6, 2),
      at("shared", 6, 29, 6, 3),
      at("theme", 0, 31, 6, 3),
      at("board", 6, 32, 6, 4),
      at("boards", 0, 34, 6, 3),
    ],
  },
  {
    id: "sorting",
    name: "Sorting desk",
    about: "What came in and what needs a decision: sort, name, weed out.",
    blocks: [
      at("sort", 0, 0, 7, 5),
      at("who", 7, 0, 5, 3),
      at("import", 7, 3, 2, 2),
      at("activity", 9, 3, 3, 2),
      at("series", 0, 5, 4, 3),
      at("dupes", 4, 5, 4, 3),
      at("faces", 8, 5, 4, 3),
      at("source", 0, 8, 8, 3, { title: "Newest" }),
      at("drive", 8, 8, 4, 2),
      at("backup", 8, 10, 4, 2),
    ],
  },
  {
    id: "reading",
    name: "Reading room",
    about: "Albums and manga: where you were, the covers, what you read lately.",
    blocks: [
      at("reading", 0, 0, 4, 6),
      at("scrapbook", 4, 0, 8, 6),
      at("viewed", 0, 6, 8, 3),
      at("last", 8, 6, 4, 3),
      at("source", 0, 9, 12, 3, { title: "A random handful", order: "random" }),
    ],
  },
  {
    id: "collector",
    name: "Collector",
    about: "Finding more on platforms and bringing it in.",
    blocks: [
      at("findnew", 0, 0, 8, 4),
      at("artists", 8, 0, 4, 4),
      at("basket", 0, 4, 12, 3),
      at("sort", 0, 7, 6, 4),
      at("dupes", 6, 7, 3, 4),
      at("activity", 9, 7, 3, 4),
      at("source", 0, 11, 12, 3, { title: "Newest" }),
    ],
  },
  {
    id: "gallery",
    name: "Gallery",
    about: "Just the pictures: a slideshow, this day in other years, favourites.",
    blocks: [
      at("slideshow", 0, 0, 7, 6),
      at("onthisday", 7, 0, 5, 6),
      at("source", 0, 6, 6, 4, { title: "Favourites", filter: { minRating: 8 }, order: "random" }),
      at("source", 6, 6, 6, 4, { title: "Rediscover", order: "random" }),
      at("picture", 0, 10, 4, 4),
      at("source", 4, 10, 8, 4, { title: "A random handful", order: "random" }),
    ],
  },
];

const newId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const emptyDoc = (): HomeDoc => ({ version: 1, blocks: [], folders: { mode: "all", list: [] }, opensOn: "home" });

/** A preset's blocks, each with an id of its own. */
export const presetBlocks = (id: PresetId): Block[] => (PRESETS.find((p) => p.id === id) ?? PRESETS[0]).blocks.map((b) => ({ ...b, id: newId() }));

const overlaps = (a: Block, b: Block) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The board settled: each block as high as it goes without overlapping one placed before it, in
 * reading order; the one being moved or sized (`held`) stays where it was put, and the rest make
 * room. The blocks come back in the order given.
 */
export function settle(blocks: Block[], held?: string): Block[] {
  const order = [...blocks].sort((a, b) => (a.id === held ? -1 : b.id === held ? 1 : a.y - b.y || a.x - b.x));
  const placed = new Map<string, Block>();
  for (const b of order) {
    const c = { ...b, y: b.id === held ? b.y : 0 };
    while ([...placed.values()].some((p) => overlaps(p, c))) c.y++;
    placed.set(b.id, c);
  }
  return blocks.map((b) => placed.get(b.id)!);
}

const clampTo = (b: Block, cols: number): Block => {
  const k = KINDS[b.type];
  const w = Math.max(Math.min(k.minW, cols), Math.min(cols, Math.round(b.w)));
  const h = Math.max(k.minH, Math.round(b.h));
  return { ...b, w, h, x: Math.max(0, Math.min(cols - w, Math.round(b.x))), y: Math.max(0, Math.round(b.y)) };
};

/** A block put at a cell (its top left there), the others making room. */
export function move(blocks: Block[], id: string, x: number, y: number, cols = COLS): Block[] {
  return settle(
    blocks.map((b) => (b.id === id ? clampTo({ ...b, x, y }, cols) : b)),
    id,
  );
}

/** A block made this many cells wide and high (never less than its kind allows), the others making room. */
export function resize(blocks: Block[], id: string, w: number, h: number, cols = COLS): Block[] {
  return settle(
    blocks.map((b) => (b.id === id ? clampTo({ ...b, w, h }, cols) : b)),
    id,
  );
}

/** A new block of a kind: at a cell when dropped there, else in the first gap it fits, else at the foot. */
export function add(blocks: Block[], type: BlockType, where?: { x: number; y: number }, cols = COLS): { blocks: Block[]; id: string } {
  const k = KINDS[type];
  const b: Block = { id: newId(), type, x: 0, y: 0, w: Math.min(k.w, cols), h: k.h };
  if (where) return { blocks: move([...blocks, { ...b, ...where }], b.id, where.x, where.y, cols), id: b.id };
  const bottom = Math.max(0, ...blocks.map((o) => o.y + o.h));
  for (let y = 0; y <= bottom; y++)
    for (let x = 0; x + b.w <= cols; x++) {
      const c = { ...b, x, y };
      if (!blocks.some((o) => overlaps(o, c))) return { blocks: [...blocks, c], id: b.id };
    }
  return { blocks: [...blocks, { ...b, y: bottom }], id: b.id };
}

/** The board in a narrower grid: each block half as wide (as little as its kind allows), in reading order. */
export function narrow(blocks: Block[], cols = NARROW_COLS): Block[] {
  const half = blocks.map((b) => clampTo({ ...b, x: Math.floor((b.x * cols) / COLS), w: Math.ceil((b.w * cols) / COLS) }, cols));
  return settle(half);
}

/** The blocks in reading order: top to bottom, left to right (their number keys go so). */
export const readingOrder = (blocks: Block[]): Block[] => [...blocks].sort((a, b) => a.y - b.y || a.x - b.x);

// Both in NFC: a folder macOS names decomposed must still be the one a typed (composed) name hides.
const under = (key: string, folder: string) => {
  const f = folder.normalize("NFC").replace(/\/+$/, "");
  const k = key.normalize("NFC");
  return !f || k === f || k.startsWith(`${f}/`);
};

/** Whether a picture may show on the Home, as its folders say; "only these folders" with none listed shows nothing. */
export function shownOnHome(key: string, folders: FolderFilter): boolean {
  if (folders.mode === "all") return true;
  if (!folders.list.length) return folders.mode === "hide";
  const inList = folders.list.some((f) => under(key, f));
  return folders.mode === "only" ? inList : !inList;
}

/** Whether a picture may show on the Home: in a folder its filter allows, and not in the trash. */
export function mayShowOnHome(key: string, folders: FolderFilter | undefined, trashDir: string | undefined): boolean {
  const t = trashDir?.replace(/\/+$/, "");
  if (t && under(key, t)) return false;
  return !folders || shownOnHome(key, folders);
}

/** Whether the Home is kept to some of the library's folders. */
export const keptToFolders = (folders: FolderFilter | undefined): boolean => !!folders && folders.mode !== "all" && (folders.mode === "only" || folders.list.length > 0);

/**
 * Whether a Scrapbook board may show on the Home: with no picture on it, nor a sticker cut from one,
 * out of a folder left out. One in the trash goes by where it was (`trashFrom`). A picture copied onto
 * the board says nothing of where it came from, and is let through.
 */
export function boardMayShow(board: ScrapDoc, stickers: CustomSticker[], folders: FolderFilter | undefined, trashFrom: Record<string, string> = {}): boolean {
  if (!folders || !keptToFolders(folders)) return true;
  const may = (key: string) => shownOnHome(trashFrom[key] ?? key, folders);
  return board.layers.every((l) => {
    if (l.type === "photo") return !l.item || may(l.item);
    if (l.type !== "sticker" || !("blob" in l.src)) return true;
    const { blob } = l.src;
    const from = stickers.find((s) => s.blob === blob);
    return from?.source ? may(from.source) : !from?.sourceGone;
  });
}

/** Whether a key is `from` or inside it: a folder's file, or a page of a PDF (`book.pdf#3`). */
export const keyUnder = (key: string, from: string) => key === from || key.startsWith(`${from}/`) || key.startsWith(`${from}#`);

/** A key that is gone: itself, or the PDF its page (`book.pdf#3`) belongs to. */
export const goneKey = (gone: (key: string) => boolean, key: string) => gone(key) || (key.includes("#") && gone(key.slice(0, key.indexOf("#"))));

/** The doc with every key and folder it holds following pictures and folders moved (`pairs`: from, to). */
export function followMoves(doc: HomeDoc, pairs: [string, string][]): HomeDoc {
  const moved = (k: string) => {
    const p = pairs.find(([from]) => keyUnder(k, from));
    return p ? p[1] + k.slice(p[0].length) : k;
  };
  const keyed = (f: BlockFilter | undefined) => f && { ...f, ...(f.folders ? { folders: f.folders.map(moved) } : {}), ...(f.album ? { album: moved(f.album) } : {}) };
  return {
    ...doc,
    folders: { ...doc.folders, list: doc.folders.list.map(moved) },
    blocks: doc.blocks.map((b) => ({ ...b, filter: keyed(b.filter), pinned: b.pinned && moved(b.pinned), ...(b.numbers ? { numbers: b.numbers.map((n) => (n.filter ? { ...n, filter: keyed(n.filter) } : n)) } : {}) })),
    ...(doc.stickers ? { stickers: doc.stickers.map((s) => (s.random?.filter ? { ...s, random: { ...s.random, filter: keyed(s.random.filter) } } : s)) } : {}),
  };
}

/**
 * A board with the tags, people or artists in its filters as they are called now (`to`: an id's new
 * one, null when it is gone: renamed, merged, moved to another folder, deleted), and its charts' tag
 * folders (`folder`: a folder's new name, null when it is gone).
 */
export function followIds(doc: HomeDoc, of: "tags" | "people" | "artists", to: (id: string) => string | null, folder: (type: string) => string | null = (t) => t): HomeDoc {
  const list = (ids: string[] | undefined) => ids && [...new Set(ids.flatMap((id) => to(id) ?? []))];
  // A list whose every id is gone is not "no filter" (that would show every picture): the filter shows nothing until chosen again.
  const emptied = (before: string[] | undefined, after: string[] | undefined) => !!before?.length && !after?.length;
  const keyed = (f: BlockFilter | undefined): BlockFilter | undefined => {
    if (!f) return f;
    if (of !== "tags") {
      if (!f[of]) return f;
      const after = list(f[of]);
      return { ...f, [of]: after, ...(emptied(f[of], after) ? { gone: true as const } : {}) };
    }
    if (!f.tags && !f.tagsOut) return f;
    const tags = list(f.tags);
    const tagsOut = list(f.tagsOut);
    // Only the tags wanted going empty widens the pick; tags left out going empty narrows nothing.
    return { ...f, ...(f.tags ? { tags } : {}), ...(f.tagsOut ? { tagsOut } : {}), ...(emptied(f.tags, tags) ? { gone: true as const } : {}) };
  };
  return {
    ...doc,
    blocks: doc.blocks.map((b) => {
      const chart = of === "tags" && b.chart?.tagType ? { ...b.chart, tagType: folder(b.chart.tagType) ?? undefined } : b.chart;
      return { ...b, filter: keyed(b.filter), ...(chart ? { chart } : {}), ...(b.numbers ? { numbers: b.numbers.map((n) => (n.filter ? { ...n, filter: keyed(n.filter) } : n)) } : {}) };
    }),
    ...(doc.stickers ? { stickers: doc.stickers.map((s) => (s.random?.filter ? { ...s, random: { ...s.random, filter: keyed(s.random.filter) } } : s)) } : {}),
  };
}

/**
 * A board with what is gone for good taken out: folders in its filters, an album filtered on, a
 * pinned picture (a PDF's page goes with its PDF). A filter left with nothing of what it was
 * narrowed by shows nothing, not everything.
 */
export function forgetGone(doc: HomeDoc, gone: (key: string) => boolean): HomeDoc {
  const keep = (f: BlockFilter | undefined) => {
    if (!f) return f;
    const { album, ...rest } = f;
    const folders = f.folders?.filter((x) => !gone(x));
    const lost = (!!album && gone(album)) || (!!f.folders?.length && !folders?.length);
    return { ...rest, ...(folders ? { folders } : {}), ...(album && !gone(album) ? { album } : {}), ...(lost ? { gone: true as const } : {}) };
  };
  return {
    ...doc,
    folders: { ...doc.folders, list: doc.folders.list.filter((x) => !gone(x)) },
    blocks: doc.blocks.map((b) => ({ ...b, filter: keep(b.filter), pinned: b.pinned && !goneKey(gone, b.pinned) ? b.pinned : undefined, ...(b.numbers ? { numbers: b.numbers.map((n) => (n.filter ? { ...n, filter: keep(n.filter) } : n)) } : {}) })),
    ...(doc.stickers ? { stickers: doc.stickers.map((s) => (s.random?.filter ? { ...s, random: { ...s.random, filter: keep(s.random.filter) } } : s)) } : {}),
  };
}

/**
 * A board with the filters (and charts' tag folders) of the blocks and stickers `was` had put back
 * (by id): taking back a `followIds`, the rest of the board as it is now.
 */
export function restoreRefs(doc: HomeDoc, was: HomeDoc): HomeDoc {
  const block = new Map(was.blocks.map((b) => [b.id, b]));
  const sticker = new Map((was.stickers ?? []).map((x) => [x.id, x]));
  return {
    ...doc,
    blocks: doc.blocks.map((b) => {
      const o = block.get(b.id);
      return o ? { ...b, filter: o.filter, chart: o.chart, numbers: o.numbers } : b;
    }),
    ...(doc.stickers ? { stickers: doc.stickers.map((x) => (sticker.get(x.id)?.random ? { ...x, random: sticker.get(x.id)!.random } : x)) } : {}),
  };
}

/**
 * A filter edited after one went `gone`: a real change of what it narrows by is a new choice, so
 * it shows pictures again; touching nothing else keeps it empty.
 */
export function chosenAgain(before: BlockFilter | undefined, after: BlockFilter | undefined): BlockFilter | undefined {
  if (!after?.gone) return after;
  const { gone: _a, ...was } = before ?? {};
  const { gone: _b, ...now } = after;
  void _a;
  void _b;
  return JSON.stringify(was) === JSON.stringify(now) ? after : now;
}

/** A board as kept, made current: a block's one source (before filters) becomes its filter. */
/** The kinds of block that Pictures took the place of, and how each is set up as one. */
const MERGED: Record<string, { title: string; as: Partial<Block>; filter?: BlockFilter }> = {
  newest: { title: "Newest", as: {} },
  random: { title: "A random handful", as: { order: "random" } },
  favourites: { title: "Favourites", as: { order: "random" }, filter: { minRating: 8 } },
  unseen: { title: "Rediscover", as: { order: "random" } },
};

export function upgrade(doc: HomeDoc): HomeDoc {
  const toFilter = (s: OldSource): BlockFilter | undefined => {
    if (!s.id) return undefined;
    switch (s.kind) {
      case "tag":
        return { tags: [s.id] };
      case "person":
        return { people: [s.id] };
      case "artist":
        return { artists: [s.id] };
      case "album":
        return { album: s.id };
      case "folder":
        return { folders: [s.id] };
    }
    return undefined;
  };
  return {
    ...doc,
    blocks: doc.blocks.map((was) => {
      // Newest, a random handful, favourites and not seen in a while were kinds of their own: each is Pictures, set up so.
      const merged = MERGED[(was as { type: string }).type];
      // (Its own rating from before filters is taken in below, in place of the one it came with.)
      const b = merged ? ({ ...was, title: was.title ?? merged.title, ...merged.as, type: "source", ...(merged.filter && (was as { minRating?: number }).minRating == null ? { filter: { ...merged.filter, ...was.filter } } : {}) } as Block) : was;
      // "Hide when empty" is gone: it left holes in the board.
      const { hideEmpty: _gone, ...kept } = b as Block & { hideEmpty?: boolean };
      const old = kept as Block & { source?: OldSource; minRating?: number };
      if (!old.source && old.minRating == null) return kept;
      const { source, minRating, ...rest } = old;
      const filter = { ...(source ? toFilter(source) : {}), ...(minRating != null ? { minRating } : {}), ...rest.filter };
      return Object.keys(filter).length ? { ...rest, filter } : rest;
    }),
  };
}

/**
 * Pictures from this day in earlier years (by when each was made or last changed), newest year
 * first; `days` either side widens it (this week, this month).
 */
export function onThisDay<T extends { modified: number }>(items: T[], now = new Date(), days = 0): { year: number; items: T[] }[] {
  const byYear = new Map<number, T[]>();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  for (const it of items) {
    const d = new Date(it.modified);
    if (d.getFullYear() >= now.getFullYear()) continue;
    const apart = Math.abs(Math.round((new Date(now.getFullYear(), d.getMonth(), d.getDate()).getTime() - day) / 86_400_000));
    if (Math.min(apart, 365 - apart) > days) continue;
    byYear.set(d.getFullYear(), [...(byYear.get(d.getFullYear()) ?? []), it]);
  }
  return [...byYear.entries()].sort((a, b) => b[0] - a[0]).map(([year, list]) => ({ year, items: list }));
}

/** How many days off this day (either way, any earlier year) the nearest picture is; none when no picture is from an earlier year. */
export function nearestDay<T extends { modified: number }>(items: T[], now = new Date()): number | null {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let best: number | null = null;
  for (const it of items) {
    const d = new Date(it.modified);
    if (d.getFullYear() >= now.getFullYear()) continue;
    const apart = Math.abs(Math.round((new Date(now.getFullYear(), d.getMonth(), d.getDate()).getTime() - day) / 86_400_000));
    const off = Math.min(apart, 365 - apart);
    if (best == null || off < best) best = off;
  }
  return best;
}

/** `n` of `items` picked by a seed: the same seed, the same pick (a block keeps its handful until shuffled). */
export function pick<T>(items: T[], n: number, seed: number): T[] {
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const out = items.slice();
  const k = Math.min(n, out.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rnd() * (out.length - i));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.slice(0, k);
}

/**
 * `n` of the pictures, the same ones for a seed whatever order they come in: each ranked by a hash of
 * its key with the seed, the first taken. A picture coming or going changes only its own place (the
 * library read again, one seen leaving "Not seen in a while"), never the whole pick.
 */
export function pickStable<T extends { key: string }>(items: T[], n: number, seed: number): T[] {
  const rank = (key: string) => {
    let h = (seed ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 2654435761) >>> 0;
    h ^= h >>> 16;
    h = Math.imul(h, 2246822507) >>> 0;
    return (h ^ (h >>> 13)) >>> 0;
  };
  return items
    .map((it) => ({ it, r: rank(it.key) }))
    .sort((a, b) => a.r - b.r)
    .slice(0, n)
    .map((x) => x.it);
}

/** Today's number, for a pick that changes once a day. */
export const today = (now = new Date()) => now.getFullYear() * 1000 + Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 1).getTime()) / 86_400_000);

/** The kinds that show a grid of pictures, which can be a mosaic instead. */
const MOSAIC_KINDS: BlockType[] = ["viewed", "onthisday", "source"];
/** A mosaic needs room for a few pictures of each shape: a block at least this many cells. */
const MOSAIC_MIN = { w: 4, h: 3 };
export const canMosaic = (b: Block) => MOSAIC_KINDS.includes(b.type) && b.w >= MOSAIC_MIN.w && b.h >= MOSAIC_MIN.h;
/** The kinds whose pictures fill rows (a grid, a mosaic, a row a platform): their rows can be capped. */
export const GALLERY_KINDS: BlockType[] = [...MOSAIC_KINDS, "sort", "dupes", "series", "basket", "shared"];

/** A picture placed in a mosaic, in pixels of its box. */
export interface Tile {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Pictures (width over height, `a`) in rows that fill a W × H box, each keeping its shape: rows of
 * a picture's height (about 100 to 240 px), as many of them as need the least trimming (each row
 * filled edge to edge, then all of them stretched to the box's height, which trims the pictures a
 * little at their sides or top). None when the best still trims more than `most` (too few
 * pictures, or too small a box): a grid does better then. Kept to `maxRows`, rows are stretched no
 * further than `most` allows, and what height is left is shared above and below them.
 */
export function justify(list: { key: string; a: number }[], W: number, H: number, maxRows = Infinity, gap = 4, most = 0.15): Tile[] | null {
  if (!list.length || W < 60 || H < 60) return null;
  let best: { rows: { key: string; a: number }[][]; heights: number[]; stretch: number; trim: number } | null = null;
  const fewest = Math.max(1, Math.ceil(H / 240));
  const natural = Math.max(fewest, Math.floor(H / 100));
  const rowsMost = Math.max(1, Math.min(maxRows, natural));
  for (let r = Math.min(fewest, rowsMost); r <= rowsMost; r++) {
    const target = (H - (r - 1) * gap) / r;
    const rows: { key: string; a: number }[][] = [];
    let i = 0;
    for (let n = 0; n < r && i < list.length; n++) {
      const row: { key: string; a: number }[] = [];
      let width = 0;
      // As many as come closest to the width: always running over would leave every row too short.
      while (i < list.length) {
        const wider = width + list[i].a * target + (row.length ? gap : 0);
        if (row.length && Math.abs(wider - W) > Math.abs(width - W)) break;
        row.push(list[i]);
        width = wider;
        i++;
      }
      rows.push(row);
    }
    if (rows.length < r) continue;
    // Each row as high as fills the width exactly; then all stretched together to the box's height.
    const heights = rows.map((row) => (W - (row.length - 1) * gap) / row.reduce((s, p) => s + p.a, 0));
    const stretch = (H - (r - 1) * gap) / heights.reduce((s, h) => s + h, 0);
    const trim = Math.abs(1 - stretch);
    if (!best || trim < best.trim) best = { rows, heights, stretch, trim };
  }
  const capped = rowsMost < natural;
  if (!best || (best.trim > most && !capped)) return null;
  // Kept to `maxRows`: no taller than the most allows, and never taller than the box.
  const stretch = Math.min(1 + most, best.stretch);
  const heights = best.heights.map((h) => h * stretch);
  const tiles: Tile[] = [];
  let y = (H - heights.reduce((s, h) => s + h, 0) - (heights.length - 1) * gap) / 2;
  best.rows.forEach((row, n) => {
    const h = heights[n];
    const sum = row.reduce((s, p) => s + p.a, 0);
    let x = 0;
    for (const p of row) {
      const w = ((W - (row.length - 1) * gap) * p.a) / sum;
      tiles.push({ key: p.key, x, y, w, h });
      x += w + gap;
    }
    y += h + gap;
  });
  return tiles;
}

let mockTags: unknown = null;
/** What the library keeps of where things were and of how each screen was left, while the preview is open. */
let mockSnapshot: unknown = null;
let mockViews: unknown = null;
/** Where the engine's models are kept (null: the app's own folder). */
let mockEngineStore: string | null = null;
/** The commands answered by the fallback, each named once in the console. */
const unhandled = new Set<string>();
/** A phone's and a tablet's Homes, apart from the computer's. */
const mockDeviceHomes: Record<string, unknown> = {};
/**
 * Browser-only stand-in for the Tauri bridge, enabled with `?mock` on the
 * Vite dev server (never bundled into the app). It lets the UI be developed
 * and screenshotted in a plain browser. Media files are served from a static
 * HTTP server rooted at the fake volume (see docs/development.md, "Browser preview").
 */
import type { Library, MediaItem, VersionLink } from "../lib/types";
import { emptyDoc, presetBlocks } from "../home/board";
import { MOCK_WHO, mockPicture } from "./mockPictures.js";

/**
 * `?mock&demo`: the example library (examples/library: openly licensed art and photos, see its
 * CREDITS.md) in place of the made-up volume, set up as `npm run example` sets it up, a few
 * favourites rated: for the screenshots and the demo video (demo/). Its pictures come from the
 * file server as they are.
 */
/** The web demo: a build of the app made with VITE_DEMO (demo/web.mjs), the example library's files beside it. */
const WEB = !!import.meta.env.VITE_DEMO;
const DEMO = WEB || new URLSearchParams(location.search).has("demo");
const ROOT = DEMO ? "/Volumes/Pictures" : "/mock/testvol";
const FILES_BASE = WEB ? `${import.meta.env.BASE_URL}files/` : "http://localhost:8787/";
// The web demo opens in the look of the README's screenshots, until the visitor picks another.
if (WEB && !localStorage.getItem("quire.theme")) {
  localStorage.setItem("quire.theme", "midnight");
  localStorage.setItem("quire.mode", "dark");
}
const demoFiles: string[] = DEMO ? await fetch(`${FILES_BASE}__demo/index.json`).then((r) => r.json()) : [];
/**
 * What a demo's capture can add before the app loads (demo/kit.mjs, `init`): files for the library
 * served from elsewhere on the file server (a plugin's sample pages), and answers for the engine's
 * runs (one recorded beside such a page), or null to leave a run to the mock.
 */
const demoHooks = window as unknown as { __demoFiles?: { rel: string; from: string }[]; __demoEngine?: (args: Record<string, unknown>, src: string) => Promise<unknown> };

interface Entry {
  rel: string;
  kind: MediaItem["kind"];
  files: string[];
}

// Mirrors the generated test volume.
const testVolume: Entry[] = [
  { rel: "DCIM/100CANON/CLIP_0001.mp4", kind: "video", files: ["DCIM/100CANON/CLIP_0001.mp4"] },
  { rel: "DCIM/101CANON/CLIP_0002.mp4", kind: "video", files: ["DCIM/101CANON/CLIP_0002.mp4"] },
  { rel: "DCIM/101CANON/CLIP_0003.mp4", kind: "video", files: ["DCIM/101CANON/CLIP_0003.mp4"] },
  { rel: "DCIM/100CANON/IMG_1000.jpg", kind: "image", files: ["DCIM/100CANON/IMG_1000.jpg"] },
  { rel: "DCIM/100CANON/IMG_1001.jpg", kind: "image", files: ["DCIM/100CANON/IMG_1001.CR2", "DCIM/100CANON/IMG_1001.jpg", "DCIM/100CANON/IMG_1001.xmp"] },
  ...[1002, 1003, 1004, 1005, 1006, 1007].map((n) => ({ rel: `DCIM/100CANON/IMG_${n}.png`, kind: "image" as const, files: [`DCIM/100CANON/IMG_${n}.png`] })),
  { rel: "DCIM/100CANON/IMG_2000.CR2", kind: "raw", files: ["DCIM/100CANON/IMG_2000.CR2"] },
  ...[1008, 1009, 1010, 1011, 1012].map((n) => ({ rel: `DCIM/101CANON/IMG_${n}.png`, kind: "image" as const, files: [`DCIM/101CANON/IMG_${n}.png`] })),
  // Album folders: served from the same files as the DCIM originals (see `origin`).
  { rel: "Albums/Iceland 2025/IMG_1003.png", kind: "image", files: ["Albums/Iceland 2025/IMG_1003.png"] },
  { rel: "Albums/Iceland 2025/IMG_1005.png", kind: "image", files: ["Albums/Iceland 2025/IMG_1005.png"] },
  { rel: "Albums/Iceland 2025/CLIP_0003.mp4", kind: "video", files: ["Albums/Iceland 2025/CLIP_0003.mp4"] },
  { rel: "Albums/Birthday/IMG_1012.png", kind: "image", files: ["Albums/Birthday/IMG_1012.png"] },
  { rel: "Albums/Z%C3%BCrich%20Trip/IMG_1004.png", kind: "image", files: ["Albums/Z%C3%BCrich%20Trip/IMG_1004.png"] },
  // A deep archive tree (4 years x 12 months) to exercise the folder picker and virtualised grid.
  ...[2021, 2022, 2023, 2024].flatMap((y) =>
    Array.from({ length: 12 }, (_, m) => {
      const mm = String(m + 1).padStart(2, "0");
      return { rel: `Archive/${y}/${mm}/IMG_${y}${mm}.png`, kind: "image" as const, files: [`Archive/${y}/${mm}/IMG_${y}${mm}.png`] };
    }),
  ),
  { rel: "Albums/Caf%C3%A9%20Night/IMG_1006.png", kind: "image", files: ["Albums/Caf%C3%A9%20Night/IMG_1006.png"] },
];

const seed: Entry[] = DEMO ? [...demoFiles, ...(demoHooks.__demoFiles ?? []).map((f) => f.rel)].map((rel) => ({ rel, kind: "image", files: [rel] })) : testVolume;
const DEMO_TARGETS = [
  { id: "photos", name: "Photos", path: "Photos", hotkey: "j" },
  { id: "people", name: "People", path: "People", hotkey: "n" },
  { id: "artworks", name: "Artworks", path: "Artworks", hotkey: "q" },
];
const DEMO_RATINGS: Record<string, number> = {
  "Photos/geiranger-fjord.jpg": 10,
  "Photos/barn-owl.jpg": 9,
  "Photos/iceberg-under-the-stars.jpg": 9,
  "Photos/tokyo-neon-street.jpg": 9,
  "Photos/glen-coe-rainbow.jpg": 8,
  "Photos/snow-monkey-yawning.jpg": 8,
  "Artworks/pepper-and-carrot-flying-cover.jpg": 10,
  "Artworks/carrot-with-heart-balloons.jpg": 9,
  "Artworks/pepper-reading-in-bloom.jpg": 8,
};
let library: Library = { version: 1, targets: DEMO ? DEMO_TARGETS : [], ratings: DEMO ? DEMO_RATINGS : {}, trashDir: "_deleted", albumRoots: ["Albums"], albumRatings: {}, autoDecodeAlbumNames: false, backupDest: null, lastBackup: null, ids: {} };
let items: MediaItem[] = seed.map((e) => toItem(e.files.map((f) => `${ROOT}/${f}`), `${ROOT}/${e.rel}`, e.kind));
// Folders made with nothing in them yet (the rest are known by the files in them).
const emptyDirs = new Set<string>();
let pickCount = 0;
let mockVault = { exists: false, unlocked: false, remembered: false };
/** When the mock vault was last opened with its recovery code (vaultcmds.rs `RECOVERED`): a new passphrase may follow for ten minutes. */
let mockRecovered = 0;
const MOCK_CODE = "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789";
/** The vault's log (unlocks.rs), newest first, as the backend keeps it; a wrong try is counted till the next unlock. */
let mockUnlocks: { at: number; what: string; by: string; how?: string; device: string; kind: string; wrongBefore?: number }[] = [
  { at: Date.now() - 3 * 86_400_000, what: "unlock", by: "device", how: "faceid", device: "iPhone", kind: "iphone" },
  { at: Date.now() - 9 * 86_400_000, what: "unlock", by: "passphrase", device: "Studio Mac", kind: "mac", wrongBefore: 2 },
];
let mockWrong = 0;
/** Noted as the backend notes it; an unlock answers with the wrong tries before it. */
function mockLog(what: string, by: string): number {
  const wrong = what === "unlock" ? mockWrong : 0;
  mockUnlocks = [{ at: Date.now(), what, by, how: by === "device" ? "touchid" : undefined, device: "Mock Mac", kind: "mac", wrongBefore: wrong || undefined }, ...mockUnlocks].slice(0, 100);
  if (what === "unlock") mockWrong = 0;
  return wrong;
}
/** The backend's check of a proof (vaultcmds.rs `after_proof`); a wrong one is counted, as there. */
function mockProve(proof: { by: string; secret?: string }, forPassphrase: boolean) {
  if (proof.by === "passphrase" && proof.secret !== "mock") {
    mockWrong++;
    throw new Error("current passphrase is wrong");
  }
  if (proof.by === "recovery" && proof.secret?.toUpperCase() !== MOCK_CODE) {
    mockWrong++;
    throw new Error("recovery code is wrong");
  }
  if (proof.by === "device" && !mockVault.remembered) throw new Error("the key kept on this device doesn't open this vault");
  if (proof.by === "recovered") {
    if (!forPassphrase) throw new Error("show it's you with the passphrase or the recovery code");
    if (!mockRecovered) throw new Error("unlock with the recovery code first");
    if (Date.now() - mockRecovered > 10 * 60_000) throw new Error("the recovery code was used more than ten minutes ago: show it's you with it again");
    mockRecovered = 0;
    return "recovery";
  }
  return proof.by;
}
let mockStats: { text: string | null; open: boolean; logs: Record<string, string[]> } = { text: null, open: false, logs: {} };
// The local engine's models, as `quire-engine --models` lists them (plugins' own join them, `declareOwn`).
const mockModels: { id: string; kind: string; name: string; note: string; size: number | null; downloaded: boolean }[] = [
  { id: "base", kind: "base", name: "Text finder and clean-up", note: "Finds text and balloons in pictures, paints the original text out and letters new text in. Needed with every text reader and language model.", size: 767_871_972, downloaded: true },
  { id: "manga-ocr", kind: "reader", name: "Japanese", note: "Manga OCR, made for Japanese comics.", size: 463_060_870, downloaded: true },
  { id: "hayai-ocr", kind: "reader", name: "Korean, Chinese and others", note: "Hayai OCR, which reads Korean, Chinese, Japanese and English.", size: 623_750_379, downloaded: false },
  { id: "qwen3.5-4b", kind: "translator", name: "Qwen 3.5 4B", note: "The quickest. Runs well on most computers.", size: 3_584_533_344, downloaded: true },
  { id: "gemma4-e4b-it", kind: "translator", name: "Gemma 4 E4B", note: "Translates more naturally. Needs more memory.", size: 5_206_068_448, downloaded: false },
  { id: "gemma4-12b-it", kind: "translator", name: "Gemma 4 12B", note: "Translates best. Needs a strong GPU and plenty of memory.", size: 6_891_472_640, downloaded: false },
];
mockModels.push(
  { id: "siglip2", kind: "embedder", name: "Picture and word matcher", note: "SigLIP 2 (base, 256 px, half precision).", size: 785_356_990, downloaded: true },
  { id: "pixai", kind: "tagger", name: "Anime tagger", note: "PixAI Tagger v0.9.", size: 1_271_962_722, downloaded: true },
  { id: "faces", kind: "faces", name: "Face finder", note: "SCRFD and AuraFace.", size: 277_617_978, downloaded: true },
  { id: "characters", kind: "faces", name: "Character finder", note: "deepghs' anime face detector and CCIP.", size: 428_174_645, downloaded: true },
);
let mockChosen = "qwen3.5-4b";
let mockCancel = false;
let history: { version: number; viewed: Record<string, number> } | null = null;

/* Plugins: the static server serves a plugin folder beside this repository under __plugin/<id>/. */
interface MockPlugin {
  id: string;
  manifest: Record<string, unknown>;
  state: { enabled: boolean; allowVault: boolean; granted: string[]; source: string; linked: string | null; github: Record<string, unknown> | null; commit: string | null; installedAt: number };
  storage: Record<string, unknown>;
  settings: Record<string, unknown>;
}
const mockPlugins = new Map<string, MockPlugin>();
/** The installed plugins' own models (`ownModels` in their manifests) join the catalogue, as the engine declares them. */
function declareOwn() {
  for (const p of mockPlugins.values()) {
    for (const m of (p.manifest.ownModels ?? []) as { id: string; name: string; note?: string; files?: { size?: number }[] }[]) {
      if (mockModels.some((x) => x.id === m.id)) continue;
      mockModels.push({ id: m.id, kind: "plugin", name: m.name, note: m.note ?? "", size: (m.files ?? []).reduce((n, f) => n + (f.size ?? 0), 0), downloaded: false });
    }
  }
}
/** People in the mock: the faces of the made-up pictures (mockPictures.js), by face id. */
let mockPeople: unknown = null;
const mockFaceLabel = new Map<number, string>();

/** A made-up still's fingerprint (as the duplicate check makes one), the same every time; `off`, `doff`: bits changed, as a picture with a part painted again. */
function mockSig(it: { key: string; primary: string }, off = 0, doff = 0) {
  let h = 2166136261;
  for (const c of it.key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  const flip = (x: string, n: number) => (BigInt("0x" + x) ^ ((1n << BigInt(n)) - 1n)).toString(16).padStart(16, "0");
  const phash = flip(hex(h) + hex(Math.imul(h, 2654435761)), off);
  const pic = it.primary ? mockPicture(served(it.primary).slice(ROOT.length + 1)) : { width: 1200, height: 1700 };
  return { phash, quads: [phash, phash, phash, phash], dhash: flip("0f0f0f0f0f0f0f0f", doff), width: pic.width, height: pic.height };
}

/**
 * In the demo, the example library's copies and look-alikes, by name: the picture each is like and how
 * many of its fingerprint's 64 bits differ (up to 10 a duplicate, 11 or 12 only a look-alike).
 */
const DEMO_ALIKE: Record<string, [string, number]> = {
  "cheetah-portrait-copy-reencoded": ["cheetah-portrait", 3],
  "harbour-sunset-aegina-copy-small": ["harbour-sunset-aegina", 2],
  "gullfoss-rainbow-second-shot": ["gullfoss-rainbow", 11],
  "london-skyline-2015": ["london-skyline-2008", 12],
};
function demoSig(it: MediaItem) {
  const [like, off] = DEMO_ALIKE[it.name] ?? [it.name, 0];
  const sig = mockSig({ key: like, primary: it.primary }, off);
  return it.name.endsWith("-copy-small") ? { ...sig, width: sig.width / 2, height: sig.height / 2 } : sig;
}

/**
 * Edits in the mock, drawn in the browser so a saved edit looks edited: each edited file's picture
 * (an object URL), its fingerprint, what it was made from, and the original kept for Revert.
 */
const edited = new Map<string, string>();
const editFps = new Map<string, string>();
const links: Record<string, VersionLink> = {};
const keptFor = new Map<string, string>();
/** Where each file Find "downloaded" came from on the made-up site, by its path in the cache. */
const downloaded = new Map<string, string>();
const fingerprintOf = (path: string) => editFps.get(path) ?? "fp-" + path.split("/").pop()!;
const srcOf = (path: string) => edited.get(path) ?? FILES_BASE + encodeURI(served(path).slice(ROOT.length + 1));

/** A picture turned, flipped and cropped (crop: x, y, w, h as fractions of the turned frame), as a JPEG's object URL. */
async function drawEdit(path: string, op: { rotate: number; flipH: boolean; flipV?: boolean; crop: number[] | null }) {
  const img = await createImageBitmap(await (await fetch(srcOf(path))).blob());
  const turned = op.rotate % 180 !== 0;
  const [w, h] = turned ? [img.height, img.width] : [img.width, img.height];
  const full = new OffscreenCanvas(w, h);
  const g = full.getContext("2d")!;
  g.translate(w / 2, h / 2);
  g.rotate((op.rotate * Math.PI) / 180);
  g.scale(op.flipH ? -1 : 1, op.flipV ? -1 : 1);
  g.drawImage(img, -img.width / 2, -img.height / 2);
  const [x, y, cw, ch] = op.crop ?? [0, 0, 1, 1];
  const out = new OffscreenCanvas(Math.round(cw * w), Math.round(ch * h));
  out.getContext("2d")!.drawImage(full, x * w, y * h, cw * w, ch * h, 0, 0, out.width, out.height);
  return URL.createObjectURL(await out.convertToBlob({ type: "image/jpeg", quality: 0.9 }));
}

/** A face in each made-up still (who is in it, from mockPictures), the same every time. */
function mockFaces() {
  const stills = items.filter((i) => i.kind !== "video");
  const faces = stills.map((it, n) => {
    const pic = mockPicture(served(it.primary).slice(ROOT.length + 1));
    mockFaceLabel.set(n + 1, pic.who.label);
    return { id: n + 1, key: it.key, kind: pic.who.kind, bbox: pic.bbox, score: pic.score, size: pic.size };
  });
  return { faces: [...faces, ...mockMarked], scanned: Object.fromEntries(stills.map((i) => [i.key, [i.size, i.modified]])), noCharacters: [] };
}
/**
 * In the demo, the faces Quire's face finder found in the example library (examples/faces.json), each
 * with whom it was grouped with: that stands in for the finder's numbers, as the made-up pictures' do.
 */
let demoFaces: Promise<{ id: number; key: string; kind: "photo"; bbox: [number, number, number, number]; score: number; size: number }[]> | null = null;
function loadDemoFaces() {
  demoFaces ??= fetch(`${FILES_BASE}__demo/faces.json`)
    .then((r) => r.json())
    .then((d: { faces: { key: string; bbox: [number, number, number, number]; score: number; size: number; who: string | null }[] }) =>
      d.faces.map((f, n) => {
        mockFaceLabel.set(n + 1, f.who ?? `alone-${n + 1}`);
        return { id: n + 1, key: f.key, kind: "photo" as const, bbox: f.bbox, score: f.score, size: f.size };
      }),
    );
  return demoFaces;
}
/** Those of them the demo's library knows by name already (one more is left for "Who is this?"). */
const DEMO_PEOPLE: Record<string, string> = { "ellen-ochoa": "Ellen Ochoa", "jessica-meir": "Jessica Meir", "neil-armstrong": "Neil Armstrong", "peggy-whitson": "Peggy Whitson", "sunita-williams": "Sunita Williams" };

/** Faces marked by hand in the mock: the part marked is the face. */
const mockMarked: { id: number; key: string; kind: "photo" | "drawn"; bbox: [number, number, number, number]; score: number; size: number; marked: true }[] = [];
/** `?mock&e2e`: a library with tags, people and an artist already, for the end-to-end tests. */
const E2E = new URLSearchParams(location.search).has("e2e");
/** The Home's board kept with the library, in the mock: for the end-to-end tests, a library that opens on Sort (as their scenes start there), its board still to make. */
/** The demo's Home: the Gallery preset, its slideshow from the photos and its one picture from the art, so each shows a whole picture. */
/** The demo's Home: the Gallery preset, with the newest pictures where this day in other years would find none. */
const demoHome = () => ({
  ...emptyDoc(),
  blocks: presetBlocks("gallery").map((b) =>
    b.type === "slideshow" ? { ...b, filter: { folders: ["Photos"] } } : b.type === "picture" ? { ...b, filter: { folders: ["Artworks"] } } : b.type === "onthisday" ? { ...b, type: "newest" as const } : b,
  ),
});
let mockHome: unknown = E2E ? { version: 1, blocks: [], folders: { mode: "all", list: [] }, opensOn: "sort" } : DEMO ? demoHome() : null;
/** The library's artists, and files kept with the library (artists' icons), in the mock. */
let mockArtists: unknown = null;
const mockBlobs = new Map<string, ArrayBuffer>();
/** Find's state kept with the library (the basket), in the mock. */
let mockFindState: unknown = null;
/** The scrapbook (covers, boards, stickers) kept with the library, in the mock: a board's own window reads it. */
let mockScrapbook: unknown = null;
/** What plugins keep with the library, in the mock: `id:key` → value. */
const mockLibraryStore: Record<string, unknown> = {};
const pluginIdOf = (source: string) => source.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
async function mockManifest(source: string) {
  const id = pluginIdOf(source);
  const r = await fetch(`${FILES_BASE}__plugin/${id}/plugin.json`);
  if (!r.ok) throw `no plugin.json in ${source}`;
  return r.json() as Promise<Record<string, unknown>>;
}

const ICON_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml" };
/** A plugin's logo as the backend gives it: plugin.json's `icon`, read from its folder, as a `data:` picture. */
async function mockIcon(id: string, manifest: Record<string, unknown>): Promise<string | null> {
  const rel = typeof manifest.icon === "string" ? manifest.icon : "";
  const type = ICON_TYPES[rel.split(".").pop()?.toLowerCase() ?? ""];
  if (!type) return null;
  const r = await fetch(`${FILES_BASE}__plugin/${id}/${rel}`).catch(() => null);
  if (!r?.ok) return null;
  const bytes = new Uint8Array(await r.arrayBuffer());
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return `data:${type};base64,${btoa(text)}`;
}

/**
 * `?mock&find=<id>`: the Find plugin in the folder of that name beside this repository, installed,
 * against the made-up site it brings for this (its `test/fake-site.js`): its answers to the
 * plugin's requests, its pictures, where its sign-in ends, and a work and an artist on it.
 */
interface FakeSite {
  platform: string;
  fetch: (url: string, body: string | null) => { status: number; headers: Record<string, string>; body: string; bodyBase64: null } | null;
  image: (url: string) => Promise<ArrayBuffer>;
  signIn: (url: string) => string;
  /** The cookies its sign-in leaves, when it says (else a made-up session cookie). */
  cookies?: string;
  examples: { work: { id: string; url: string }; artist: { id: string; account: string; url: string } };
}
const FIND_PLUGIN = new URLSearchParams(location.search).get("find") || null;
/** `?mock&update`: the app finds a made-up newer version of itself, to see Settings › Updates with one. */
const UPDATE = new URLSearchParams(location.search).has("update");
const fakeSite: Promise<FakeSite | null> = FIND_PLUGIN ? import(/* @vite-ignore */ `${FILES_BASE}__plugin/${FIND_PLUGIN}/test/fake-site.js`).catch(() => null) : Promise.resolve(null);
/** Where the mock's library says its works came from without a Find plugin: a platform no plugin has. */
const NO_SITE = { platform: "example", examples: { work: { id: "1000", url: "https://example.org/works/1000" }, artist: { id: "100", account: "kazestudio", url: "https://example.org/users/100" } } };

function fakeHash(text: string): bigint {
  const M = 0xffffffffffffffffn;
  let h = 0xcbf29ce484222325n;
  for (const ch of text) h = ((h ^ BigInt(ch.charCodeAt(0))) * 0x100000001b3n) & M;
  // splitmix64 finaliser so names differing in one character give unrelated bits
  h = ((h ^ (h >> 30n)) * 0xbf58476d1ce4e5b9n) & M;
  h = ((h ^ (h >> 27n)) * 0x94d049bb133111ebn) & M;
  return h ^ (h >> 31n);
}
/** current path -> path the static server actually has (files never move in the mock). */
const origin = new Map<string, string>();
const served = (p: string) => origin.get(p) ?? p;
for (const e of seed) {
  if (e.rel.startsWith("Archive/")) {
    // The end-to-end tests' file server draws any path, so there each is a picture of its own.
    if (!E2E) origin.set(`${ROOT}/${e.rel}`, `${ROOT}/DCIM/100CANON/IMG_100${(e.rel.length % 6) + 2}.png`);
    continue;
  }
  if (!e.rel.startsWith("Albums/")) continue;
  const base = e.rel.split("/").pop()!;
  const src = seed.find((o) => !o.rel.startsWith("Albums/") && o.rel.endsWith("/" + base));
  if (src) origin.set(`${ROOT}/${e.rel}`, `${ROOT}/${src.rel}`);
}
for (const f of demoHooks.__demoFiles ?? []) origin.set(`${ROOT}/${f.rel}`, `${ROOT}/${f.from}`);

function toItem(files: string[], primary: string, kind: MediaItem["kind"]): MediaItem {
  const rel = primary.slice(ROOT.length + 1);
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  return {
    key: rel,
    primary,
    files,
    kind,
    name: rel.split("/").pop()!.replace(/\.[^.]+$/, ""),
    dir,
    size: 120_000 + rel.length * 1000,
    modified: Date.now() - rel.length * 3_600_000,
    hasRaw: files.some((f) => /\.cr2$/i.test(f)),
    hasVideo: files.some((f) => /\.(mp4|mov)$/i.test(f)),
  };
}

const resolve = (stored: string) => (stored.startsWith("/") ? stored : `${ROOT}/${stored}`.replace(/\/$/, ""));
const under = (p: string, dir: string) => p.startsWith(dir + "/");

function moveTo(item: MediaItem, destDir: string) {
  const moved: [string, string][] = item.files.map((f) => [f, `${destDir}/${f.split("/").pop()}`]);
  for (const [from, to] of moved) origin.set(to, served(from));
  const files = moved.map((m) => m[1]);
  const primary = moved.find((m) => m[0] === item.primary)![1];
  const next = { ...toItem(files, primary, item.kind), vaultId: item.vaultId };
  items = items.map((i) => (i.key === item.key ? next : i));
  return { moved, item: next };
}

async function invoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 30));
  switch (cmd) {
    case "set_app_icon":
      return null;
    case "initial_root":
      return ROOT;
    case "ios_restore_folder":
      return null;
    case "ios_pick_library":
      return ROOT;
    case "github_status":
      return { login: null };
    case "github_sign_in":
      return { userCode: "MOCK-CODE", verificationUri: "https://github.com/login/device", deviceCode: "mock", interval: 5, expiresIn: 900 };
    case "github_sign_in_check":
      return "waiting";
    case "github_sign_out":
      return null;
    case "github_my_repos":
      return [{ fullName: "sample-org/page-reader", private: true, description: "A sample plugin", htmlUrl: "https://github.com/sample-org/page-reader" }];
    case "github_search_repos":
      return [{ fullName: "someone/reader-tools", private: false, description: null, htmlUrl: "https://github.com/someone/reader-tools" }];
    case "ios_close_folder":
    case "ios_keep_awake":
    case "ios_flushed":
    case "ios_uncover":
    case "ios_hold_other_audio":
    case "ios_haptic":
      return null;
    case "library_claim":
    case "library_release":
    case "quit_now":
      return null;
    case "scan_pdfs":
      return [];
    case "library_adopt_names":
      return { renamed: 0, kept: [] };
    case "vault_unsharded":
      return false;
    case "vault_adopt":
      return { documents: [], restored: [], aside: [], pictures: 0 };
    case "vault_shard":
      return 0;
    case "vault_mark":
      return { marked: 0, missing: 0 };
    case "vault_problem":
      return null;
    case "app_build":
      return { version: "0.1.0", cannot: UPDATE ? null : "This is the browser preview: updates come with the released app." };
    case "app_update_check":
      return UPDATE ? { version: "0.2.0", notes: "Made-up notes for the preview:\n- one thing better\n- another thing fixed", date: Date.now() - 2 * 86_400_000, downloaded: false } : null;
    case "app_update_download": {
      const ch = args.onProgress as { onmessage: (p: unknown) => void };
      const total = 120_000_000;
      for (let done = 0; done < total; done += 12_000_000) {
        await new Promise((r) => setTimeout(r, 100));
        ch.onmessage({ done: done + 12_000_000, total });
      }
      return null;
    }
    case "app_update_install":
      console.info("[mock] the update would go in place and the app restart now");
      return null;
    case "dev_passphrase":
      return null;
    case "load_library":
      // For the end-to-end tests: one picture known to be the first work of Find's feed (as if
      // imported from it), so "Do I have this?" finds it.
      if (E2E && !library.sources) {
        const it = items.filter((i) => i.kind === "image" && !i.albumKey)[5];
        const site = (await fakeSite) ?? NO_SITE;
        const work = site.examples.work;
        if (it) library = { ...library, sources: { [it.key]: { platform: site.platform, id: work.id, url: work.url, title: "Made up", author: { id: "0", name: "Someone" }, tags: [], date: null, adult: false, added: 1 } } };
      }
      return library;
    case "save_library":
      library = args.library as Library;
      return null;
    case "scan_unsorted": {
      const lib = args.library as Library;
      const ex = [...lib.targets.map((t) => resolve(t.path)), resolve(lib.trashDir), ...lib.albumRoots.map(resolve)];
      return items.filter((i) => !ex.some((d) => under(i.primary, d)));
    }
    case "scan_albums": {
      const lib = args.library as Library;
      const out = [];
      for (const r of lib.albumRoots) {
        const dir = resolve(r);
        const names = [...new Set(items.filter((i) => under(i.primary, dir)).map((i) => i.primary.slice(dir.length + 1).split("/")[0]))].sort();
        for (const n of names) {
          const inside = items.filter((i) => under(i.primary, `${dir}/${n}`)).sort((a, b) => a.name.localeCompare(b.name));
          out.push({
            key: `${r}/${n}`,
            path: `${dir}/${n}`,
            name: n,
            albumRoot: r,
            count: inside.length,
            bytes: inside.reduce((a, i) => a + i.size, 0),
            images: inside.filter((i) => i.kind !== "video").length,
            videos: inside.filter((i) => i.kind === "video").length,
            modified: Math.max(0, ...inside.map((i) => i.modified)),
            cover: inside.find((i) => i.kind !== "video") ?? inside[0] ?? null,
          });
        }
      }
      return out;
    }
    case "album_rename_plan": {
      const lib = args.library as Library;
      const plan = [];
      for (const r of lib.albumRoots) {
        const dir = resolve(r);
        const names = [...new Set(items.filter((i) => under(i.primary, dir)).map((i) => i.primary.slice(dir.length + 1).split("/")[0]))];
        for (const n of names) {
          if (!/%[0-9a-f]{2}/i.test(n)) continue;
          let to = n;
          try {
            to = decodeURIComponent(n);
          } catch {
            continue;
          }
          plan.push({ from: `${dir}/${n}`, to: `${dir}/${to}`, fromKey: `${r}/${n}`, toKey: `${r}/${to}` });
        }
      }
      return plan;
    }
    case "album_rename_apply": {
      const plan = args.plan as { from: string; to: string }[];
      for (const r of plan) {
        items = items.map((i) => {
          if (!under(i.primary, r.from)) return i;
          const files = i.files.map((f) => r.to + f.slice(r.from.length));
          files.forEach((f, k) => origin.set(f, served(i.files[k])));
          return toItem(files, r.to + i.primary.slice(r.from.length), i.kind);
        });
      }
      return plan;
    }
    case "move_dir": {
      const dir = args.dir as string;
      const dest = resolve(args.dest as string);
      const name = dir.split("/").pop()!;
      items = items.map((i) => {
        if (!under(i.primary, dir)) return i;
        const files = i.files.map((f) => `${dest}/${name}/${f.slice(dir.length + 1)}`);
        for (let k = 0; k < files.length; k++) origin.set(files[k], served(i.files[k]));
        return toItem(files, `${dest}/${name}/${i.primary.slice(dir.length + 1)}`, i.kind);
      });
      return `${dest}/${name}`;
    }
    case "drive_kind":
      return { device: "/dev/disk7", fileSystem: "exfat", removable: true, bus: "sd" };
    case "drive_info":
      return {
        mountPoint: "/Volumes/CANON_64",
        device: "/dev/disk7",
        fileSystem: "exfat",
        totalBytes: 63_900_000_000,
        availableBytes: 21_000_000_000,
        removable: true,
        bus: "sd",
        model: "SD Card Reader",
        solidState: true,
        smartStatus: "Not Supported",
        smartctlAvailable: false,
        smart: null,
        vendor: null,
        serial: null,
        firmware: null,
        usbVersion: null,
        linkGbps: null,
        vendorApps: [],
      };
    case "read_benchmark":
      await new Promise((r) => setTimeout(r, 600));
      return { bytes: 134_217_728, millis: 1480, mbPerS: 86.5, files: 9 };
    case "verify_readability": {
      const ch = args.onProgress as { onmessage: (p: unknown) => void };
      const total = items.length;
      for (let i = 0; i < total; i++) {
        await new Promise((r) => setTimeout(r, 40));
        ch.onmessage({ files: i + 1, totalFiles: total, bytes: (i + 1) * 150_000, totalBytes: total * 150_000, errors: 0, current: items[i].name });
      }
      return { files: total, bytes: total * 150_000, millis: total * 40, errors: [], cancelled: false };
    }
    case "drive_open_app":
      return null;
    case "backup_plan": {
      const files = items.flatMap((i) => i.files.map((f) => ({ rel: f.slice(ROOT.length + 1), size: 150_000, mtime: 1_700_000_000 })));
      const copy = files.slice(0, 4);
      const update = files.slice(4, 6);
      return { copy, update, moves: [["DCIM/100CANON/IMG_1000.jpg", "Keep/IMG_1000.jpg"]], extra: [{ rel: "old/leftover.jpg", size: 1000, mtime: 1 }], unchanged: files.length - 6, unchangedBytes: (files.length - 6) * 150_000, bytesToCopy: 6 * 150_000, sourceFiles: files.length, sourceBytes: files.length * 150_000 };
    }
    case "backup_run": {
      const ch = args.onProgress as { onmessage: (p: unknown) => void };
      const plan = args.plan as { copy: unknown[]; update: unknown[]; moves: unknown[]; bytesToCopy: number };
      const total = plan.copy.length + plan.update.length + plan.moves.length;
      for (let i = 0; i < total; i++) {
        await new Promise((r) => setTimeout(r, 120));
        ch.onmessage({ stage: "copying", doneFiles: i + 1, totalFiles: total, doneBytes: Math.round(((i + 1) / total) * plan.bytesToCopy), totalBytes: plan.bytesToCopy, current: `file ${i + 1}`, errors: 0 });
      }
      return { copied: plan.copy.length, updated: plan.update.length, moved: plan.moves.length, deleted: 0, bytes: plan.bytesToCopy, millis: total * 120, verified: plan.copy.length + plan.update.length, errors: [], cancelled: false };
    }
    case "cancel_backup":
      return null;
    case "vault_status":
      return { exists: mockVault.exists, unlocked: mockVault.unlocked, hasRecovery: mockVault.exists, plaintextFiles: mockVault.exists ? items.filter((i) => !i.vaultId).length : 0, plaintextBytes: 0, encryptedFiles: items.filter((i) => i.vaultId).length, unmarked: 0, quickMethod: "touchid", quickRemembered: mockVault.remembered, quickProves: mockVault.remembered, format: "apfs" };
    case "vault_create":
      mockVault = { exists: true, unlocked: true, remembered: false };
      mockUnlocks = [];
      mockRecovered = 0;
      return MOCK_CODE;
    case "vault_unlock":
      if (args.passphrase !== "mock") {
        mockWrong++;
        throw new Error("wrong passphrase");
      }
      mockVault.unlocked = true;
      mockRecovered = 0;
      return mockLog("unlock", "passphrase");
    case "vault_unlock_recovery":
      if ((args.code as string).toUpperCase() !== MOCK_CODE) {
        mockWrong++;
        throw new Error("recovery code is wrong");
      }
      mockVault.unlocked = true;
      mockRecovered = Date.now();
      return mockLog("unlock", "recovery");
    case "vault_unlock_quick":
      mockVault.unlocked = true;
      mockRecovered = 0;
      return mockLog("unlock", "device");
    case "vault_remember":
      mockVault.remembered = true;
      return null;
    case "vault_forget":
      mockVault.remembered = false;
      return null;
    case "vault_idle":
      // The page covers itself; the rest is the backend's to refuse.
      if (!mockVault.unlocked) throw new Error("vault is locked");
      return null;
    case "vault_lock":
      mockVault.unlocked = false;
      mockRecovered = 0;
      return null;
    case "vault_change_passphrase":
      if ((args.new as string).length < 12) throw new Error("use a passphrase of at least 12 characters");
      mockLog("passphrase", mockProve(args.proof as { by: string; secret?: string }, true));
      return null;
    case "vault_new_recovery_code":
      mockLog("recovery-code", mockProve(args.proof as { by: string; secret?: string }, false));
      return "NEW0-CODE-NEW0-CODE-NEW0-CODE-NEW0-CODE";
    case "vault_unlocks":
      if (!mockVault.unlocked) throw new Error("vault is locked");
      return mockUnlocks;
    case "vault_encrypt_all": {
      const ch = args.onProgress as { onmessage: (p: unknown) => void };
      const plain = items.filter((i) => !i.vaultId);
      for (let i = 0; i < plain.length; i++) {
        await new Promise((r) => setTimeout(r, 60));
        ch.onmessage({ done: i, total: plain.length, bytes: i * 150_000, totalBytes: plain.length * 150_000, current: plain[i].name });
      }
      items = items.map((i) => ({ ...i, vaultId: i.vaultId ?? "mock-" + i.key }));
      return plain.length;
    }
    case "vault_export":
      return (args.paths as string[]).length;
    case "vault_remove": {
      items = items.map(({ vaultId: _v, ...rest }) => rest);
      mockVault = { exists: false, unlocked: false, remembered: false };
      mockRecovered = 0;
      return items.length;
    }
    case "edit_tools":
      return { ffmpeg: "/opt/homebrew/bin/ffmpeg", ffprobe: "/opt/homebrew/bin/ffprobe", version: "ffmpeg version 7.1.1", encoders: ["libx264", "libx265", "libvpx-vp9"] };
    case "edit_apply": {
      const ch = args.onProgress as { onmessage: (p: number) => void };
      const it = args.item as MediaItem;
      const op = args.op as { rotate: number; flipH: boolean; flipV: boolean; crop: number[] | null; upscale: number | null; resizeWidth: number | null; format: string | null; extractFrame: number | null };
      for (let i = 1; i <= 5; i++) {
        await new Promise((r) => setTimeout(r, 60));
        ch.onmessage(i / 5);
      }
      const fmt = op.format ?? (op.extractFrame != null ? "jpg" : null);
      const ext = fmt ? (fmt.startsWith("mp4") ? "mp4" : fmt.startsWith("webm") ? "webm" : fmt) : it.primary.split(".").pop()!;
      const parts = [op.rotate ? `rot${op.rotate}` : "", op.flipH ? "flip" : "", op.crop ? "crop" : "", op.upscale ? `x${op.upscale}` : op.resizeWidth ? `${op.resizeWidth}w` : ""].filter(Boolean);
      const suffix = args.replace || !parts.length ? "" : " " + parts.join(" ");
      const base = it.primary.replace(/\.[^.]+$/, "");
      const target = `${base}${suffix}.${ext}`;
      const trashed: [string, string][] = [];
      if (args.replace) {
        for (const f of it.files) trashed.push([f, `${ROOT}/_deleted/${f.split("/").pop()}`]);
        items = items.filter((i) => i.key !== it.key);
      }
      const ni = { ...toItem([target], target, op.extractFrame != null ? "image" : it.kind), vaultId: it.vaultId ? "mock-" + target : undefined };
      if (it.kind === "image" && !op.format) {
        const from = fingerprintOf(it.primary);
        const picture = await drawEdit(it.primary, op);
        if (args.replace) {
          // Overwrite keeps the original out of sight, for Revert.
          const kept = `${ROOT}/.quire/originals/${it.primary.split("/").pop()}`;
          origin.set(kept, served(it.primary));
          if (edited.has(it.primary)) edited.set(kept, edited.get(it.primary)!);
          keptFor.set(target, kept);
        }
        const made = `fp-edit-${editFps.size + 1}`;
        edited.set(target, picture);
        editFps.set(target, made);
        links[made] = { from, fromName: it.primary.split("/").pop()!, madeAt: ni.key, fromAt: it.key, by: "edit", note: "edited", at: Date.now() };
      }
      items.push(ni);
      origin.set(target, served(it.primary));
      return { item: ni, trashed };
    }
    case "list_dir": {
      const dir = resolve(args.dir as string);
      const names = new Set<string>();
      const files: { name: string }[] = [];
      for (const i of items) {
        for (const f of i.files) {
          if (!under(f, dir)) continue;
          const rest = f.slice(dir.length + 1);
          if (rest.includes("/")) names.add(rest.split("/")[0]);
          else files.push({ name: rest, path: f, isDir: false, size: i.size, modified: i.modified, encrypted: !!i.vaultId, vaultId: i.vaultId ?? null, count: 0 } as { name: string });
        }
      }
      for (const d of emptyDirs) if (under(d, dir)) names.add(d.slice(dir.length + 1).split("/")[0]);
      const dirs = [...names].sort().map((n) => ({ name: n, path: `${dir}/${n}`, isDir: true, size: 0, modified: 0, encrypted: false, count: items.filter((i) => under(i.primary, `${dir}/${n}`)).length }));
      return [...dirs, ...files.sort((a, b) => a.name.localeCompare(b.name))];
    }
    case "hardware":
      // A made-up Mac: an M2 with 16 GB (the preview's own machine isn't asked).
      return { memory: 16 * 1024 ** 3, chip: "Apple M2", os: "macos", arch: "aarch64", unified: true };
    case "fs_mkdir": {
      const made = `${resolve(args.dir as string)}/${args.name}`;
      emptyDirs.add(made);
      return made;
    }
    case "fs_move": {
      const dest = resolve(args.dest as string);
      const out: string[] = [];
      // A picture's files go together (the first of them named takes the rest along): where each went.
      const went = new Map<string, string>();
      for (const p of args.paths as string[]) {
        const it = items.find((i) => i.files.includes(p));
        if (went.has(p)) out.push(went.get(p)!);
        else if (!it) {
          const name = p.split("/").pop()!;
          items = items.map((i) => (under(i.primary, p) ? { ...toItem(i.files.map((f) => `${dest}/${name}/${f.slice(p.length + 1)}`), `${dest}/${name}/${i.primary.slice(p.length + 1)}`, i.kind), vaultId: i.vaultId } : i));
          out.push(`${dest}/${name}`);
        } else {
          const moved = moveTo(it, dest).item;
          it.files.forEach((f, k) => went.set(f, moved.files[k]));
          out.push(went.get(p)!);
        }
      }
      return out;
    }
    case "fs_rename": {
      const p = args.path as string;
      const target = `${p.slice(0, p.lastIndexOf("/"))}/${args.newName}`;
      items = items.map((i) => (i.primary === p ? { ...toItem(i.files.map((f) => (f === p ? target : f)), target, i.kind), vaultId: i.vaultId } : i));
      return target;
    }
    case "fs_remove_empty":
      return null;
    case "fs_delete":
      items = items.filter((i) => !(args.paths as string[]).some((p) => i.files.includes(p) || under(i.primary, p)));
      return (args.paths as string[]).length;
    case "scan_all": {
      const lib = args.library as Library;
      const trash = resolve(lib.trashDir);
      const albumRoots = (args.includeAlbums as boolean) ? [] : lib.albumRoots.map(resolve);
      const albumKeyOf = (p: string) => {
        for (const r of lib.albumRoots) {
          const dir = resolve(r);
          if (under(p, dir)) return `${r}/${p.slice(dir.length + 1).split("/")[0]}`;
        }
        return undefined;
      };
      return items
        .filter((i) => !under(i.primary, trash) && !albumRoots.some((a) => under(i.primary, a)))
        .map((i) => (args.includeAlbums && albumKeyOf(i.primary) ? { ...i, albumKey: albumKeyOf(i.primary) } : i))
        .map((i) => {
          // The deepest target holding it, as the scan finds it.
          const t = lib.targets.filter((t) => under(i.primary, resolve(t.path))).sort((a, b) => resolve(b.path).length - resolve(a.path).length)[0];
          return t ? { ...i, targetId: t.id } : i;
        });
    }
    case "image_hash": {
      await new Promise((r) => setTimeout(r, 350)); // pretend decoding takes a while
      // Deterministic fake hashes: IMG_1004/IMG_1006 near-identical, IMG_1000 pair shares content.
      const name = (args.path as string).split("/").pop()!.replace(/\.[^.]+$/, "");
      const base = name === "IMG_1006" ? fakeHash("IMG_1004") ^ 0x3n : fakeHash(name);
      return { phash: base.toString(16).padStart(16, "0"), dhash: fakeHash(name + "d").toString(16).padStart(16, "0"), colour: "f".padEnd(72, "0"), width: 320, height: 200 };
    }
    case "capture_info": {
      // Pictures a minute apart from one camera, except IMG_1008–1011: a burst, a quarter second apart.
      const n = Number(/IMG_(\d+)/.exec(args.path as string)?.[1]);
      if (!n) return null;
      const at = Date.UTC(2024, 4, 4, 12, 0, 0) + (n >= 1008 && n <= 1011 ? 3_600_000 + (n - 1008) * 250 : n * 60_000);
      return { at, subsec: true, camera: "Canon EOS R6" };
    }
    case "file_fingerprint": {
      const path = args.path as string;
      const name = path.split("/").pop()!;
      return editFps.get(path) ?? "fp-" + (name === "IMG_1008.png" ? "IMG_1002.png" : name);
    }
    case "media_info":
      return { width: 4000, height: 3000, format: "JPEG", exif: { dateTaken: "2024-05-04 12:33:10", make: "Canon", model: "EOS R6", lens: "RF 35mm F1.8", exposure: "1/250 s", fNumber: "f/2.8", iso: "200", focal: "35 mm", software: null, gps: null, orientation: null } };
    case "load_tags":
      if (DEMO && !mockTags) {
        // The example tags: an album's on the album, anything else's on the picture (as `npm run example` gives them).
        const given: Record<string, string[]> = await fetch(`${FILES_BASE}__demo/tags.json`).then((r) => r.json());
        const tags = Object.fromEntries(Object.entries(given).map(([key, ids]) => [key.startsWith("Albums/") ? `album:${key}` : key, ids]));
        const types = [...new Set(Object.values(given).flatMap((ids) => ids.map((id) => id.split("/")[0])))].sort();
        mockTags = { version: 1, types, tags, auto: {}, indexed: {}, autoMap: {}, albums: {} };
      }
      if (E2E && !mockTags) {
        // Tags on a third of the pictures, one with a very long name (to be cut short wherever it shows).
        const tags: Record<string, string[]> = {};
        items.forEach((it, i) => {
          if (i % 3 === 0) tags[it.key] = ["motives/sea", "places/lisbon", "motives/a very long tag name that goes on and on past any tile"];
          else if (i % 3 === 1) tags[it.key] = ["motives/cat"];
        });
        // A person's tag, to make a person of (From tags…): on their pictures, and on one whose only
        // face is someone else's (they were turned away), as happens.
        const whoIn = (it: MediaItem) => mockPicture(served(it.primary).slice(ROOT.length + 1)).who.label;
        const theirs = items.filter((it) => it.kind !== "video" && whoIn(it) === "p2");
        const other = items.find((it) => it.kind !== "video" && whoIn(it) === "p5");
        for (const it of [...theirs, ...(other ? [other] : [])]) tags[it.key] = [...(tags[it.key] ?? []), "people/kai_ito"];
        // A "pick one" folder with a name of some length, whose head has a badge and counts to fit.
        items.forEach((it, i) => {
          if (i % 4 === 0) tags[it.key] = [...(tags[it.key] ?? []), i % 8 ? "status/finished" : "status/work in progress"];
        });
        mockTags = { version: 1, types: ["motives", "places", "people", "status"], exclusive: ["status"], tags, auto: {}, indexed: {}, autoMap: {}, albums: {} };
      }
      return mockTags;
    case "save_tags":
      mockTags = args.data as unknown;
      return null;
    case "tags_tag_names":
      return [{ name: "general", category: 9 }, { name: "1girl", category: 0 }, { name: "cat", category: 0 }, { name: "smile", category: 0 }];
    case "tags_embed_text":
      return Array.from({ length: 512 }, (_, i) => Math.sin(i + (args.text as string).length) / 16);
    case "tags_cancel":
    case "tags_pause":
      return null;
    // The tag index in the browser: nothing learned (suggestions come from the tagger's words).
    case "tags_index_load":
      return { auto: {}, indexed: {}, embedded: 0, embedder: "siglip2", tagger: "pixai" };
    case "tags_candidates": {
      // Everything not skipped, more or less likely (by name): suggestions to say yes or no to.
      const skip = new Set(args.skip as string[]);
      return items.filter((i) => i.kind !== "video" && !skip.has(i.key)).map((i) => ({ key: i.key, p: 0.3 + ([...i.key].reduce((a, c) => a + c.charCodeAt(0), 0) % 65) / 100, examples: true })).filter((c) => c.p >= (args.min as number));
    }
    case "tags_rank": {
      // How pictures look, made up: the same person or character very alike, the same kind (photo,
      // drawing) somewhat, the rest not.
      const r = args as unknown as { queries: { keys?: string[]; parts?: string }[]; candidates: string[] | null; skip: string[]; min: number; limit: number };
      const look = (key: string) => {
        const it = items.find((i) => i.key === key);
        return it ? mockPicture(served(it.primary).slice(ROOT.length + 1)).who : null;
      };
      const qs = r.queries.flatMap((q) => q.keys ?? (q.parts ? [q.parts] : [])).map((k) => [k, look(k)] as const).filter((q) => q[1]);
      const skip = new Set(r.skip);
      const pool = r.candidates ?? items.filter((i) => i.kind !== "video").map((i) => i.key);
      const wobble = (k: string) => ([...k].reduce((a, c) => a + c.charCodeAt(0), 0) % 10) / 100;
      return pool
        .filter((k) => !skip.has(k))
        .map((k) => {
          const w = look(k);
          const best = Math.max(...qs.map(([, q]) => (!w || !q ? 0 : q.label === w.label ? 0.85 : q.kind === w.kind ? 0.55 : 0.25)));
          return [k, Math.round((best + wobble(k)) * 1000) / 1000] as [string, number];
        })
        .filter(([, sc]) => sc >= r.min)
        .sort((a, b) => b[1] - a[1])
        .slice(0, r.limit);
    }
    case "tags_predict":
    case "tags_search":
      return [];
    case "tags_index": {
      const progress = args.onProgress as { onmessage: (p: unknown) => void };
      const item = args.onItem as { onmessage: (r: unknown) => void };
      const list = args.items as MediaItem[];
      for (let i = 0; i < list.length; i++) {
        await new Promise((r) => setTimeout(r, 30));
        progress.onmessage({ done: i, total: list.length, current: list[i].name });
        item.onmessage({ key: list[i].key, embedding: Array.from({ length: 512 }, (_, k) => Math.sin(k * (i + 1)) / 16), tags: [[1, 0.9], [2, 0.6], [3, 0.4]], error: null });
      }
      progress.onmessage({ done: list.length, total: list.length, current: "" });
      return list.length;
    }
    case "load_cache":
      // For the end-to-end tests: every still fingerprinted (as the duplicate check would have).
      // In the demo, the example library's (its copies and look-alikes found at once).
      return E2E || DEMO ? { version: 1, sigs: Object.fromEntries(items.filter((i) => i.kind !== "video").map((i) => [i.key, { size: i.size, modified: i.modified, image: DEMO ? demoSig(i) : mockSig(i) }])) } : null;
    case "stats_start":
      // The viewing statistics, kept while the preview is open: the summary as last saved, and each month's batches.
      return { text: mockStats.text, open: mockStats.open, months: Object.keys(mockStats.logs) };
    case "stats_append":
      if (args.first) mockStats.open = true;
      (mockStats.logs[String(args.month)] ??= []).push(String(args.batch));
      return null;
    case "stats_tail":
      return (mockStats.logs[String(args.month)] ?? []).slice(Number(args.from));
    case "stats_save":
      mockStats.text = String(args.text);
      mockStats.open = false;
      return null;
    case "stats_clear":
      mockStats = { text: null, open: false, logs: {} };
      return null;
    case "wipe_plan":
      // The made-up drive is a card of its own with no vault on it: the whole of it can be wiped, nothing can be kept.
      return { mount: "/Volumes/CANON_64", fileSystem: "exfat", totalBytes: 64e9, freeBytes: 41e9, wholeRefused: null, keepVaultRefused: "Encrypt the library first: there is no vault on this drive to keep.", goneFiles: 0, goneBytes: 0, goneTop: [], goneMore: 0, keptTop: [], journaled: false };
    case "wipe_drive":
      throw "mock: nothing is wiped in the preview";
    // The preview runs no backend jobs of its own: none to take over.
    case "job_list":
      return [];
    case "scan_unread":
      return [];
    case "files_identical":
      return true;
    case "snapshot_load":
      return mockSnapshot;
    case "snapshot_save":
      mockSnapshot = args.snapshot;
      return null;
    case "views_load":
      return mockViews;
    case "views_save":
      mockViews = args.data;
      return null;
    case "albums_suggest":
    case "pdf_pages":
      return [];
    case "pdf_comic":
      return 0;
    case "engine_store_get":
      return { path: mockEngineStore, default: "/mock/appdata/engine" };
    case "engine_store_set":
      mockEngineStore = (args.path as string | null) ?? null;
      return null;
    // The preview runs no job of the backend's, so there is nothing to pause or stop.
    case "job_pause":
    case "job_stop":
      return null;
    case "plugin_check":
      // The reader closed the check window without passing it.
      return null;
    case "plugin_browse":
      return { status: 200, body: "", truncated: false };
    case "plugin_sites_set":
      return args.sites;
    case "plugin_library_forget":
    case "tags_index_forget":
    case "tags_index_rename":
    case "tags_index_restamp":
    case "versions_follow":
      return null;
    case "tags_scores":
      return (args.keys as string[]).map(() => null);
    case "scrapbook_cutout":
      return { width: 0, height: 0, mask_base64: "", seconds: 0 };
    case "scrapbook_export":
      return null;
    case "video_combine":
      return args.name;
    case "video_thumbs":
      return (args.times as number[]).map(() => "");
    case "load_history":
      return history;
    case "save_history":
      history = args.history as typeof history;
      return null;
    case "save_cache":
      return null;
    case "scan_dir": {
      const d = resolve(args.dir as string);
      return items.filter((i) => under(i.primary, d));
    }
    case "scan_trash":
      return items.filter((i) => under(i.primary, resolve((args.library as Library).trashDir)));
    case "move_item":
      return moveTo(args.item as MediaItem, resolve(args.dest as string));
    case "trash_item":
      return moveTo(args.item as MediaItem, resolve((args.library as Library).trashDir));
    case "restore_files": {
      // As the backend: files go back only into the library, and never over what is there.
      for (const [orig, cur] of args.moves as [string, string][]) {
        if (!under(resolve(orig), ROOT)) throw `${orig} is outside the opened folder`;
        if (items.some((i) => i.files.includes(orig))) throw `cannot restore, ${orig} already exists`;
        items = items.map((i) => {
          if (!i.files.includes(cur)) return i;
          const files = i.files.map((f) => (f === cur ? orig : f));
          return toItem(files, i.primary === cur ? orig : i.primary, i.kind);
        });
      }
      return null;
    }
    case "trash_info": {
      const t = items.filter((i) => under(i.primary, resolve(library.trashDir)));
      return { path: resolve(library.trashDir), files: t.length, bytes: t.reduce((a, i) => a + i.size, 0) };
    }
    case "empty_trash": {
      const d = resolve(library.trashDir);
      const n = items.filter((i) => under(i.primary, d)).length;
      items = items.filter((i) => !under(i.primary, d));
      return n;
    }
    case "plugin_list":
      // `?mock&find=<id>`: that Find plugin (served beside the media under __plugin/), installed.
      if (FIND_PLUGIN && !mockPlugins.has(FIND_PLUGIN)) {
        const manifest = await mockManifest(FIND_PLUGIN).catch(() => null);
        if (manifest) mockPlugins.set(FIND_PLUGIN, { id: FIND_PLUGIN, manifest, state: { enabled: true, allowVault: false, granted: manifest.permissions as string[], source: `../${FIND_PLUGIN}`, linked: `../${FIND_PLUGIN}`, github: null, commit: null, installedAt: Date.now() }, storage: {}, settings: {} });
      }
      // As the backend reads a manifest: what it leaves out, empty; its logo from its folder.
      return Promise.all(
        [...mockPlugins.values()].map(async (p) => ({ id: p.id, manifest: { permissions: [], settings: [], models: [], ...(p.manifest as object) }, state: p.state, dir: p.state.linked ?? `/mock/app-data/plugins/installed/${p.id}`, error: null, icon: await mockIcon(p.id, p.manifest) })),
      );
    case "plugin_inspect": {
      const source = String(args.source);
      const github = source.includes("github.com");
      const manifest = await mockManifest(source);
      const was = mockPlugins.get(manifest.id as string)?.state.source;
      return { manifest, kind: github ? "github" : "local", location: source, commit: github ? "3f9c2ab71e0d4c5b8a6f1e2d3c4b5a6978877665" : null, replaces: was && was !== source ? was : null };
    }
    case "plugin_install": {
      const source = String(args.source);
      const manifest = await mockManifest(source);
      const github = source.includes("github.com");
      const perms = manifest.permissions as string[];
      mockPlugins.set(manifest.id as string, {
        id: manifest.id as string,
        manifest,
        state: { enabled: true, allowVault: false, granted: (args.granted as string[]).filter((g) => perms.includes(g)), source, linked: github ? null : source, github: github ? { owner: "you", repo: pluginIdOf(source) } : null, commit: github ? "3f9c2ab71e0d4c5b8a6f1e2d3c4b5a6978877665" : null, installedAt: Date.now() },
        storage: {},
        settings: {},
      });
      return manifest;
    }
    case "plugin_set_state": {
      const p = mockPlugins.get(String(args.id));
      if (!p) throw "plugin is not installed";
      if (args.enabled != null) p.state.enabled = args.enabled as boolean;
      if (args.allowVault != null) p.state.allowVault = args.allowVault as boolean;
      if (args.granted != null) p.state.granted = args.granted as string[];
      return p.state;
    }
    case "plugin_uninstall":
      mockPlugins.delete(String(args.id));
      return null;
    case "plugin_check_updates":
      return [...mockPlugins.values()].map((p) =>
        p.state.github
          ? { id: p.id, update: { id: p.id, current: p.manifest.version, latest: "1.1.0", newPermissions: [], manifest: { ...p.manifest, version: "1.1.0" }, commit: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b" }, error: null }
          : { id: p.id, update: null, error: null },
      );
    case "plugin_update": {
      const p = mockPlugins.get(String(args.id))!;
      p.manifest = { ...p.manifest, version: "1.1.0" };
      p.state.commit = "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b";
      return p.manifest;
    }
    case "plugin_storage_get":
      return { ...(mockPlugins.get(String(args.id))?.storage ?? {}) };
    case "plugin_storage_set": {
      const st = mockPlugins.get(String(args.id))!.storage;
      if (args.value == null) delete st[String(args.key)];
      else st[String(args.key)] = args.value;
      return null;
    }
    case "plugin_settings_get":
      return { ...(mockPlugins.get(String(args.id))?.settings ?? {}) };
    case "plugin_settings_set":
      mockPlugins.get(String(args.id))!.settings = args.values as Record<string, unknown>;
      return null;
    case "plugin_fetch": {
      const req = args.request as { url: string; body: string | null };
      const answer = (await fakeSite)?.fetch(req.url, req.body);
      if (answer) return answer;
      throw "mock: no network";
    }
    case "plugin_library_get":
      return mockLibraryStore[`${args.id}:${args.key}`] ?? null;
    case "plugin_library_set":
      if (args.value == null) delete mockLibraryStore[`${args.id}:${args.key}`];
      else mockLibraryStore[`${args.id}:${args.key}`] = args.value;
      return null;
    case "plugin_login":
      // The made-up reader signs in after a moment.
      await new Promise((r) => setTimeout(r, 1200));
      {
        const site = await fakeSite;
        const url = site?.signIn(String(args.url)) ?? null;
        // A website sign-in for each address whose cookies were asked for.
        return url && { url, cookies: Object.fromEntries(((args.cookies as string[]) ?? []).map((c) => [c, site?.cookies ?? "session=made-up"])) };
      }
    case "plugin_login_close":
      return null;
    case "find_image": {
      const site = await fakeSite;
      if (!site) throw "mock: no network";
      return site.image(String(args.url));
    }
    case "find_frames": {
      // Each frame a picture of the made-up site's, one after another.
      const site = await fakeSite;
      if (!site) throw "mock: no network";
      const frames = await Promise.all((args.files as string[]).map(async (f) => new Uint8Array(await site.image(`${args.url}/${f}`))));
      const head = new Uint32Array([frames.length, ...frames.map((f) => f.length)]);
      return new Blob([head, ...frames]).arrayBuffer();
    }
    case "find_clear":
      return null;
    case "faces_load": {
      if (!DEMO) return mockFaces();
      // Every picture looked at already: the faces found are all there are.
      const stills = items.filter((i) => i.kind !== "video");
      return { faces: [...(await loadDemoFaces()), ...mockMarked], scanned: Object.fromEntries(stills.map((i) => [i.key, [i.size, i.modified]])), noCharacters: [] };
    }
    case "faces_sort": {
      // Who is in the made-up pictures stands in for the face finder's numbers. The first group has
      // someone else in it, less like the rest (a wrong one to find), and found faces vary in how sure.
      const l = args.labels as { assigned: [number, string, boolean][]; no: number[]; not: [number, string][] };
      // A face given someone, not checked, of another person than most of theirs: a doubt, and it
      // doesn't stand for them (as the backend does with the faces' numbers).
      const labelsOf = new Map<string, string[]>();
      for (const [f, p] of l.assigned) labelsOf.set(p, [...(labelsOf.get(p) ?? []), mockFaceLabel.get(f)!]);
      const mostOf = (p: string) => {
        const n = new Map<string, number>();
        for (const x of labelsOf.get(p) ?? []) n.set(x, (n.get(x) ?? 0) + 1);
        return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
      };
      const doubts = l.assigned.filter(([f, p, ok]) => !ok && (labelsOf.get(p)?.length ?? 0) >= 3 && mockFaceLabel.get(f) !== mostOf(p)).map(([f, p]) => ({ face: f, person: p, score: 0.12 }));
      const doubted = new Set(doubts.map((d) => d.face));
      const personOf = new Map(l.assigned.filter(([f]) => !doubted.has(f)).map(([f, p]) => [mockFaceLabel.get(f)!, p]));
      const taken = new Set([...l.assigned.map(([f]) => f), ...l.no]);
      const nots = new Set(l.not.map(([f, p]) => `${f}:${p}`));
      const matches: { face: number; person: string; score: number }[] = [];
      const groups = new Map<string, number[]>();
      for (const [id, label] of mockFaceLabel) {
        if (taken.has(id)) continue;
        const p = personOf.get(label);
        if (p && !nots.has(`${id}:${p}`)) matches.push({ face: id, person: p, score: 0.4 + ((id * 37) % 40) / 100 });
        else if (!p) groups.set(label, [...(groups.get(label) ?? []), id]);
      }
      const kindOf = (label: string) => MOCK_WHO.find((w) => w.label === label)?.kind ?? "photo";
      const sorted = [...groups.entries()].filter(([, f]) => f.length >= 2).sort((a, b) => b[1].length - a[1].length);
      const out = sorted.map(([label, faces]) => ({ kind: kindOf(label), faces: [...faces], scores: faces.map((f) => 0.8 + ((f * 13) % 18) / 100) }));
      const intruder = out[0] && sorted.slice(1).find(([label]) => kindOf(label) === out[0].kind)?.[1][0];
      if (out[0] && intruder) (out[0].faces.push(intruder), out[0].scores.push(0.31), out[1].faces.splice(out[1].faces.indexOf(intruder), 1), out[1].scores.pop());
      // A no keeps how like them the face is: one of the same made-up person is very, another isn't.
      const turnedDown = l.not.filter(([, p]) => labelsOf.has(p)).map(([f, p]) => ({ face: f, person: p, score: mockFaceLabel.get(f) === mostOf(p) ? 0.82 : 0.12 + ((f * 7) % 20) / 100 })).sort((a, b) => b.score - a.score);
      return { matches, doubts, turnedDown, groups: out.filter((g) => g.faces.length >= 2) };
    }
    case "faces_like": {
      // A face put aside looks like whoever has most faces of the same made-up person.
      const l = args.labels as { assigned: [number, string, boolean][] };
      const personOf = new Map(l.assigned.map(([f, p]) => [mockFaceLabel.get(f)!, p]));
      return (args.faces as number[]).flatMap((f) => {
        const p = personOf.get(mockFaceLabel.get(f) ?? "");
        return p ? [{ face: f, person: p, score: 0.5 + ((f * 11) % 40) / 100 }] : [];
      });
    }
    case "faces_scan":
      return 0;
    case "faces_mark": {
      const area = args.area as [number, number, number, number];
      const face = { id: 100_000 + mockMarked.length, key: String(args.key), kind: args.kind === "drawn" ? ("drawn" as const) : ("photo" as const), bbox: area, score: 1, size: Math.round((area[2] - area[0]) * 1000), marked: true as const };
      mockMarked.push(face);
      return [face];
    }
    case "faces_rename":
    case "faces_forget":
    case "faces_drop":
      return null;
    case "home_load":
      return args.device ? (mockDeviceHomes[String(args.device)] ?? null) : mockHome;
    case "home_save":
      if (args.device) mockDeviceHomes[String(args.device)] = args.data;
      else mockHome = args.data;
      return null;
    case "people_load":
      if (E2E && !mockPeople) {
        if (!mockFaceLabel.size) mockFaces();
        // Lena: three faces given her and one of someone else's, as a tag would (the rest of hers are
        // found by themselves, some less sure; the other one is a doubt).
        const hers = [...[...mockFaceLabel].filter(([, l]) => l === "p0").slice(0, 8), ...[...mockFaceLabel].filter(([, l]) => l === "p3").slice(0, 1)].map(([id]) => id);
        mockPeople = { version: 1, people: { pelena: { id: "pelena", name: "Lena Marie Johansson-Fairweather", kind: "person", from: null, portrait: null, added: 1 } }, faces: Object.fromEntries(hers.map((f) => [String(f), { p: "pelena" }])), no: [], not: {}, exclude: [], converted: null };
      }
      if (DEMO && !mockPeople) {
        const faces = await loadDemoFaces();
        const people = Object.entries(DEMO_PEOPLE).map(([who, name], n) => ({ id: `p-${who}`, name, kind: "person", from: null, portrait: null, added: n + 1 }));
        const given = faces.filter((f) => DEMO_PEOPLE[mockFaceLabel.get(f.id)!]).map((f) => [String(f.id), { p: `p-${mockFaceLabel.get(f.id)}`, ok: true }]);
        mockPeople = { version: 1, people: Object.fromEntries(people.map((p) => [p.id, p])), faces: Object.fromEntries(given), no: [], not: {}, exclude: [], converted: null };
      }
      return mockPeople;
    case "people_save":
      mockPeople = args.data;
      return null;
    case "artists_load":
      if (E2E && !mockArtists) {
        const key = items.find((i) => i.kind !== "video")?.key;
        const site = (await fakeSite) ?? NO_SITE;
        const { id, account, url } = site.examples.artist;
        mockArtists = { version: 1, artists: { arkaze: { id: "arkaze", name: "Kaze Studio of the Very Long Name Indeed", renamed: false, links: [{ platform: site.platform, id, account, url }], avatar: null, avatarAt: 0, bio: "Made up for the tests: draws hills, suns and the light between them.\nCommissions closed.", region: "Made-up Land", pages: [{ label: "Website", url: "https://example.org" }], fetched: 1, added: 1 } }, items: key ? { [key]: ["arkaze"] } : {}, dismissed: [] };
      }
      return mockArtists;
    case "artists_save":
      mockArtists = args.data;
      return null;
    case "artist_avatar_save":
      const site = await fakeSite;
      if (!site) throw "mock: no network";
      mockBlobs.set(String(args.name), await site.image(String(args.url)));
      return null;
    case "scrapbook_load":
      return mockScrapbook;
    case "scrapbook_save":
      mockScrapbook = args.data;
      return null;
    case "scrapbook_blob_put":
      mockBlobs.set(String(args.name), Uint8Array.from(atob(String(args.dataBase64)), (c) => c.charCodeAt(0)).buffer);
      return null;
    case "scrapbook_blob": {
      const b = mockBlobs.get(String(args.name));
      if (!b) throw `${args.name} is gone`;
      return b;
    }
    case "scrapbook_blob_delete":
      mockBlobs.delete(String(args.name));
      return null;
    case "find_state_load":
      return mockFindState;
    case "find_state_save":
      mockFindState = args.data;
      return null;
    case "find_image_hash": {
      // Two of Kaze's works (user 100) are pictures of the library: one as it is, one with a part
      // painted again; the rest are like nothing here.
      const work = Number(new URL(String(args.url)).pathname.split("/").pop()?.replace(/\D/g, "") || 0);
      const stills = items.filter((i) => i.kind === "image" && !i.albumKey);
      if (E2E && work === 97703 && stills[2]) return mockSig(stills[2]);
      if (E2E && work === 97707 && stills[9]) return mockSig(stills[9], 8, 7);
      if (E2E && work >= 97700 && work < 97800) return { ...mockSig({ key: `w${work}`, primary: "" }), width: 1201, height: 1700 };
      return { phash: "a5a5a5a5a5a5a5a5", quads: ["a5a5a5a5a5a5a5a5", "5a5a5a5a5a5a5a5a", "a5a5a5a5a5a5a5a5", "5a5a5a5a5a5a5a5a"], dhash: "0f0f0f0f0f0f0f0f", width: 540, height: 540 };
    }
    case "find_download": {
      // Each pick's files "downloaded" to the cache (paths only: Import below draws them from the made-up site).
      const works = args.works as { key: string; files: { name: string; url?: string }[]; animation?: { name: string } }[];
      await new Promise((r) => setTimeout(r, 600));
      return works.map((w, n) => ({
        key: w.key,
        files: w.animation
          ? [`/mock/cache/find/${n}/${w.animation.name.replace(/\.\w+$/, "")}.gif`]
          : w.files.map((f) => {
              const at = `/mock/cache/find/${n}/${f.name}`;
              if (f.url) downloaded.set(at, f.url);
              return at;
            }),
        error: null,
      }));
    }
    case "import_scan":
      return (args.sources as string[]).map((path, i) => ({ path, size: 2_000_000 + i * 1000, inside: path.startsWith(ROOT + "/") }));
    case "import_fingerprints":
      return (args.paths as string[]).map(() => null);
    case "import_files": {
      // In the library from now on: a picture from Find as the made-up site draws it, others shown with one of the volume's.
      const site = await fakeSite;
      return Promise.all(
        (args.items as { src: string; dest: string }[]).map(async (it) => {
          const to = `${resolve(it.dest)}/${it.src.split("/").pop()}`;
          origin.set(to, `${ROOT}/DCIM/100CANON/IMG_1003.png`);
          const url = downloaded.get(it.src);
          if (url && site) edited.set(to, URL.createObjectURL(new Blob([await site.image(url)], { type: "image/png" })));
          items.push(toItem([to], to, /\.mp4$/i.test(to) ? "video" : "image"));
          return to;
        }),
      );
    }
    case "plugin_log":
      console.log(`[plugin ${args.id}] ${args.level}: ${args.message}`);
      return null;
    case "read_media_image":
      return fetch(srcOf(String(args.path))).then((r) => r.arrayBuffer());
    case "write_media_file":
      return `${args.dir}/${args.name}`;
    case "replace_media_file": {
      const it = args.item as MediaItem;
      const target = `${it.primary.slice(0, it.primary.lastIndexOf("/") + 1)}${args.name as string}`;
      const trashed: [string, string][] = it.files.map((f) => [f, `${ROOT}/_deleted/${f.split("/").pop()}`]);
      items = items.filter((i) => i.key !== it.key);
      const ni = toItem([target], target, "image");
      items.push(ni);
      origin.set(target, served(it.primary));
      return { item: ni, trashed };
    }
    case "versions_load":
      return { links };
    case "version_info": {
      const path = args.path as string;
      const fp = fingerprintOf(path);
      const link = links[fp] ?? null;
      const at = (f: string) => items.find((i) => fingerprintOf(i.primary) === f)?.primary ?? null;
      const versions = Object.entries(links)
        .filter(([, l]) => l.from === fp)
        .map(([made, l]) => ({ made, link: l, path: at(made) }));
      if (!link && !versions.length) return { fp: null, link: null, kept: null, original: null, versions: [] };
      return { fp, link, kept: keptFor.get(path) ?? null, original: link ? at(link.from) : null, versions };
    }
    case "version_revert": {
      const it = args.item as MediaItem;
      const kept = keptFor.get(it.primary);
      if (!kept) throw "No original is kept for it";
      delete links[editFps.get(it.primary)!];
      for (const m of [edited, editFps, keptFor]) m.delete(it.primary);
      if (edited.has(kept)) edited.set(it.primary, edited.get(kept)!);
      const back = toItem([it.primary], it.primary, it.kind);
      items = [...items.filter((i) => i.key !== it.key), back];
      return { item: back, moves: [] };
    }
    case "kept_originals":
      return { originals: keptFor.size, bytes: keptFor.size * 2_400_000 };
    case "kept_originals_forget": {
      const n = keptFor.size;
      keptFor.clear();
      return n;
    }
    case "raw_preview":
      return fetch(FILES_BASE + "DCIM/100CANON/IMG_1000.jpg").then((r) => r.arrayBuffer());
    case "plugin:dialog|open": {
      const names = ["Keep", "Portfolio", "Family", "Maybe"];
      if ((args.options as { title?: string } | undefined)?.title?.includes("backup")) return "/Volumes/BACKUP_2TB/CANON_64";
      return `${ROOT}/${names[pickCount++ % names.length]}`;
    }
    case "engine_models":
      declareOwn();
      return {
        available: true,
        models: mockModels,
        used: mockModels.filter((m) => m.downloaded).reduce((n, m) => n + (m.size ?? 0), 0),
        chosen: mockChosen,
        downloading: false,
      };
    case "engine_choose":
      mockChosen = String(args.llm);
      return null;
    case "engine_download": {
      // A few seconds of progress, then the model (and the shared parts) are there.
      declareOwn();
      const ch = args.onProgress as { onmessage: (p: unknown) => void };
      const ids = mockModels.find((m) => m.id === args.id)?.kind === "plugin" ? [String(args.id)] : ["base", String(args.id)];
      const total = mockModels.filter((m) => ids.includes(m.id) && !m.downloaded).reduce((n, m) => n + (m.size ?? 0), 0);
      mockCancel = false;
      for (let i = 1; i <= 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (mockCancel) throw "cancelled";
        ch.onmessage({ completed: Math.round((total * i) / 20), total, name: "model.safetensors" });
      }
      for (const m of mockModels) if (ids.includes(m.id)) m.downloaded = true;
      return null;
    }
    case "engine_cancel_download":
      mockCancel = true;
      return null;
    case "engine_remove":
      for (const m of mockModels) if (args.id === "all" || m.id === args.id) m.downloaded = false;
      return null;
    case "plugin_engine_run": {
      // The page with a grey box drawn on it, as a plugin's pipeline might give back, or the refusal the
      // real engine gives while a model the plugin names isn't downloaded.
      declareOwn();
      const named = (mockPlugins.get(String(args.id))?.manifest.models ?? []) as string[];
      const missing = mockModels.find((m) => named.includes(m.id) && !m.downloaded);
      if (missing) throw `not downloaded: ${missing.id}`;
      const answer = await demoHooks.__demoEngine?.(args, srcOf(String(args.path)));
      if (answer) return answer;
      const res = await fetch(FILES_BASE + encodeURI(served(String(args.path)).slice(ROOT.length + 1)));
      const bmp = await createImageBitmap(await res.blob());
      const W = bmp.width, H = bmp.height;
      const canvas = new OffscreenCanvas(W, H);
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bmp, 0, 0);
      ctx.fillStyle = "#c8c8c8";
      ctx.fillRect(W * 0.4, H * 0.45, W * 0.2, H * 0.05);
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await new Promise((r) => setTimeout(r, 400));
      return { pngBase64: btoa(bin), width: W, height: H, result: {}, seconds: 0.4 };
    }
    case "plugin:app|version":
      return "0.1.0";
    case "plugin:event|listen":
      return 1;
    case "plugin:event|unlisten":
      return null;
    case "plugin:window|is_fullscreen":
      return false;
    case "plugin:window|set_fullscreen":
      return null;
    default:
      // Answered with nothing so the preview keeps running, but named: a command the mock lacks is a test of a different app.
      if (!unhandled.has(cmd)) {
        unhandled.add(cmd);
        console.warn("[mock] no answer for the command", cmd, args);
      }
      return null;
  }
}

(window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__: unknown }).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: () => {},
};
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke,
  transformCallback: () => 0,
  unregisterListener: () => {},
  convertFileSrc: (p: string, protocol?: string) => {
    if (protocol === "msplugin") return `${FILES_BASE}__plugin/${p}`;
    if (protocol === "vault") {
      const it = items.find((i) => i.vaultId === p);
      return it ? FILES_BASE + encodeURI(served(it.primary).slice(ROOT.length + 1)) : "";
    }
    // An edit's picture is an object URL: what the app adds (?w=…) goes after the # there.
    if (edited.has(p)) return edited.get(p)! + "#";
    return FILES_BASE + encodeURI(served(p).slice(ROOT.length + 1));
  },
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  plugins: {},
};

import type { MediaKind } from "./types";

const IMAGE = ["jpg", "jpeg", "png", "heic", "heif", "webp", "gif", "bmp", "tif", "tiff", "avif"];
const RAW = ["cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "dng", "raf", "orf", "rw2", "pef", "srw", "3fr", "erf", "kdc", "mrw", "x3f"];
const VIDEO = ["mp4", "mov", "m4v", "webm", "mkv", "avi", "mts", "m2ts", "mpg", "mpeg"];

/** Media kind from a file name, or null for anything the viewer cannot show. */
export function classifyName(name: string): MediaKind | null {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE.includes(ext)) return "image";
  if (RAW.includes(ext)) return "raw";
  if (VIDEO.includes(ext)) return "video";
  return null;
}

/** Files kept beside a picture (its edits, a live photo's notes): they go where the picture goes. */
const SIDECAR = ["xmp", "aae", "thm", "lrv", "pp3", "dop"];

/** The name a file is grouped into a picture by, as the backend groups them: up to its last dot, in small letters. */
const stemOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
};

/** Whether a file is part of a picture: one the viewer shows, or a sidecar beside one. */
const partOfPicture = (name: string) => !!classifyName(name) || SIDECAR.includes(name.split(".").pop()?.toLowerCase() ?? "");

/**
 * These paths with the other files of each picture among them, from a folder's listing: a RAW and
 * its JPEG, a live photo's still and its clip, a sidecar, one name in one folder (as the backend
 * groups them into one picture). They are moved, trashed and deleted together, never one alone.
 */
export function withPairs(entries: { name: string; path: string; isDir: boolean }[], paths: string[]): string[] {
  const picked = new Set(paths);
  const stems = new Set(entries.filter((e) => !e.isDir && picked.has(e.path) && partOfPicture(e.name)).map((e) => stemOf(e.name)));
  const more = entries.filter((e) => !e.isDir && !picked.has(e.path) && partOfPicture(e.name) && stems.has(stemOf(e.name))).map((e) => e.path);
  return [...paths, ...more];
}

/** The other files of a picture, from a folder's listing (see `withPairs`). */
export function pairedWith(entries: { name: string; path: string; isDir: boolean }[], path: string): { name: string; path: string }[] {
  return withPairs(entries, [path]).slice(1).map((p) => entries.find((e) => e.path === p)!);
}

/**
 * Of one picture's files (by name), the one it is known by, as the backend picks it: a developed
 * image before a video (a live photo's clip) before a RAW, the first by name among alike. Its key is
 * the picture's; a sidecar never is one. -1: none of them is a picture.
 */
export function primaryOf(names: string[]): number {
  const rank = { image: 0, video: 1, raw: 2 } as const;
  let best = -1;
  const order = names.map((_, i) => i).sort((a, b) => (names[a] < names[b] ? -1 : names[a] > names[b] ? 1 : 0));
  for (const i of order) {
    const k = classifyName(names[i]);
    if (k && (best < 0 || rank[k] < rank[classifyName(names[best])!])) best = i;
  }
  return best;
}

/** A new name for a picture's other file when the picture is renamed: the new name's stem, its own ending. */
export function renamedAlong(partner: string, newName: string): string {
  const dot = newName.lastIndexOf(".");
  const stem = dot > 0 ? newName.slice(0, dot) : newName;
  const own = partner.lastIndexOf(".");
  return own > 0 ? stem + partner.slice(own) : stem;
}

/** Whether a rename changes the name a picture's files are grouped by (not only an ending or letter case). */
export const stemChanged = (from: string, to: string) => stemOf(from) !== stemOf(to);

/** The name a file is grouped into its picture by, or null for a file that is no part of a picture. */
export const pictureStem = (name: string) => (partOfPicture(name) ? stemOf(name) : null);

import { describe, expect, it } from "vitest";
import { findGroups, planExact, SENSITIVITY, type DupeEntry } from "../lib/dupes";
import { keyAt, mover, rekeyRecord, slashed, splitPath, wentOf } from "../lib/moves";
import { primaryOf, renamedAlong, stemChanged, withPairs } from "../lib/kinds";
import type { MediaItem } from "../lib/types";

const item = (key: string): MediaItem => ({ key, primary: `/r/${key}`, files: [`/r/${key}`], name: key, kind: "image", dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false });
const entry = (key: string, fp: string) => ({ item: item(key), fp, image: { phash: [0, 0], quads: [[0, 0], [0, 0], [0, 0], [0, 0]], dhash: [0, 0], width: 10, height: 10 } }) as unknown as DupeEntry;

describe("one item listed twice", () => {
  it("is never its own exact copy, so Remove exact duplicates has nothing of it to trash", () => {
    // A vault's files seen again under a target outside the library: the same key twice.
    const twice = [entry("Pics/a.jpg", "F"), entry("Pics/a.jpg", "F")];
    expect(findGroups(twice, SENSITIVITY.normal)).toEqual([]);
    // With a real copy beside it, the group has each once.
    const groups = findGroups([...twice, entry("Other/a.jpg", "F")], SENSITIVITY.normal);
    expect(groups.map((g) => g.members.map((m) => m.item.key).sort())).toEqual([["Other/a.jpg", "Pics/a.jpg"]]);
    // A group handed over with a member twice (an older scan's) plans no trash for the copy kept.
    const m = { item: item("Pics/a.jpg"), notes: [], image: { phash: [0, 0], quads: [], dhash: [0, 0], width: 10, height: 10 } } as never;
    expect(planExact([{ id: "g", kind: "exact", members: [m, { ...(m as object) } as never] }], () => ({ tags: [] }))).toEqual([]);
  });
});

describe("moves the app made itself", () => {
  it("put what moved over what a file gone since left under the new name", () => {
    const rec = { "in/a.jpg": 9, "Dest/a.jpg": 2 };
    // Found moved (in Finder): the new name's own stays.
    expect(rekeyRecord(rec, mover([["in/a.jpg", "Dest/a.jpg"]], true))).toEqual({ "Dest/a.jpg": 2 });
    // Moved by the app onto a name free on the drive: the 2 is of a file gone, the 9 is this one's.
    expect(rekeyRecord(rec, mover([["in/a.jpg", "Dest/a.jpg"]], true, true))).toEqual({ "Dest/a.jpg": 9 });
    expect(rekeyRecord(rec, mover([["in", "Dest"]], false, true))).toEqual({ "Dest/a.jpg": 9 });
    // Tags, kept beside each other otherwise, are the moved file's alone.
    const tags = { a: ["x"], b: ["stale"] };
    expect(rekeyRecord(tags, mover([["a", "b"]], true, true), (here, moved) => [...moved, ...here])).toEqual({ b: ["x"] });
  });
});

describe("paths as the backend gives them", () => {
  it("are matched with / between their parts on Windows, and a \\ is a letter elsewhere", () => {
    expect(slashed("C:\\Lib\\Pics\\a.jpg", true)).toBe("C:/Lib/Pics/a.jpg");
    expect(slashed("/Vol/a\\b.jpg", false)).toBe("/Vol/a\\b.jpg");
    expect(keyAt("C:\\Lib", "C:\\Lib\\Pics\\a.jpg", true)).toBe("Pics/a.jpg");
    expect(keyAt("C:\\Lib\\", "C:\\Lib", true)).toBe("");
    expect(keyAt("/Vol/Lib", "/Vol/Lib/Pics/a.jpg", false)).toBe("Pics/a.jpg");
    expect(keyAt("/Vol/Lib", "/Vol/Other/a.jpg", false)).toBe("/Vol/Other/a.jpg");
    expect(splitPath("C:\\Lib\\_deleted\\Album", true)).toEqual({ dir: "C:/Lib/_deleted", name: "Album" });
  });
});

describe("what went of a delete or an Empty trash stopped half way", () => {
  it("is the files no longer there, and the folders none of them is left in", () => {
    const before = ["_deleted/a.jpg", "_deleted/Book/01.jpg", "_deleted/Book/02.jpg", "_deleted/Trip/x.jpg", "_deleted/Trip/y.jpg"];
    const after = ["_deleted/Trip/y.jpg"];
    expect(wentOf(before, after, "_deleted")).toEqual({ keys: ["_deleted/a.jpg", "_deleted/Book/01.jpg", "_deleted/Book/02.jpg", "_deleted/Trip/x.jpg"], folders: ["_deleted/Book"] });
  });
});

describe("a picture's files in Files", () => {
  const e = (name: string, isDir = false) => ({ name, path: `/v/in/${name}`, isDir });
  const listing = [e("IMG_1.JPG"), e("IMG_1.CR2"), e("IMG_1.xmp"), e("IMG_2.HEIC"), e("img_2.mov"), e("IMG_1"), e("notes.txt"), e("IMG_1.txt"), e("IMG_3.jpg", true)];
  it("go together: the RAW with its JPEG, a live photo's clip, a sidecar; nothing else of that name", () => {
    expect(withPairs(listing, ["/v/in/IMG_1.CR2"])).toEqual(["/v/in/IMG_1.CR2", "/v/in/IMG_1.JPG", "/v/in/IMG_1.xmp"]);
    expect(withPairs(listing, ["/v/in/IMG_2.HEIC", "/v/in/notes.txt"])).toEqual(["/v/in/IMG_2.HEIC", "/v/in/notes.txt", "/v/in/img_2.mov"]);
    expect(withPairs(listing, ["/v/in/IMG_1.txt"])).toEqual(["/v/in/IMG_1.txt"]);
  });
  it("are known by the file the backend shows: an image, else the video, else the RAW", () => {
    expect(primaryOf(["IMG_1.CR2", "IMG_1.xmp", "IMG_1.JPG"])).toBe(2);
    expect(primaryOf(["b.mov", "b.dng"])).toBe(0);
    expect(primaryOf(["a.xmp"])).toBe(-1);
  });
  it("are renamed along with the picture, each keeping its own ending", () => {
    expect(renamedAlong("IMG_1.CR2", "Beach.jpg")).toBe("Beach.CR2");
    expect(stemChanged("IMG_1.JPG", "img_1.jpg")).toBe(false);
    expect(stemChanged("IMG_1.JPG", "Beach.JPG")).toBe(true);
  });
});

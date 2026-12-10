import { describe, expect, it } from "vitest";
import { findMoves, firstSeenIn, goneOrphan, identityOf, nextSnapshot, reusedKeys, type Identity } from "../lib/reconcile";
import { folderMoves, mover, rekeyRecord } from "../lib/moves";
import type { MediaItem } from "../lib/types";

function item(key: string, size: number, modified: number): MediaItem {
  const name = key.split("/").pop()!;
  return { key, primary: "/root/" + key, files: ["/root/" + key], kind: "image", name: name.replace(/\.[^.]+$/, ""), dir: key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "", size, modified, hasRaw: false, hasVideo: false };
}
const search = (orphans: Record<string, Partial<Identity> & { byName?: boolean }>, items: MediaItem[], taken: string[] = [], fps: Record<string, string> = {}) =>
  findMoves({ orphans: new Map(Object.entries(orphans)), items, taken: new Set(taken), firstSeen: () => undefined, fingerprint: async (p) => fps[p] ?? "x" });

describe("files moved outside the app are found again", () => {
  it("by size, time and name", async () => {
    const before = item("DCIM/IMG_1.jpg", 1000, 50);
    const after = item("Trips/Iceland/IMG_1.jpg", 1000, 50);
    expect(await search({ [before.key]: identityOf(before) }, [after, item("DCIM/other.jpg", 1000, 50)])).toEqual([["DCIM/IMG_1.jpg", "Trips/Iceland/IMG_1.jpg"]]);
  });

  it("by content when size, time and name are all ambiguous", async () => {
    const before = item("a/IMG_1.jpg", 1000, 50);
    const c1 = item("b/IMG_1.jpg", 1000, 50);
    const c2 = item("c/IMG_1.jpg", 1000, 50);
    expect(await search({ [before.key]: { ...identityOf(before), f: "fp-B" } }, [c1, c2], [], { [c1.primary]: "fp-A", [c2.primary]: "fp-B" })).toEqual([["a/IMG_1.jpg", "c/IMG_1.jpg"]]);
  });

  it("not when nothing matches, or it is ambiguous without a fingerprint", async () => {
    const before = item("a/IMG_1.jpg", 1000, 50);
    expect(await search({ [before.key]: identityOf(before) }, [item("b/x.jpg", 999, 50)])).toEqual([]);
    expect(await search({ [before.key]: identityOf(before) }, [item("b/IMG_1.jpg", 1000, 50), item("c/IMG_1.jpg", 1000, 50)])).toEqual([]);
  });

  it("never onto a file that has something of its own", async () => {
    const gone = item("a/IMG_1.jpg", 1000, 50);
    const rated = item("b/IMG_1.jpg", 1000, 50);
    expect(await search({ [gone.key]: identityOf(gone) }, [rated], [rated.key])).toEqual([]);
  });

  it("an old rating without size and time: only by a name unique on both sides; anything else not by name alone", async () => {
    expect(await search({ "old/IMG_7.jpg": { byName: true } }, [item("new/IMG_7.jpg", 1, 1)])).toEqual([["old/IMG_7.jpg", "new/IMG_7.jpg"]]);
    expect(await search({ "old/IMG_7.jpg": { byName: true }, "other/IMG_7.jpg": { byName: true } }, [item("new/IMG_7.jpg", 1, 1)])).toEqual([]);
    expect(await search({ "old/IMG_7.jpg": {} }, [item("new/IMG_7.jpg", 1, 1)])).toEqual([]);
  });
});

describe("keys follow moved files and folders", () => {
  it("a file, or a folder with everything under it, never a folder that only starts the same", () => {
    const move = mover([["Albums/Trip", "Albums/Iceland 2024"], ["DCIM/a.jpg", "Sorted/a.jpg"]]);
    expect(move("Albums/Trip")).toBe("Albums/Iceland 2024");
    expect(move("Albums/Trip/p01.jpg")).toBe("Albums/Iceland 2024/p01.jpg");
    expect(move("Albums/Trip 2/p01.jpg")).toBeNull();
    expect(move("DCIM/a.jpg")).toBe("Sorted/a.jpg");
    expect(move("DCIM/b.jpg")).toBeNull();
  });

  it("a record keeps what is already at the new key, and swapped keys swap", () => {
    expect(rekeyRecord({ a: 1, b: 2 }, mover([["c", "d"]]))).toBeNull();
    expect(rekeyRecord({ a: 1, b: 2 }, mover([["a", "b"]]))).toEqual({ b: 2 });
    expect(rekeyRecord({ a: 1, b: 2 }, mover([["a", "b"], ["b", "a"]]))).toEqual({ b: 1, a: 2 });
  });

  it("a folder moved whole is read from its files, unless something stayed behind", () => {
    const moves: [string, string][] = [["Albums/Trip/p1.jpg", "Albums/Iceland/p1.jpg"], ["Albums/Trip/p2.jpg", "Albums/Iceland/p2.jpg"], ["DCIM/x.jpg", "Sorted/x.jpg"]];
    const known = ["Albums/Trip/p1.jpg", "Albums/Trip/p2.jpg", "DCIM/x.jpg", "DCIM/y.jpg"];
    expect(folderMoves(moves, ["Albums/Iceland/p1.jpg", "Albums/Iceland/p2.jpg", "Sorted/x.jpg", "DCIM/y.jpg"], known)).toEqual([["Albums/Trip", "Albums/Iceland"]]);
    // Split up between two folders: not a folder move.
    expect(folderMoves([["A/1.jpg", "B/1.jpg"], ["A/2.jpg", "C/2.jpg"]], [], ["A/1.jpg", "A/2.jpg"])).toEqual([]);
  });

  it("a few files are never enough to move a folder (a sort target, an album root)", () => {
    // A target that still holds files keeps its path when two of its files were dragged elsewhere.
    const dragged: [string, string][] = [["Family/a.jpg", "Other/a.jpg"], ["Family/b.jpg", "Other/b.jpg"]];
    const known = ["Family/a.jpg", "Family/b.jpg", "Family/c.jpg"];
    expect(folderMoves(dragged, ["Other/a.jpg", "Other/b.jpg", "Family/c.jpg"], known)).toEqual([]);
    // Nor when what it still holds wasn't seen (a folder the scan couldn't read counts as there).
    expect(folderMoves(dragged, ["Other/a.jpg", "Other/b.jpg", "Family/sub/d.jpg"], [...known, "Family/sub/d.jpg"])).toEqual([]);
    // One file the last look knew there: not enough to say the folder went.
    expect(folderMoves([["Solo/a.jpg", "Else/a.jpg"]], ["Else/a.jpg"], ["Solo/a.jpg"])).toEqual([]);
    // A file of it found gone somewhere else: the folder was emptied, not moved.
    expect(folderMoves([...dragged, ["Family/c.jpg", "Third/c.jpg"]], ["Other/a.jpg", "Other/b.jpg", "Third/c.jpg"], known)).toEqual([]);
    // Without a snapshot nothing is known of what was in it: no folder moves.
    expect(folderMoves(dragged, ["Other/a.jpg", "Other/b.jpg"], [])).toEqual([]);
    // Every file it had went to one place (or is gone), at least two: it moved.
    expect(folderMoves(dragged, ["Other/a.jpg", "Other/b.jpg"], known)).toEqual([["Family", "Other"]]);
  });
});

describe("looks by different computers", () => {
  it("what turned up after a file went is judged by the look's number, not by clocks that needn't agree", async () => {
    const p = item("old/p.jpg", 7, 7);
    const other = item("x/other.jpg", 1, 1);
    // Looked at on a computer whose clock is ahead: p there, then missing.
    const s1 = nextSnapshot(null, [p, other], () => true, 10_000_000);
    const s2 = nextSnapshot(s1, [other], () => true, 10_000_500);
    // Then on one whose clock is behind: p turns up elsewhere, first seen "earlier" than it went.
    const back = item("new/p.jpg", 7, 7);
    const s3 = nextSnapshot(s2, [other, back], () => true, 5_000);
    const orphan = goneOrphan(s3.gone["old/p.jpg"]);
    const found = await findMoves({ orphans: new Map([["old/p.jpg", orphan]]), items: [other, back], taken: new Set(), firstSeen: (k) => firstSeenIn(s3, k), fingerprint: async () => "?" });
    expect(found).toEqual([["old/p.jpg", "new/p.jpg"]]);
    // By the clocks alone it would have been refused.
    const byTime = await findMoves({ orphans: new Map([["old/p.jpg", { s: 7, m: 7, lastSeen: 10_000_000 }]]), items: [other, back], taken: new Set(), firstSeen: (k) => ({ at: firstSeenIn(s3, k).at }), fingerprint: async () => "?" });
    expect(byTime).toEqual([]);
  });

  it("a snapshot from before looks were counted is still read, by its times", async () => {
    const old = { version: 1 as const, at: 1000, files: { x: { "other.jpg": [1, 1, 500] as [number, number, number] } }, gone: { "old/p.jpg": [7, 7, 1000] as [number, number, number] } };
    expect(goneOrphan(old.gone["old/p.jpg"])).toEqual({ s: 7, m: 7, lastSeen: 1000 });
    expect(firstSeenIn(old, "x/other.jpg")).toEqual({ scan: undefined, at: 500 });
    const next = nextSnapshot(old, [item("x/other.jpg", 1, 1)], () => true, 2000);
    // What was there counts as seen at look 0; the next look is 1.
    expect(next.scan).toBe(1);
    expect(next.files.x["other.jpg"]).toEqual([1, 1, 500, 0]);
    expect(next.gone["old/p.jpg"]).toEqual([7, 7, 1000]);
  });
});

describe("a name reused", () => {
  it("only when the size and the time both changed and a new file has the old ones", () => {
    const s1 = nextSnapshot(null, [item("in/a.jpg", 10, 1), item("in/b.jpg", 30, 3)], () => true, 1000);
    const all = () => true;
    // a reused (its old self new elsewhere); b edited in place (nothing like it elsewhere).
    const now = [item("in/a.jpg", 20, 5), item("Kept/a.jpg", 10, 1), item("in/b.jpg", 31, 4)];
    expect([...reusedKeys(s1, now, all).keys()]).toEqual(["in/a.jpg"]);
    expect(reusedKeys(s1, now, all).get("in/a.jpg")).toMatchObject({ s: 10, m: 1, lastScan: 1 });
    // Only the time changed (touched): the same file.
    expect(reusedKeys(s1, [item("in/a.jpg", 10, 5), item("Kept/a.jpg", 10, 1)], all).size).toBe(0);
    // Nothing kept for it: not looked into.
    expect(reusedKeys(s1, now, () => false).size).toBe(0);
  });
});

describe("the work of looking", () => {
  it("reads each file's content once, however many missing files it could be", async () => {
    const orphans = new Map([
      ["a/IMG_1.jpg", { s: 1000, m: 50, f: "fp-A" }],
      ["b/IMG_1.jpg", { s: 1000, m: 50, f: "fp-B" }],
    ]);
    const c1 = item("c/IMG_1.jpg", 1000, 50);
    const c2 = item("d/IMG_1.jpg", 1000, 50);
    const read: string[] = [];
    const found = await findMoves({
      orphans,
      items: [c1, c2],
      taken: new Set(),
      firstSeen: () => undefined,
      fingerprint: async (p) => (read.push(p), p === c1.primary ? "fp-B" : "fp-A"),
    });
    expect(new Map(found)).toEqual(new Map([["a/IMG_1.jpg", "d/IMG_1.jpg"], ["b/IMG_1.jpg", "c/IMG_1.jpg"]]));
    expect(read.sort()).toEqual([c1.primary, c2.primary]);
  });

  it("can be stopped: what wasn't looked at closely is left, nothing taken on half a look", async () => {
    const orphans = new Map([
      ["a/IMG_1.jpg", { s: 1000, m: 50, f: "fp-A" }],
      ["b/IMG_1.jpg", { s: 1000, m: 50, f: "fp-B" }],
      ["z/solo.jpg", { s: 77, m: 7 }],
    ]);
    const items = [item("c/IMG_1.jpg", 1000, 50), item("d/IMG_1.jpg", 1000, 50), item("y/solo.jpg", 77, 7)];
    const steps: number[] = [];
    const found = await findMoves({ orphans, items, taken: new Set(), firstSeen: () => undefined, fingerprint: async () => "fp-A", pass: async (done, total) => (steps.push(done), expect(total).toBe(6), done < 1) });
    // The one of a kind was taken before the close look; the two alike weren't.
    expect(found).toEqual([["z/solo.jpg", "y/solo.jpg"]]);
    expect(steps).toEqual([0, 1]);
  });
});

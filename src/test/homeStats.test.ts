import { describe, expect, it } from "vitest";
import { partsOf, slices, topParts, type ChartData } from "../home/statsData";

const item = (key: string, size: number, modified = 0, kind = "image") => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], name: key, kind, dir: "", size, modified, hasRaw: false, hasVideo: false }) as never;
const now = new Date(2026, 11, 6).getTime();
const data = (more: Partial<ChartData> = {}): ChartData => ({ items: [], among: null, ratings: {}, tags: null, people: null, faces: [], artists: null, days: {}, now, ...more });

describe("a chart on the Home", () => {
  const items = [item("in/a.jpg", 100), item("in/b.JPG", 300), item("kept/c.png", 50), item("d.mp4", 1000, 0, "video")];

  it("splits the pictures by file type and by top folder, by how many or by room", () => {
    expect(partsOf({ of: "types", as: "pie" }, data({ items }))).toEqual([{ label: "JPG", value: 2 }, { label: "MP4", value: 1 }, { label: "PNG", value: 1 }]);
    expect(partsOf({ of: "types", as: "pie", bytes: true }, data({ items }))[0]).toEqual({ label: "MP4", value: 1000 });
    expect(partsOf({ of: "folders", as: "pie", bytes: true }, data({ items }))).toEqual([{ label: "(top)", value: 1000 }, { label: "in", value: 400 }, { label: "kept", value: 50 }]);
  });

  it("counts each rating from 10 down, the unrated last; and what is from each of the last months", () => {
    const rated = partsOf({ of: "ratings", as: "bars" }, data({ items, ratings: { "in/a.jpg": 10, "in/b.JPG": 7, "kept/c.png": 7 } }));
    expect(rated.map((p) => p.label)).toEqual(["10", "9", "8", "7", "6", "5", "4", "3", "2", "1", "Unrated"]);
    expect([rated[0].value, rated[3].value, rated[10].value]).toEqual([1, 2, 1]);
    const dated = [item("a.jpg", 1, new Date(2026, 11, 2).getTime()), item("b.jpg", 1, new Date(2026, 10, 20).getTime()), item("c.jpg", 1, new Date(2026, 10, 1).getTime()), item("old.jpg", 1, new Date(2020, 0, 1).getTime())];
    const months = partsOf({ of: "added", as: "line" }, data({ items: dated }));
    expect(months).toHaveLength(24);
    expect(months.slice(-2).map((p) => p.value)).toEqual([2, 1]);
    expect(months.reduce((n, p) => n + p.value, 0)).toBe(3);
  });

  it("sizes each tag of a folder, each person and each artist by what is theirs: of everything, or only of the pictures its filters chose", () => {
    const tags = { types: ["motives", "places"], tags: { "in/a.jpg": ["motives/sea", "places/home"], "in/b.JPG": ["motives/sea"], "album:x": ["motives/night_sky"], "": ["motives/empty"] } } as never;
    expect(partsOf({ of: "tags", as: "bars" }, data({ items, tags }))).toEqual([{ id: "motives/sea", label: "sea", value: 2 }, { id: "motives/night_sky", label: "night sky", value: 1 }]);
    expect(partsOf({ of: "tags", as: "bars", tagType: "places" }, data({ items, tags }))).toEqual([{ id: "places/home", label: "home", value: 1 }]);
    expect(partsOf({ of: "tags", as: "bars" }, data({ among: new Set(["in/a.jpg"]), tags }))).toEqual([{ id: "motives/sea", label: "sea", value: 1 }]);
    const who = (id: string, name: string, kind: string) => ({ id, name, kind, from: null, portrait: null, added: 0 });
    const people = { people: { p1: who("p1", "Lena", "person"), c1: who("c1", "Rin", "character"), none: who("none", "No one", "person") }, faces: { "1": { p: "p1" }, "2": { p: "p1" }, "3": { p: "c1" } }, present: { "kept/c.png": ["c1"] } } as never;
    const faces = [1, 2, 3].map((id) => ({ id, key: id === 3 ? "in/b.JPG" : "in/a.jpg" }) as never);
    // Lena twice in one picture is one picture; Rin in one by her face and one with no face showing.
    expect(partsOf({ of: "people", as: "bars" }, data({ people, faces }))).toEqual([{ id: "c1", label: "Rin", value: 2 }, { id: "p1", label: "Lena", value: 1 }]);
    expect(partsOf({ of: "people", as: "bars", who: "person" }, data({ people, faces })).map((p) => p.label)).toEqual(["Lena"]);
    expect(partsOf({ of: "kinds", as: "pie" }, data({ people }))).toEqual([{ label: "People", value: 2 }, { label: "Characters", value: 1 }]);
    // Folders kept off the Home: only who and what is in the rest is counted, or named at all.
    const among = new Set(["in/b.JPG", "kept/c.png"]);
    expect(partsOf({ of: "people", as: "bars" }, data({ people, faces, among }))).toEqual([{ id: "c1", label: "Rin", value: 2 }]);
    expect(partsOf({ of: "kinds", as: "pie" }, data({ people, faces, among }))).toEqual([{ label: "People", value: 0 }, { label: "Characters", value: 1 }]);
    expect(partsOf({ of: "tags", as: "bars" }, data({ tags, among })).map((p) => p.label)).toEqual(["sea"]);
    const artists = { artists: { a1: { id: "a1", name: "Kaze" } }, items: { "in/a.jpg": ["a1"], "album:x": ["a1"], "gone.jpg": ["nobody"] } } as never;
    expect(partsOf({ of: "artists", as: "bars" }, data({ artists }))).toEqual([{ id: "a1", label: "Kaze", value: 2 }]);
  });

  it("adds up the hours on show in each of the last weeks", () => {
    const day = (back: number) => ((d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`)(new Date(now - back * 86_400_000));
    // Half an hour today, an hour eight days ago, and an hour long before the weeks shown.
    const weeks = partsOf({ of: "time", as: "line" }, data({ days: { [day(0)]: 1_800_000, [day(8)]: 3_600_000, [day(400)]: 3_600_000 } }));
    expect(weeks).toHaveLength(12);
    expect(weeks.slice(-2).map((p) => p.value)).toEqual([1, 0.5]);
  });

  it("keeps a pie to a few slices, the rest as one; and draws them round from the top", () => {
    const parts = [5, 4, 3, 2, 1, 0].map((value, i) => ({ label: `p${i}`, value }));
    expect(topParts(parts, 3)).toEqual([{ label: "p0", value: 5 }, { label: "p1", value: 4 }, { label: "Other", value: 6 }]);
    expect(topParts(parts, 8)).toHaveLength(5);
    const halves = slices([1, 1], 50);
    expect(halves[0]).toBe("M 50 50 L 50.000 0.000 A 50 50 0 0 1 50.000 100.000 Z");
    expect(slices([3], 50)[0]).toContain("A 50 50 0 1 1 50 100");
    expect(slices([0, 0], 50)).toEqual(["", ""]);
  });
});

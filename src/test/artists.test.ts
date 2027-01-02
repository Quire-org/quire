import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ItemSource } from "../lib/types";

const saved = vi.hoisted(() => ({ docs: [] as unknown[], deleted: [] as string[], hashes: {} as Record<string, unknown> }));

vi.mock("../lib/api", () => ({
  api: {
    artistsLoad: vi.fn(async () => null),
    artistsSave: vi.fn(async (_root: string, doc: unknown) => void saved.docs.push(doc)),
    scrapbookBlobDelete: vi.fn(async (_root: string, name: string) => void saved.deleted.push(name)),
    saveLibrary: vi.fn(async () => {}),
    findImageHash: vi.fn(async (_plugin: string, url: string) => saved.hashes[url] ?? null),
    findStateLoad: vi.fn(async () => null),
    findStateSave: vi.fn(async () => {}),
  },
  fileSrc: (p: string) => "file://" + p,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));

const { unclaimed, listOf, countsOf, linkedArtist, sameArtists, useArtists, PACE } = await import("../artistsStore");
PACE.list = 0;
PACE.fetch = 0;
const { useFinders } = await import("../plugins/find");
const { useStore } = await import("../store");
// Taken in by the store later (a source's platform tags): loaded now, so that never comes after the test is done.
await import("../tagsStore");

const src = (authorId: string, name: string): ItemSource => ({ platform: "example", id: "w" + authorId, url: "", title: "", author: { id: authorId, name, account: name.toLowerCase() }, tags: [], date: null, adult: false, added: 0 });

beforeEach(async () => {
  saved.docs.length = 0;
  saved.deleted.length = 0;
  useStore.setState({ root: "/vol" } as never);
  useStore.setState({ allLoaded: false, allItems: [] });
  useArtists.setState({ doc: null, docRoot: null, open: null, busy: {} });
  await useArtists.getState().load();
});


const items = (...keys: string[]) => keys.map((key) => ({ key }));
const page = (key: string) => ({ key, albumKey: key.slice(0, key.lastIndexOf("/")) });
const doc = () => useArtists.getState().doc!;

describe("what came in from Find", () => {
  it("is grouped by its maker's account, leaving out what has an artist, is gone, or whose artist was removed", () => {
    const sources = { "a/1.png": src("7", "Kaze"), "a/2.png": src("7", "Kaze"), "b/3.png": src("8", "Mori"), "gone.png": src("8", "Mori"), "c/4.png": src("9", "Nori") };
    const had = { version: 1 as const, artists: {}, items: { "b/3.png": ["x"] }, dismissed: ["example:9"] };
    const s = unclaimed(had, sources, items("a/1.png", "a/2.png", "b/3.png", "c/4.png"));
    expect(s.map((g) => [g.key, g.name, g.items])).toEqual([["example:7", "Kaze", ["a/1.png", "a/2.png"]]]);
    expect(s[0].artist).toBeNull();
  });

  it("gives an album to who made it, not one put together from several makers or mostly from elsewhere", () => {
    const sources = { "M/one/1.png": src("7", "Kaze"), "M/one/2.png": src("7", "Kaze"), "M/two/1.png": src("7", "Kaze"), "M/two/2.png": src("8", "Mori"), "M/three/1.png": src("7", "Kaze") };
    const pages = ["M/one/1.png", "M/one/2.png", "M/two/1.png", "M/two/2.png", "M/three/1.png", "M/three/2.png", "M/three/3.png"].map(page);
    expect(unclaimed(doc(), sources, pages).map((g) => g.items)).toEqual([["album:M/one"]]);
  });

  const comeIn = (sources: Record<string, ItemSource>, all: { key: string; albumKey?: string }[]) => {
    useStore.setState({ allLoaded: true, allItems: all, library: { sources, albumRoots: ["M"] } } as never);
    useArtists.getState().adopt();
  };

  it("goes to the artist linked to that account, albums too, else to one made for it, among those from imports", () => {
    const kaze = useArtists.getState().create("Kaze Studio", { platform: "example", id: "7", account: "kaze", url: null, followed: true })!;
    comeIn({ "a/1.png": src("7", "Kaze"), "M/one/1.png": src("7", "Kaze"), "b/3.png": src("8", "Mori") }, [...items("a/1.png", "b/3.png"), page("M/one/1.png")]);
    const mori = linkedArtist(doc(), "example", "8")!;
    expect(doc().items).toEqual({ "a/1.png": [kaze], "album:M/one": [kaze], "b/3.png": [mori.id] });
    expect(countsOf(doc(), true)[kaze]).toBe(1);
    expect([listOf(doc().artists[kaze]), listOf(mori)]).toEqual(["yours", "imported"]);
    // Followed there, or put there by hand, they are yours; by hand wins.
    useArtists.getState().noteFollowed("example", "8", true);
    expect(listOf(doc().artists[mori.id])).toBe("yours");
    useArtists.getState().setList(mori.id, "imported");
    expect(listOf(doc().artists[mori.id])).toBe("imported");
  });

  it("keeps a page's own artist: one page doesn't make the album theirs, and one moved in and back is theirs still", () => {
    const kaze = useArtists.getState().create("Kaze")!;
    useArtists.getState().assign(["a/1.png"], kaze);
    const move = (from: string, to: string) => useArtists.getState().follow(Object.assign((k: string) => (k === from ? to : null), { made: true }));
    move("a/1.png", "M/one/1.png");
    comeIn({}, ["M/one/1.png", "M/one/2.png", "M/one/3.png"].map(page));
    expect(doc().items).toEqual({ "M/one/1.png": [kaze] });
    // An album of it alone is theirs.
    comeIn({}, [page("M/one/1.png")]);
    expect(doc().items).toEqual({ "album:M/one": [kaze] });
    move("M/one/1.png", "a/1.png");
    comeIn({}, items("a/1.png"));
    expect(doc().items["a/1.png"]).toEqual([kaze]);
    // The album said to be another's by hand: so are its pages, out of it too.
    move("a/1.png", "M/two/1.png");
    comeIn({}, [page("M/two/1.png")]);
    const mori = useArtists.getState().create("Mori")!;
    useArtists.getState().assign(["album:M/two"], mori);
    move("M/two/1.png", "a/1.png");
    comeIn({}, items("a/1.png"));
    expect(doc().items["a/1.png"]).toBeUndefined();
  });

  it("takes an album back that it gave, once other makers' pages join, but not one given by hand", () => {
    const sources = { "M/one/1.png": src("7", "Kaze"), "M/one/2.png": src("8", "Mori") };
    comeIn(sources, [page("M/one/1.png")]);
    const kaze = linkedArtist(doc(), "example", "7")!.id;
    expect(doc().items).toEqual({ "album:M/one": [kaze] });
    comeIn(sources, [page("M/one/1.png"), page("M/one/2.png")]);
    expect(doc().items).toEqual({});
    useArtists.getState().assign(["album:M/one"], kaze);
    comeIn(sources, [page("M/one/1.png"), page("M/one/2.png")]);
    expect(doc().items).toEqual({ "album:M/one": [kaze] });
  });

  it("stays followed when another of a platform's sites says otherwise, and keeps when it was asked through a merge", () => {
    const kaze = useArtists.getState().create("Kaze", { platform: "example", id: "7", account: "kaze", url: null, followed: true })!;
    const followed = () => doc().artists[kaze].links[0].followed;
    useFinders.setState({ finders: { p: { pluginId: "p", platform: "example", sites: { current: "b" } } as never } });
    useArtists.getState().noteFollowed("example", "7", false);
    expect(followed()).toBe(true);
    // Said by the reader, here: they unfollowed them.
    useArtists.getState().noteFollowed("example", "7", false, true);
    expect(followed()).toBe(false);
    useArtists.getState().noteFollowed("example", "7", true);
    useFinders.setState({ finders: {} });
    useArtists.getState().noteFollowed("example", "7", false);
    expect(followed()).toBe(false);
    const other = useArtists.getState().create("Kaze K")!;
    useArtists.setState({ doc: { ...doc(), artists: { ...doc().artists, [kaze]: { ...doc().artists[kaze], fetched: 5 } } } });
    useArtists.getState().merge(kaze, other);
    expect(doc().artists[other].fetched).toBe(5);
  });

  it("isn't given again once said not to be theirs, nor makes a removed artist again", () => {
    const sources = { "a/1.png": src("7", "Kaze"), "a/2.png": src("7", "Kaze") };
    comeIn(sources, items("a/1.png", "a/2.png"));
    const kaze = linkedArtist(doc(), "example", "7")!.id;
    useArtists.getState().unassign(["a/1.png"], kaze);
    comeIn(sources, items("a/1.png", "a/2.png"));
    expect(doc().items).toEqual({ "a/2.png": [kaze] });
    // Given by hand after all.
    useArtists.getState().assign(["a/1.png"], kaze);
    expect(doc().notTheirs).toEqual([]);
    useArtists.getState().remove(kaze);
    comeIn(sources, items("a/1.png", "a/2.png"));
    expect(doc().artists).toEqual({});
  });

  it("whose album's pages were given one by one has the album instead", () => {
    const kaze = useArtists.getState().create("Kaze")!;
    useArtists.setState({ doc: { ...doc(), items: { "M/one/1.png": [kaze], "M/one/2.png": [kaze], "M/two/1.png": [kaze], "M/two/2.png": ["other"] } } });
    comeIn({}, ["M/one/1.png", "M/one/2.png", "M/two/1.png", "M/two/2.png"].map(page));
    expect(doc().items).toEqual({ "album:M/one": [kaze], "M/two/1.png": [kaze], "M/two/2.png": ["other"] });
  });

  it("from a maker known on another platform than the work's is theirs there, linked by their page", async () => {
    const pinned = (n: string): ItemSource => ({ ...src("", ""), platform: "pinboard-site", id: "p" + n, author: { id: "inkpot", name: "Inkpot", account: "Inkpot", platform: "sketchsite", url: "https://sketch.example.net/Inkpot" } });
    const [s] = unclaimed(doc(), { "r/1.png": pinned("1"), "r/2.png": pinned("2") }, items("r/1.png", "r/2.png"));
    expect(s).toMatchObject({ key: "sketchsite:inkpot", platform: "sketchsite", authorId: "inkpot", url: "https://sketch.example.net/Inkpot", items: ["r/1.png", "r/2.png"] });
    // No plugin offers that platform: the artist is made and linked, with nothing to fill in from.
    const id = await useArtists.getState().accept(s);
    expect(doc().artists[id!]).toMatchObject({ name: "Inkpot", renamed: false, links: [{ platform: "sketchsite", id: "inkpot", account: "Inkpot", url: "https://sketch.example.net/Inkpot" }] });
  });

  it("can be linked to one of the library's artists instead: theirs, and they are filled in only with what they lack", async () => {
    const { useFinders, finder } = await import("../plugins/find");
    useFinders.setState({ finders: { "other-find": { pluginId: "other-find", name: "Other", platform: "other", imageHeaders: {}, sections: [] } } } as never);
    const prof = vi.spyOn(finder, "artist").mockResolvedValue({ id: "kd", name: "kaze_draws", account: "kaze_draws", avatar: null, followed: true, works: 3, url: "https://other.example.net/kd", recent: [], bio: "Draws the sea.", region: "Somewhere", links: [{ label: "Site", url: "https://kaze.example.com/" }, { label: "Old", url: "https://www.old.example.org/kaze" }] });
    const a = useArtists.getState();
    const kaze = a.create("Kaze", { platform: "example", id: "7", account: "kaze", url: null })!;
    useArtists.setState({ doc: { ...doc(), artists: { ...doc().artists, [kaze]: { ...doc().artists[kaze], region: "Here", pages: [{ label: "Old", url: "https://old.example.org/kaze/" }] } } } });
    useStore.setState({ allLoaded: true, allItems: items("b/1.png"), library: { sources: { "b/1.png": { ...src("kd", "kaze_draws"), platform: "other" } }, albumRoots: [] } } as never);
    await a.linkTo(kaze, { platform: "other", id: "kd", account: "kaze_draws", url: null });
    expect(Object.keys(doc().artists)).toEqual([kaze]);
    expect(doc().items["b/1.png"]).toEqual([kaze]);
    expect(doc().artists[kaze]).toMatchObject({ name: "Kaze", bio: "Draws the sea.", region: "Here" });
    expect(doc().artists[kaze].links.map((l) => [l.platform, l.id, l.followed])).toEqual([["example", "7", undefined], ["other", "kd", true]]);
    // Their pages: theirs, and the other platform's they hadn't (the same address, written another way, once).
    expect(doc().artists[kaze].pages.map((p) => p.url)).toEqual(["https://old.example.org/kaze/", "https://kaze.example.com/"]);
    // An account another artist has already isn't theirs too.
    const other = a.create("Someone else")!;
    await expect(useArtists.getState().linkTo(other, { platform: "other", id: "kd", account: "kaze_draws", url: null })).rejects.toThrow(/Kaze's already/);
    prof.mockRestore();
    useFinders.setState({ finders: {} } as never);
  });

  it("has its new artists asked about once, stopping when the platform doesn't answer", async () => {
    const { useFinders, finder } = await import("../plugins/find");
    useFinders.setState({ finders: { f: { pluginId: "f", name: "Example", platform: "example", imageHeaders: {}, sections: [] } } } as never);
    const prof = vi.spyOn(finder, "artist").mockImplementation(async (_p, { id }) => {
      if (id !== "1") throw new Error("sign in first");
      return { id, name: "One", account: "one", avatar: null, followed: true, works: 3, url: null, recent: [], bio: "Hi", region: "", links: [] } as never;
    });
    comeIn(Object.fromEntries(["1", "2", "3", "4", "5"].map((n) => [`${n}.png`, src(n, `Artist ${n}`)])), items("1.png", "2.png", "3.png", "4.png", "5.png"));
    await vi.waitFor(() => expect(useArtists.getState().asking).toBe(false));
    expect(prof).toHaveBeenCalledTimes(4);
    const one = linkedArtist(doc(), "example", "1")!;
    expect([one.bio, listOf(one)]).toEqual(["Hi", "yours"]);
    prof.mockRestore();
    useFinders.setState({ finders: {} } as never);
  });
});

describe("an artist's pictures", () => {
  it("follow their files when they move, and go when the trash is emptied", () => {
    const a = useArtists.getState();
    const id = a.create("Kaze")!;
    a.assign(["Inbox/1.png", "Inbox/2.png", "_deleted/3.png"], id);
    a.follow((k) => (k.startsWith("Inbox/") ? "Private/2026/" + k.slice(6) : null));
    a.forget((k) => k.startsWith("_deleted/"));
    expect(Object.keys(useArtists.getState().doc!.items).sort()).toEqual(["Private/2026/1.png", "Private/2026/2.png"]);
  });

  it("merge into the artist they're the same as, links, icon and all", () => {
    const a = useArtists.getState();
    const one = a.create("Kaze", { platform: "example", id: "7", account: "kaze", url: null })!;
    const two = a.create("Kaze Studio")!;
    a.assign(["1.png"], one);
    a.assign(["1.png", "2.png"], two);
    useArtists.setState({ doc: { ...useArtists.getState().doc!, artists: { ...useArtists.getState().doc!.artists, [one]: { ...useArtists.getState().doc!.artists[one], avatar: `artist-${one}.jpg` } } } });
    a.merge(one, two);
    const doc = useArtists.getState().doc!;
    expect(Object.keys(doc.artists)).toEqual([two]);
    expect(doc.artists[two].links).toEqual([{ platform: "example", id: "7", account: "kaze", url: null }]);
    expect(doc.items).toEqual({ "1.png": [two], "2.png": [two] });
    // Their icon goes to the one kept, who had none; their account is not one removed.
    expect(doc.artists[two].avatar).toBe(`artist-${one}.jpg`);
    expect(saved.deleted).toEqual([]);
    expect(doc.dismissed).toEqual([]);
  });

  it("met on two platforms, are suggested as one by a page in common, joined with their pages, or said not to be", () => {
    const a = useArtists.getState();
    const here = a.create("Kaze", { platform: "example", id: "7", account: "kaze", url: "https://www.example.org/users/7" })!;
    const there = a.create("kaze_draws", { platform: "other", id: "kaze_draws", account: "kaze_draws", url: "https://other.example.net/artists/kaze_draws" })!;
    const stranger = a.create("Someone", { platform: "other", id: "someone", account: "someone", url: "https://other.example.net/artists/someone" })!;
    const withPages = (id: string, pages: { label: string; url: string }[]) =>
      useArtists.setState({ doc: { ...useArtists.getState().doc!, artists: { ...useArtists.getState().doc!.artists, [id]: { ...useArtists.getState().doc!.artists[id], pages } } } });
    // Their page on the second platform lists the first one's account (written another way); a front page proves nothing.
    withPages(there, [{ label: "Example", url: "http://example.org/Users/7/" }, { label: "Website", url: "https://kaze.example.com/" }]);
    withPages(stranger, [{ label: "Website", url: "https://www.example.org/" }]);
    expect(sameArtists(useArtists.getState().doc, there).map((x) => [x.artist.id, x.via])).toEqual([[here, "example.org/users/7"]]);
    expect(sameArtists(useArtists.getState().doc, here).map((x) => x.artist.id)).toEqual([there]);
    expect(sameArtists(useArtists.getState().doc, stranger)).toEqual([]);
    a.notSame(here, there);
    expect(sameArtists(useArtists.getState().doc, there)).toEqual([]);
    a.merge(there, here);
    const joined = useArtists.getState().doc!.artists[here];
    expect(joined.links.map((l) => l.platform)).toEqual(["example", "other"]);
    expect(joined.pages.map((p) => p.url)).toEqual(["http://example.org/Users/7/", "https://kaze.example.com/"]);
  });

  it("are given and taken back for a whole selection", () => {
    const a = useArtists.getState();
    const id = a.create("Mori")!;
    a.assign(["1.png", "2.png"], id);
    a.unassign(["1.png"], id);
    expect(useArtists.getState().doc!.items).toEqual({ "2.png": [id] });
    expect(a.create("   ")).toBeNull();
  });
});

describe("one artist a picture", () => {
  it("gives a picture to an artist in place of the one it had", () => {
    const a = useArtists.getState();
    const kaze = a.create("Kaze")!;
    const mori = useArtists.getState().create("Mori")!;
    useArtists.getState().assign(["a.png", "b.png"], kaze);
    useArtists.getState().assign(["a.png"], mori);
    expect(useArtists.getState().doc!.items).toEqual({ "a.png": [mori], "b.png": [kaze] });
  });
});

describe("an artist's works looked for in the library", () => {
  const off = (hex: string, n: number) => (BigInt("0x" + hex) ^ ((1n << BigInt(n)) - 1n)).toString(16).padStart(16, "0");
  const h = (phash: string, dhash = "0f0f0f0f0f0f0f0f") => ({ phash, quads: [phash, phash, phash, phash], dhash, width: 1200, height: 1700 });
  const [A, B, C] = ["9c3a5f0e71b2d846", "1e6b0c95f2a7d348", "c5d1e8f0a3b6297e"];
  const it_ = (key: string, albumKey?: string) => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], kind: "image", name: key, dir: "", size: 1, modified: 1, hasRaw: false, hasVideo: false, ...(albumKey ? { albumKey } : {}) });
  const work = (id: string) => ({ id, title: `Work ${id}`, author: { id: "7", name: "Kaze", account: "kaze" }, url: `https://example.org/works/${id}`, thumb: `t${id}`, width: 1200, height: 1700, pages: 1, kind: "image", tags: [], date: null, adult: false, ai: false, likes: 0, views: 0 });

  it("finds the ones in the library (an album's page: the album), remembers what it looked at, and yes or no", async () => {
    const { useFinders, finder } = await import("../plugins/find");
    const { useDupes } = await import("../dupesStore");
    useFinders.setState({ finders: { "example-find": { pluginId: "example-find", name: "Example", platform: "example", artistOptions: [{ value: "drawings", label: "Drawings" }, { value: "comics", label: "Comics" }], imageHeaders: {}, sections: [] } } } as never);
    const pages: Record<string, { items: unknown[]; next: string | null }> = { "drawings:": { items: [work("1"), work("2")], next: "p2" }, "drawings:p2": { items: [work("3")], next: null }, "comics:": { items: [], next: null } };
    const list = vi.spyOn(finder, "list").mockImplementation((async (_p: string, q: { option?: string; cursor?: string }) => pages[`${q.option}:${q.cursor ?? ""}`]) as never);
    useStore.setState({ allItems: [it_("a.png"), it_("Albums/x/1.png", "Albums/x"), it_("c.png")], loadAll: async () => {}, library: { version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, sources: {} } } as never);
    useDupes.setState({ cacheRoot: "/vol", cache: { "a.png": { size: 1, modified: 1, image: h(A) }, "Albums/x/1.png": { size: 1, modified: 1, image: h(B) }, "c.png": { size: 1, modified: 1, image: h(C) } } } as never);
    // Work 1 is a.png; work 2 the album's page with a part painted again; work 3 nothing here.
    saved.hashes = { t1: h(off(A, 1)), t2: h(off(B, 8), off("0f0f0f0f0f0f0f0f", 7)), t3: h(off(C, 30), "f0f0f0f0f0f0f0f0") };
    const a = useArtists.getState();
    const id = a.create("Kaze", { platform: "example", id: "7", account: "kaze", url: null })!;
    await useArtists.getState().lookForWorks([id]);
    const d = useArtists.getState().doc!;
    expect(d.found!.map((f) => [f.key, f.item, f.work, f.score >= 0.8])).toEqual([
      ["a.png", "a.png", "1", true],
      ["album:Albums/x", "Albums/x/1.png", "2", false],
    ]);
    expect(d.looked![id].works.sort()).toEqual(["1", "2", "3"]);
    // Looked again: no work fetched again (their fingerprints are kept).
    const { api } = await import("../lib/api");
    const fetched = vi.mocked(api.findImageHash).mock.calls.length;
    await useArtists.getState().lookForWorks([id]);
    expect(vi.mocked(api.findImageHash).mock.calls.length).toBe(fetched);
    // Yes to the sure one: theirs, and noted as from that work; no to the other: never again.
    useArtists.getState().acceptFound(d.found!.filter((f) => f.score >= 0.8));
    expect(useArtists.getState().doc!.items["a.png"]).toEqual([id]);
    expect(useStore.getState().library!.sources!["a.png"]).toMatchObject({ platform: "example", id: "1" });
    useArtists.getState().rejectFound(useArtists.getState().doc!.found!);
    await useArtists.getState().lookForWorks([id]);
    expect(useArtists.getState().doc!.found).toEqual([]);
    // A picture added since: found from the work's kept fingerprint, with nothing fetched.
    useStore.setState({ allItems: [...useStore.getState().allItems, it_("New/d.png")] } as never);
    useDupes.setState({ cache: { ...useDupes.getState().cache, "New/d.png": { size: 1, modified: 1, image: h(off(C, 29), "f0f0f0f0f0f0f0f0") } } } as never);
    await useArtists.getState().lookForWorks([id]);
    expect(useArtists.getState().doc!.found!.map((f) => [f.key, f.work])).toEqual([["New/d.png", "3"]]);
    expect(vi.mocked(api.findImageHash).mock.calls.length).toBe(fetched);
    list.mockRestore();
  });

  it("suggests an album several of their works look like (one work in three languages) once, the likeliest standing for them", async () => {
    const { useFinders, finder } = await import("../plugins/find");
    const { useDupes } = await import("../dupesStore");
    useFinders.setState({ finders: { "example-find": { pluginId: "example-find", name: "Example", platform: "example", artistOptions: [], imageHeaders: {}, sections: [] } } } as never);
    const list = vi.spyOn(finder, "list").mockResolvedValue({ items: [work("ja"), work("en"), work("zh")], next: null } as never);
    useStore.setState({ allItems: [it_("Albums/y/1.png", "Albums/y")], loadAll: async () => {}, library: { version: 1, targets: [], ratings: {}, trashDir: "_deleted", albumRoots: [], albumRatings: {}, sources: {} } } as never);
    useDupes.setState({ cacheRoot: "/vol", cache: { "Albums/y/1.png": { size: 1, modified: 1, image: h(A) } } } as never);
    // The original's cover exactly; the translations' with their titles lettered over (a little off).
    saved.hashes = { tja: h(A), ten: h(off(A, 3)), tzh: h(off(A, 4)) };
    const toast = vi.spyOn(useStore.getState(), "toast");
    const id = useArtists.getState().create("Tori", { platform: "example", id: "8", account: "tori", url: null })!;
    await useArtists.getState().lookForWorks([id]);
    const found = useArtists.getState().doc!.found!.filter((f) => f.artist === id);
    expect(found.map((f) => [f.key, f.work, f.matches])).toEqual([["album:Albums/y", "ja", 3]]);
    expect(toast.mock.calls[toast.mock.calls.length - 1]?.[0]).toMatch(/3 of their works looked for: 1 picture or album of yours to check/);
    // Yes to it: the album theirs, nothing left to say yes to.
    useArtists.getState().acceptFound(found);
    expect(useArtists.getState().doc!.items["album:Albums/y"]).toEqual([id]);
    expect(useArtists.getState().doc!.found!.filter((f) => f.artist === id)).toEqual([]);
    // Looked again, it says so rather than finding it again.
    await useArtists.getState().lookForWorks([id]);
    expect(toast.mock.calls[toast.mock.calls.length - 1]?.[0]).toMatch(/1 already theirs/);
    list.mockRestore();
  });
});


describe("what was said of an artist", () => {
  const link = (id: string) => ({ platform: "example", id, account: id, url: null });

  it("moves to the one they are joined into, each once, and goes with one removed", () => {
    const a = useArtists.getState();
    const one = a.create("One", link("1"))!;
    const two = a.create("Two", link("2"))!;
    const three = a.create("Three", link("3"))!;
    useArtists.setState({ doc: { ...useArtists.getState().doc!, notTheirs: [`${one}|a.png`, `${two}|a.png`, `${two}|b.png`, `${three}|c.png`], notSame: [pairKeyOf(one, three), pairKeyOf(one, two), pairKeyOf(two, three)] } });
    useArtists.getState().merge(one, two);
    const d = useArtists.getState().doc!;
    expect([...d.notTheirs!].sort()).toEqual([`${three}|c.png`, `${two}|a.png`, `${two}|b.png`].sort());
    // "one is not three" became "two is not three" (said already: once); "one is not two" is no pair now.
    expect(d.notSame).toEqual([pairKeyOf(two, three)]);
    useArtists.getState().remove(three);
    expect(useArtists.getState().doc!.notTheirs).toEqual([`${two}|a.png`, `${two}|b.png`]);
    expect(useArtists.getState().doc!.notSame).toEqual([]);
  });

  it("keeps the version a document was written as", async () => {
    const { api } = await import("../lib/api");
    vi.mocked(api.artistsLoad).mockResolvedValueOnce({ version: 7, artists: {}, items: {}, dismissed: [] });
    useArtists.setState({ doc: null, docRoot: null });
    expect((await useArtists.getState().load())?.version).toBe(7);
  });
});

const pairKeyOf = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

describe("a document that can't be read", () => {
  it("stays unread, is said once, and is never saved over (a newer Quire's, say)", async () => {
    const { api } = await import("../lib/api");
    vi.mocked(api.artistsLoad).mockRejectedValue(new Error("made by a newer Quire"));
    useArtists.setState({ doc: null, docRoot: null });
    useStore.setState({ root: "/newer", toasts: [] } as never);
    expect(await useArtists.getState().load()).toBeNull();
    expect(await useArtists.getState().load()).toBeNull();
    expect(useArtists.getState().doc).toBeNull();
    expect(useStore.getState().toasts.filter((t) => t.text.startsWith("Artists couldn't be read")).length).toBe(1);
    useArtists.getState().create("Kaze");
    await new Promise((r) => setTimeout(r, 400));
    expect(saved.docs).toEqual([]);
    vi.mocked(api.artistsLoad).mockResolvedValue(null);
  });
});

import { describe, expect, it } from "vitest";
import { pagesAlike, versionPairs, type PageLooks } from "../lib/versions";
import type { ItemSource } from "../lib/types";

// A page's looks from a number: different numbers give pictures far apart (about half their bits).
const hex = (n: number) => {
  let x = BigInt(n + 1) * 0x9e3779b97f4a7c15n;
  x ^= x >> 29n;
  x = (x * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
  x ^= x >> 32n;
  return x.toString(16).padStart(16, "0");
};
/** The same hash a few bits off: the picture with its lettering changed. */
const near = (h: string, bits = 3) => (BigInt(`0x${h}`) ^ ((1n << BigInt(bits)) - 1n)).toString(16).padStart(16, "0");
const page = (n: number): PageLooks => ({ phash: hex(n), quads: [hex(n + 1000), hex(n + 2000), hex(n + 3000), hex(n + 4000)], dhash: hex(n + 5000), width: 1000, height: 1400 });
const relettered = (n: number): PageLooks => {
  const p = page(n) as Exclude<PageLooks, false | null>;
  return { ...p, phash: near(p.phash), dhash: near(p.dhash, 2) };
};
const blank: PageLooks = { phash: "8000000000000000", quads: ["0", "0", "0", "0"].map((q) => q.padStart(16, "0")), dhash: "0000000000000000", width: 1000, height: 1400 };
const pages = (from: number, n: number, make = page) => Array.from({ length: n }, (_, i) => make(from + i));

const source = (lang: string, added: number, tags = ["sea", "night", "rain"]): ItemSource => ({ platform: "site", id: `${added}`, url: "", title: "", author: { id: "7", name: "A" }, tags: tags.map((name) => ({ name, translated: null })), date: null, adult: false, language: lang, added });

function pairs(albums: Record<string, { src: ItemSource; pages: PageLooks[] }>, linked: string[] = [], notSame: string[] = []) {
  return versionPairs(
    Object.keys(albums).map((key) => ({ key })),
    (k) => albums[k]?.src,
    () => undefined,
    new Set(linked),
    new Set(notSame),
    (k) => albums[k].pages,
  );
}

describe("one work in two languages, told by its pages", () => {
  it("offers a translation: most pages the same pictures with the lettering changed, the Japanese one the original", () => {
    const r = pairs({
      "Albums/A-en": { src: source("en", 1), pages: [...pages(0, 18, relettered), page(900), page(901)] },
      "Albums/A": { src: source("ja", 2), pages: [...pages(0, 18), page(800), page(801)] },
    });
    expect(r.pairs).toMatchObject([{ original: "Albums/A", translation: "Albums/A-en", alike: 18, of: 20 }]);
    expect(r.unseen).toEqual([]);
  });

  it("does not offer two different works of one artist, as long and tagged alike, that share a blank page and a credits page", () => {
    const credits = page(7000);
    const r = pairs({
      "Albums/A": { src: source("ja", 1), pages: [...pages(0, 18), blank, credits] },
      "Albums/B": { src: source("en", 2), pages: [...pages(100, 18), blank, credits] },
    });
    expect(r.pairs).toEqual([]);
    // A blank page is no page at all; one page shared is not more than one.
    expect(pagesAlike([...pages(0, 18), blank, credits], [...pages(100, 18), blank, credits], new Set())).toEqual({ alike: 1, of: 19 });
  });

  it("counts a page many albums carry for nothing, whoever's albums they are", () => {
    const [notice, credits] = [page(7000), page(7001)];
    const r = pairs({
      "Albums/A": { src: source("ja", 1), pages: [page(1), page(2), notice, credits] },
      "Albums/B": { src: source("en", 2), pages: [page(11), page(12), notice, credits] },
      // Another artist's, in no pair with them: it carries the same two pages all the same.
      "Albums/C": { src: { ...source("ja", 3, ["desert"]), author: { id: "9", name: "C" } }, pages: [page(21), page(22), notice, credits] },
    });
    expect(r.pairs).toEqual([]);
  });

  it("goes by pages alike, not by how many pages there are: a page taken out of one, or half of them, changes nothing", () => {
    const r = pairs({
      "Albums/A": { src: source("ja", 1), pages: pages(0, 30) },
      // Half as long, and only three of its pages are pages of the other.
      "Albums/A-en": { src: source("en", 2), pages: [...pages(0, 3, relettered), ...pages(400, 12)] },
    });
    expect(r.pairs).toMatchObject([{ original: "Albums/A", translation: "Albums/A-en", alike: 3, of: 15 }]);
  });

  it("waits for pages the duplicate check hasn't looked at, and says which albums they are", () => {
    const en = [...pages(0, 10, relettered)];
    const r = pairs({
      "Albums/A": { src: source("ja", 1), pages: [...pages(0, 9), null] },
      "Albums/A-en": { src: source("en", 2), pages: en },
      // Nothing like the others by its tags: never looked at for this.
      "Albums/Z": { src: source("en", 3, ["desert", "noon", "sun"]), pages: [null, null] },
    });
    expect(r.pairs).toEqual([]);
    expect(r.unseen).toEqual(["Albums/A"]);
    // A page that couldn't be read holds nothing up: the others decide.
    expect(pairs({ "Albums/A": { src: source("ja", 1), pages: [...pages(0, 9), false] }, "Albums/A-en": { src: source("en", 2), pages: en } }).pairs).toMatchObject([{ original: "Albums/A", alike: 9, of: 9 }]);
  });

  it("leaves out albums linked already or said not to be the same, and gives each album its likeliest pair", () => {
    const albums = {
      "Albums/A": { src: source("ja", 1), pages: pages(0, 10) },
      "Albums/A-en": { src: source("en", 2), pages: pages(0, 10, relettered) },
      "Albums/A-de": { src: source("de", 3), pages: [...pages(0, 6, relettered), ...pages(300, 4)] },
    };
    expect(pairs(albums).pairs.map((p) => [p.original, p.translation, p.alike])).toEqual([["Albums/A", "Albums/A-en", 10]]);
    expect(pairs(albums, [], ["Albums/A|Albums/A-en"]).pairs.map((p) => [p.original, p.translation, p.alike])).toEqual([["Albums/A", "Albums/A-de", 6]]);
    expect(pairs(albums, ["Albums/A"]).pairs.map((p) => [p.original, p.translation])).toEqual([["Albums/A-en", "Albums/A-de"]]);
  });

  it("needs the same artist, another language and most tags the same before it looks at pages at all", () => {
    const same = { src: source("ja", 1), pages: pages(0, 10) };
    expect(pairs({ "Albums/A": same, "Albums/B": { src: source("ja", 2), pages: pages(0, 10, relettered) } }).pairs).toEqual([]);
    expect(pairs({ "Albums/A": same, "Albums/B": { src: source("en", 2, ["desert", "noon", "rain"]), pages: pages(0, 10, relettered) } }).pairs).toEqual([]);
    expect(pairs({ "Albums/A": same, "Albums/B": { src: { ...source("en", 2), author: { id: "8", name: "B" } }, pages: pages(0, 10, relettered) } }).pairs).toEqual([]);
  });
});

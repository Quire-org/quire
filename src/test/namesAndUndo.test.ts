import { describe, expect, it } from "vitest";
import { fold, sameName } from "../lib/names";
import { nameMatches } from "../peopleStore";
import { artistNamed } from "../artistsStore";
import { exactTag } from "../lib/tagPick";
import { shownOnHome } from "../home/board";
import { restoreTags, sayYes, useTags } from "../tagsStore";
import type { TagData } from "../lib/types";

// "Café" as typed (one character) and as macOS writes a folder's name (e + a combining mark).
const composed = "Café";
const decomposed = "Café";

describe("names compare alike in either form", () => {
  it("folds case and accents to one", () => {
    expect(composed).not.toBe(decomposed);
    expect(fold(` ${decomposed} `)).toBe(fold(composed.toUpperCase()));
    expect(sameName(composed, decomposed)).toBe(true);
  });
  it("finds a person made from a decomposed name by the typed one", () => {
    const people = [{ id: "p", name: decomposed, kind: "person" }] as never;
    expect(nameMatches(people, composed, () => 0).map((p) => p.id)).toEqual(["p"]);
  });
  it("finds an artist by the other form", () => {
    expect(artistNamed([{ name: decomposed }], composed)).toEqual({ name: decomposed });
  });
  it("finds a tag by the other form", () => {
    expect(exactTag([`where/${decomposed}`], composed)).toBe(`where/${decomposed}`);
  });
  it("hides a Home folder named in the other form", () => {
    expect(shownOnHome(`${decomposed}/a.jpg`, { mode: "hide", list: [composed] })).toBe(false);
    expect(shownOnHome(`${composed}/a.jpg`, { mode: "only", list: [decomposed] })).toBe(true);
    expect(shownOnHome(`Other/a.jpg`, { mode: "hide", list: [decomposed] })).toBe(true);
  });
});

const data = (extra: Partial<TagData>): TagData => ({ version: 1, types: ["motives", "where"], tags: {}, auto: {}, indexed: {}, autoMap: {}, albums: {}, ...extra }) as unknown as TagData;
const state = () => useTags.getState().data!;

describe("taking back a yes restores the tags as they were", () => {
  it("brings back descendants, takes off added parents, and restores the turned-down entry", () => {
    useTags.setState({
      data: data({ parents: { "motives/kitten": "motives/cat", "motives/cat": "motives/animal" }, tags: { "a.jpg": ["motives/kitten", "motives/sea"] }, denied: { "motives/cat": ["a.jpg", "z.jpg"] } }),
      loaded: true,
    });
    const before = structuredClone(state());
    const snap = sayYes(["a.jpg"], "motives/cat");
    expect(state().tags["a.jpg"]).toContain("motives/animal");
    expect(state().denied!["motives/cat"]).toEqual(["z.jpg"]);
    restoreTags(snap);
    expect(state().tags["a.jpg"]).toEqual(before.tags["a.jpg"]);
    expect([...state().denied!["motives/cat"]].sort()).toEqual(["a.jpg", "z.jpg"]);
  });
  it("brings back a tag a one-of folder displaced, and a picture that had nothing", () => {
    useTags.setState({ data: data({ exclusive: ["where"], tags: { "a.jpg": ["where/home", "motives/sea"] } }), loaded: true });
    const snap = sayYes(["a.jpg", "b.jpg"], "where/work");
    expect(state().tags["a.jpg"]).toEqual(["motives/sea", "where/work"]);
    expect(state().tags["b.jpg"]).toEqual(["where/work"]);
    restoreTags(snap);
    expect(state().tags["a.jpg"]).toEqual(["where/home", "motives/sea"]);
    expect(state().tags["b.jpg"]).toBeUndefined();
  });
  it("leaves what was tagged since as it is", () => {
    useTags.setState({ data: data({ tags: { "a.jpg": ["motives/sea"] } }), loaded: true });
    const snap = sayYes(["a.jpg", "b.jpg"], "motives/cat");
    useTags.getState().setTag(["b.jpg"], "motives/sky", true);
    useTags.getState().setTag(["a.jpg"], "motives/sea", false);
    restoreTags(snap);
    expect(state().tags["a.jpg"]).toBeUndefined();
    expect(state().tags["b.jpg"]).toEqual(["motives/sky"]);
  });
  it("keeps a tag taken off the last thing as an empty tag, as before", () => {
    useTags.setState({ data: data({ tags: { "a.jpg": ["motives/sea"], "b.jpg": ["motives/sky"] } }), loaded: true });
    useTags.getState().setTag(["a.jpg", "b.jpg"], "motives/sea", false);
    expect(state().tags[""]).toEqual(["motives/sea"]);
    expect(state().tags["b.jpg"]).toEqual(["motives/sky"]);
  });
});

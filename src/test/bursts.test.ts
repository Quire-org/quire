import { describe, expect, it } from "vitest";
import { findBursts, sceneChanged, shotsOf, type Shot } from "../lib/bursts";
import type { CachedSig } from "../lib/dupes";

const sony = "SONY ILCE-7M3";
const t0 = Date.UTC(2026, 11, 12, 19, 53, 31);

/**
 * A real burst (four shots of a singer, exported from Lightroom: whole seconds only, each cropped its
 * own way) and a fifth shot of the same scene a minute later, someone else from behind: their times,
 * pHashes and colour signatures as the app makes them.
 */
const real: Shot[] = [
  { key: "a", capture: { at: t0, subsec: false, camera: sony }, phash: "3ae9e4693621e907", colour: "137223221001000000000000000001100000130220210311100000411110000212221247" },
  { key: "b", capture: { at: t0, subsec: false, camera: sony }, phash: "39e9626934a9d643", colour: "138223121001000000001000000011100000130330210311100000311100000212211246" },
  { key: "c", capture: { at: t0 + 1000, subsec: false, camera: sony }, phash: "78e84e78b903d1b1", colour: "158224121001000000001000000010000000440210000111000000210000000211111256" },
  { key: "d", capture: { at: t0 + 1000, subsec: false, camera: sony }, phash: "78fa665478e12c58", colour: "147224121001000000001000000011100000330100000300000000300000000211211247" },
  { key: "e", capture: { at: t0 + 57_000, subsec: false, camera: sony }, phash: "439fc03dc31785ac", colour: "292241231000000000000000000000000000011100100012100000111100000111111266" },
];

describe("bursts", () => {
  it("finds the four shots of a real burst and leaves out the shot a minute later", () => {
    expect(findBursts(real)).toEqual([["a", "b", "c", "d"]]);
  });

  it("keeps a burst whole though its frames were cropped their own ways", () => {
    // Cropped differently, their pHashes are far apart (more than a series would take): the colours hold them.
    for (let i = 0; i < 3; i++) expect(sceneChanged(real[i], real[i + 1])).toBe(false);
  });

  it("splits a burst where the camera swung to another scene within the second", () => {
    const swung = { ...real[4], capture: { ...real[4].capture, at: t0 + 1000 } };
    expect(sceneChanged(real[3], swung)).toBe(true);
    expect(findBursts([...real.slice(0, 4), swung])).toEqual([["a", "b", "c", "d"]]);
  });

  it("chains shots each within the gap, so a long burst stays one, and breaks at a longer pause", () => {
    const shot = (key: string, ms: number): Shot => ({ key, capture: { at: t0 + ms, subsec: true, camera: sony } });
    const shots = [shot("1", 0), shot("2", 1500), shot("3", 3000), shot("4", 4500), shot("5", 8000), shot("6", 9000)];
    expect(findBursts(shots)).toEqual([["1", "2", "3", "4"], ["5", "6"]]);
    expect(findBursts(shots, 1)).toEqual([["5", "6"]]);
  });

  it("never joins two cameras, and takes a lone shot for no burst", () => {
    const shots: Shot[] = [
      { key: "x", capture: { at: t0, subsec: true, camera: sony } },
      { key: "y", capture: { at: t0 + 100, subsec: true, camera: "Apple iPhone 15 Pro" } },
    ];
    expect(findBursts(shots)).toEqual([]);
  });

  it("takes what an iPhone marked as one burst, however far apart, apart from the time chain", () => {
    const phone = "Apple iPhone 15 Pro";
    const shots: Shot[] = [
      { key: "p1", capture: { at: t0, subsec: true, camera: phone, burst: "B1" } },
      { key: "p2", capture: { at: t0 + 5000, subsec: true, camera: phone, burst: "B1" } },
      { key: "p3", capture: { at: t0 + 5500, subsec: true, camera: phone } },
    ];
    expect(findBursts(shots)).toEqual([["p1", "p2"]]);
  });

  it("goes by whole seconds when a file has no fraction", () => {
    // 19:53:31 and 19:53:33 are at most 2.99 s apart: within a 2 s gap read in whole seconds.
    const shots: Shot[] = [
      { key: "a", capture: { at: t0, subsec: false } },
      { key: "b", capture: { at: t0 + 2000, subsec: false } },
      { key: "c", capture: { at: t0 + 6000, subsec: false } },
    ];
    expect(findBursts(shots)).toEqual([["a", "b"]]);
  });

  it("knows only pictures whose file says when they were taken", () => {
    const cache: Record<string, CachedSig> = {
      a: { size: 1, modified: 1, capture: real[0].capture, image: { phash: real[0].phash!, dhash: "0", colour: real[0].colour, width: 1, height: 1 } },
      b: { size: 1, modified: 1, capture: null },
      c: { size: 1, modified: 1 },
    };
    expect(shotsOf(["a", "b", "c", "d"], cache).map((s) => s.key)).toEqual(["a"]);
  });
});

describe("a large library", () => {
  it("is gone through at once: 100,000 shots from one camera in well under a second", () => {
    const shots: Shot[] = [];
    let at = t0;
    for (let i = 0; i < 100_000; i++) {
      // A shot every 40 seconds to 10 minutes, and every 500th a moment after the one before.
      at += i % 500 === 1 ? 300 : 40_000 + ((i * 7919) % 600_000);
      shots.push({ key: `k/${i}.jpg`, capture: { at, subsec: true, camera: sony } });
    }
    const started = performance.now();
    const bursts = findBursts(shots);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(bursts).toHaveLength(200);
  });
});

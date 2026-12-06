import { describe, expect, it } from "vitest";
import { moonLit, moonPhase, moonSvg } from "../themes/moon";

/** How far a phase is from another, round the month (0.99 is next to 0). */
const off = (a: number, b: number) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));

describe("Midnight's moon", () => {
  it("is where the real one is: new and full on the nights it was, to within a few hours", () => {
    // New moons and full moons as the almanacs have them (UTC).
    expect(off(moonPhase(Date.UTC(2000, 0, 6, 18, 14)), 0)).toBeLessThan(0.001);
    expect(off(moonPhase(Date.UTC(2000, 0, 21, 4, 40)), 0.5)).toBeLessThan(0.03);
    expect(off(moonPhase(Date.UTC(2024, 9, 2, 18, 49)), 0)).toBeLessThan(0.03);
    expect(off(moonPhase(Date.UTC(2024, 9, 17, 11, 26)), 0.5)).toBeLessThan(0.03);
    expect(off(moonPhase(Date.UTC(2017, 7, 21, 18, 30)), 0)).toBeLessThan(0.03);
    // A week after new it is a half moon, growing.
    expect(off(moonPhase(Date.UTC(2024, 9, 10, 18, 55)), 0.25)).toBeLessThan(0.03);
  });

  it("is lit as its phase has it: nothing when new, all when full, a crescent's line bowed toward its edge", () => {
    // New: the edge and the line between light and dark are the same curve, nothing between them.
    expect(moonLit(0).path).toBe("M50 10A40 40 0 0 1 50 90A40.00 40 0 0 0 50 10Z");
    // Full: the line is the far edge.
    expect(moonLit(0.5).path).toBe("M50 10A40 40 0 0 1 50 90A40.00 40 0 0 1 50 10Z");
    // A quarter: the line is straight down the middle.
    expect(moonLit(0.25).path).toContain("A0.00 40");
    expect([moonLit(0.1).path.endsWith("0 0 0 50 10Z"), moonLit(0.4).path.endsWith("0 0 1 50 10Z")]).toEqual([true, true]);
    // Growing, lit from the right; waning, the same shape turned to the left.
    expect([moonLit(0.2).waning, moonLit(0.8).waning]).toEqual([false, true]);
    expect(moonLit(0.2).path).toBe(moonLit(0.8).path);
    expect(moonSvg(0.8)).toContain("scale(-1 1)");
    expect(moonSvg(0.2)).not.toContain("scale(-1 1)");
    // By day it has no glow.
    expect([moonSvg(0.5).includes("url(#g)"), moonSvg(0.5, true).includes("url(#g)")]).toEqual([true, false]);
  });
});

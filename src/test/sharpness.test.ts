import { describe, expect, it } from "vitest";
import { sharpest, sharpnessOf } from "../lib/sharpness";

/** A w×h picture as RGBA pixels, each grey level from `at(x, y)`. */
function picture(w: number, h: number, at: (x: number, y: number) => number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = at(x, y);
      px[i + 3] = 255;
    }
  return px;
}

describe("sharpness", () => {
  it("scores crisp edges above the same edges blurred, and an even picture nothing", () => {
    const crisp = picture(32, 32, (x) => (x % 8 < 4 ? 0 : 255));
    const soft = picture(32, 32, (x) => 128 + 127 * Math.sin((x / 8) * 2 * Math.PI));
    expect(sharpnessOf(crisp, 32, 32)).toBeGreaterThan(sharpnessOf(soft, 32, 32) * 5);
    expect(sharpnessOf(picture(32, 32, () => 90), 32, 32)).toBe(0);
  });

  it("points at a frame only when it is clearly the sharpest", () => {
    expect(sharpest([10, 30, 12])).toBe(1);
    expect(sharpest([10, 10.5, 10.2])).toBeNull();
    expect(sharpest([null, 20])).toBeNull();
    expect(sharpest([null, 20, 5])).toBe(1);
  });
});

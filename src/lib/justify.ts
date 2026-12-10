/**
 * Pictures in rows that fill the width, each at its own shape: a row takes pictures until, at the
 * target height, they would overflow, then is scaled to fit exactly. The last row stays at the
 * target height (it isn't stretched to fill).
 */
export interface JustifiedRow {
  start: number;
  end: number;
  height: number;
}

export function justify(ratios: number[], width: number, target: number, gap: number): JustifiedRow[] {
  const rows: JustifiedRow[] = [];
  if (width <= 0) return rows;
  let start = 0;
  let sum = 0;
  for (let i = 0; i < ratios.length; i++) {
    sum += ratios[i];
    const n = i - start + 1;
    if (sum * target + gap * (n - 1) >= width) {
      rows.push({ start, end: i + 1, height: Math.max(40, (width - gap * (n - 1)) / sum) });
      start = i + 1;
      sum = 0;
    }
  }
  if (start < ratios.length) rows.push({ start, end: ratios.length, height: target });
  return rows;
}

/** A picture's width to its height, kept within what a row can hold (very tall or wide ones). */
export function ratioOf(width: number, height: number): number {
  return width > 0 && height > 0 ? Math.min(3, Math.max(0.33, width / height)) : 0.75;
}

/**
 * The rows of equal height in view (and `overscan` rows past it each way), so a long list makes only
 * those. `top` is how far the list has scrolled, measured from where the rows begin.
 */
export function visibleRows(top: number, height: number, stride: number, rows: number, overscan: number): { first: number; last: number } {
  const s = Math.max(1, stride);
  const first = Math.max(0, Math.floor(top / s) - overscan);
  const last = Math.min(rows, Math.ceil((top + height) / s) + overscan);
  const from = Math.min(first, rows);
  return { first: from, last: Math.max(from, last) };
}

/**
 * The tiles of a masonry in view, found by bisection instead of looking at every one. Tiles are in the
 * order they were placed, each in the shortest column, so their tops only ever go down (give or take the
 * half pixel the placing forgives); `tallest` bounds how far above `from` a tile can start and still reach it.
 * Returns the range `[start, end)`; a few at its edges may be just outside, which costs nothing.
 */
export function visibleSpan(tops: ArrayLike<number>, tallest: number, from: number, to: number): { start: number; end: number } {
  const firstAtLeast = (y: number) => {
    let lo = 0;
    let hi = tops.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return { start: firstAtLeast(from - tallest - 1), end: firstAtLeast(to + 1) };
}

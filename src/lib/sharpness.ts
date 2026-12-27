/**
 * How sharp a picture is, to point at the sharpest frame of a burst: the variance of its edges (a
 * Laplacian over its brightness) in a copy about 1024 pixels across. Only comparable between frames
 * of one burst (the same scene); a hint, never a choice made.
 */
export function sharpnessOf(pixels: Uint8ClampedArray, w: number, h: number): number {
  const luma = new Float32Array(w * h);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) luma[i] = 0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2];
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = luma[i - w] + luma[i + w] + luma[i - 1] + luma[i + 1] - 4 * luma[i];
      sum += lap;
      sq += lap * lap;
      n++;
    }
  if (!n) return 0;
  const mean = sum / n;
  return sq / n - mean * mean;
}

/** The sharpness of the picture at `url` (see `sharpnessOf`); null when it can't be read. */
export function sharpnessAt(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const scale = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(3, Math.round(img.naturalWidth * scale));
        const h = Math.max(3, Math.round(img.naturalHeight * scale));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(sharpnessOf(ctx.getImageData(0, 0, w, h).data, w, h));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** Which of these is clearly the sharpest (a tenth sharper than the next at least), or null. */
export function sharpest(scores: readonly (number | null)[]): number | null {
  const known = scores.map((s, i) => ({ s, i })).filter((x): x is { s: number; i: number } => x.s != null && x.s > 0);
  if (known.length < 2) return null;
  known.sort((a, b) => b.s - a.s);
  return known[0].s >= known[1].s * 1.1 ? known[0].i : null;
}

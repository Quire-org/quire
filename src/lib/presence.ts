/** What says someone is at the app. */
const SIGNS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * `seen` each time someone does something in this window. The browser also says the pointer moved
 * when only the page under it did (a slideshow's next picture): that is nobody.
 */
export function onPresence(seen: () => void): () => void {
  let x = NaN;
  let y = NaN;
  const sign = (e: Event) => {
    if (e.type === "pointermove") {
      const { screenX, screenY } = e as PointerEvent;
      const still = (screenX === x && screenY === y) || Number.isNaN(x);
      x = screenX;
      y = screenY;
      if (still) return;
    }
    seen();
  };
  for (const s of SIGNS) window.addEventListener(s, sign, { capture: true, passive: true });
  return () => {
    for (const s of SIGNS) window.removeEventListener(s, sign, { capture: true });
  };
}

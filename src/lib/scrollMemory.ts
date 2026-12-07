import { useEffect, useLayoutEffect, type RefObject } from "react";

/**
 * A list screen comes back as it was left: each scroller's position is kept
 * under a key (the screen, plus what it was showing) and put back when the
 * element mounts again. The element given scrolls itself, or the first
 * scrolling descendant does.
 */
const positions = new Map<string, number>();

function scroller(el: HTMLElement): HTMLElement {
  const own = getComputedStyle(el).overflowY;
  if (own === "auto" || own === "scroll") return el;
  for (const child of Array.from(el.querySelectorAll<HTMLElement>("*"))) {
    const o = getComputedStyle(child).overflowY;
    if ((o === "auto" || o === "scroll") && child.scrollHeight > child.clientHeight) return child;
  }
  return el;
}

/** How long a list is given to grow back to where it was scrolled (its pictures and rows can come a moment after it), asked this often. */
const SETTLE_MS = 1200;
const EVERY_MS = 50;
/** The lists being put back where they were: what they scroll to meanwhile isn't where the reader left them. */
const settling = new Set<string>();

export function useScrollMemory(key: string, ref: RefObject<HTMLElement | null>, ready = true) {
  // Put back as soon as the content is there (layout effect: before the frame paints), and again
  // until it holds: a list still filling in is shorter than where it was scrolled to, and would
  // otherwise stay at its foot, with that kept as the place it was left at.
  useLayoutEffect(() => {
    if (!ready) return;
    const el = ref.current;
    if (!el) return;
    const saved = positions.get(key);
    if (!saved) return;
    const target = scroller(el);
    const until = performance.now() + SETTLE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    settling.add(key);
    const done = () => {
      clearTimeout(timer);
      settling.delete(key);
      for (const e of HANDS) target.removeEventListener(e, done);
    };
    const put = () => {
      target.scrollTop = saved;
      if (Math.abs(target.scrollTop - saved) > 2 && performance.now() < until) timer = setTimeout(put, EVERY_MS);
      else done();
    };
    // A hand on it meanwhile: the reader's own scrolling wins.
    for (const e of HANDS) target.addEventListener(e, done, { passive: true });
    put();
    return done;
  }, [key, ref, ready]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !ready) return;
    const target = scroller(el);
    const onScroll = () => !settling.has(key) && positions.set(key, target.scrollTop);
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => target.removeEventListener("scroll", onScroll);
  }, [key, ref, ready]);
}

const HANDS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

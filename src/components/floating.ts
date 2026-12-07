import { useLayoutEffect, useState, type RefObject } from "react";

/** How close a floating layer comes to the window's edges. */
const EDGE = 8;

/**
 * A menu or panel opened from a button (`anchor`), drawn over everything (in a portal, so the panel
 * it was opened in can't clip it): below the button when it fits there or there is more room below
 * than above, else above it; its left edge at the button's, moved in to stay inside the window; no
 * taller than the room it has (it scrolls), no wider than the window. `matchWidth`: at least as wide
 * as the button. Placed again as the window resizes, anything scrolls, or what is in it changes its
 * size: a list that fills in after it opened, or grows as something is typed, is given the side with
 * room for it.
 */
export function useFloating(anchor: RefObject<HTMLElement | null>, pop: RefObject<HTMLElement | null>, open: boolean, { gap = 4, matchWidth = false } = {}) {
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const a = anchor.current;
      const p = pop.current;
      if (!a || !p) return;
      const r = a.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (matchWidth) p.style.minWidth = `${r.width}px`;
      const below = vh - r.bottom - gap - EDGE;
      const above = r.top - gap - EDGE;
      const down = p.scrollHeight <= below || below >= above;
      const w = p.offsetWidth;
      Object.assign(p.style, {
        position: "fixed",
        top: down ? `${r.bottom + gap}px` : "auto",
        bottom: down ? "auto" : `${vh - r.top + gap}px`,
        left: `${Math.max(EDGE, Math.min(r.left, vw - w - EDGE))}px`,
        right: "auto",
        maxWidth: `${vw - EDGE * 2}px`,
        maxHeight: `${Math.max(Math.min(120, vh - EDGE * 2), down ? below : above)}px`,
        overflowY: "auto",
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    for (const el of [anchor.current, pop.current, pop.current?.firstElementChild]) if (el) sizes?.observe(el);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      sizes?.disconnect();
    };
  }, [open, anchor, pop, gap, matchWidth]);
}

/**
 * Where a menu or panel opened at a point (the pointer) sits: opening right and down from it; else
 * left of it or upwards; with room for neither, moved in just far enough; taller than the window,
 * from its top (give it a max-height and it scrolls). From its own size once it is there, and
 * again whenever that changes. Null until it has been measured.
 */
export function usePlaceAt(el: RefObject<HTMLElement | null>, at: { x: number; y: number } | null): { left: number; top: number } | null {
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const node = el.current;
    if (!at || !node) return setPlace(null);
    const fit = () => {
      const { width, height } = node.getBoundingClientRect();
      const along = (p: number, size: number, room: number) => (p + size + EDGE <= room ? p : p - size >= EDGE ? p - size : Math.max(EDGE, room - size - EDGE));
      setPlace({ left: along(at.x, width, window.innerWidth), top: along(at.y, height, window.innerHeight) });
    };
    fit();
    window.addEventListener("resize", fit);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    sizes?.observe(node);
    return () => {
      window.removeEventListener("resize", fit);
      sizes?.disconnect();
    };
  }, [el, at]);
  return place;
}

/** The least room kept between what floats and the window's edge, for a max-height. */
export const FLOAT_EDGE = EDGE;

/** A press inside a floating menu or panel: not outside whatever opened it (a list opened from a popover, say). */
export const inFloating = (t: EventTarget | null) => t instanceof Element && !!t.closest(".sel-pop, .pop");

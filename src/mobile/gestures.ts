import { haptic } from "../lib/haptics";

/** How long a finger stays down before it counts as a long press, and how far it may wander. */
const HOLD_MS = 450;
const WANDER = 10;
/** The share of an album's page at either side that turns it when tapped. */
export const TURN_ZONE = 1 / 3;
/** How far a finger goes across, at the least, for a swipe; or, flicked (this fast, in px a ms), this far. */
const SWIPE = 40;
const FLICK_SWIPE = 18;
const FLICK = 0.45;

/**
 * Whether a finger that went (dx, dy) in ms swiped across, and which way (-1 to the left, 1 to the
 * right, 0 not a swipe). More across than up or down is enough: a thumb's swipe is an arc.
 */
export function swipeOf(dx: number, dy: number, ms: number): -1 | 0 | 1 {
  const far = Math.abs(dx);
  if (far <= Math.abs(dy) * 1.2) return 0;
  if (far < SWIPE && !(far >= FLICK_SWIPE && far / Math.max(1, ms) >= FLICK)) return 0;
  return dx < 0 ? -1 : 1;
}

/** What floats over the app: a long press that opened one of these is felt. */
const OPENED = ".context-menu, .pop, .sel-pop, .modal-backdrop";

/**
 * A long press is a right-click: whatever the app offers on a right-click (a tile's menu, a work's,
 * an album's) is a long press away, with nothing written twice. The finger's lifting isn't a tap then.
 */
export function longPressIsRightClick() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let start: { x: number; y: number } | null = null;
  let held = false;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    start = null;
  };
  window.addEventListener(
    "touchstart",
    (e) => {
      clear();
      held = false;
      if (e.touches.length !== 1) return;
      const { clientX: x, clientY: y, target } = e.touches[0];
      start = { x, y };
      timer = setTimeout(() => {
        held = true;
        clear();
        const before = document.querySelectorAll(OPENED).length;
        target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
        // Felt once what it opened is there; a long press on nothing is nothing.
        requestAnimationFrame(() => requestAnimationFrame(() => document.querySelectorAll(OPENED).length > before && haptic("medium")));
      }, HOLD_MS);
    },
    { capture: true, passive: true },
  );
  window.addEventListener(
    "touchmove",
    (e) => {
      const t = e.touches[0];
      if (start && t && Math.hypot(t.clientX - start.x, t.clientY - start.y) > WANDER) clear();
    },
    { capture: true, passive: true },
  );
  window.addEventListener("touchend", clear, { capture: true, passive: true });
  window.addEventListener("touchcancel", clear, { capture: true, passive: true });
  window.addEventListener(
    "click",
    (e) => {
      if (!held) return;
      held = false;
      e.stopPropagation();
      e.preventDefault();
    },
    true,
  );
}

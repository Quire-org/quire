import { useCallback, useEffect, useRef } from "react";

/**
 * The layers open over the screen (a dialog, a menu, a popover), oldest first. Each listens for Esc
 * on the window, and which listener runs first depends on when it was added, not on what is on
 * top; so each asks here whether it is the topmost one and leaves Esc to that one otherwise.
 */
const stack: object[] = [];

export function pushLayer(): { isTop: () => boolean; remove: () => void } {
  const token = {};
  stack.push(token);
  return {
    isTop: () => stack[stack.length - 1] === token,
    remove: () => {
      const at = stack.indexOf(token);
      if (at >= 0) stack.splice(at, 1);
    },
  };
}

/** Holds a place in the stack while `active`; returns whether this layer is the topmost now. */
export function useLayer(active: boolean): () => boolean {
  const layer = useRef<ReturnType<typeof pushLayer> | null>(null);
  useEffect(() => {
    if (!active) return;
    layer.current = pushLayer();
    return () => {
      layer.current?.remove();
      layer.current = null;
    };
  }, [active]);
  return useCallback(() => !!layer.current?.isTop(), []);
}

/** Where focus was when something opened, to give it back when that closes. */
export function giveFocusBack(el: Element | null) {
  if (el instanceof HTMLElement && el.isConnected && el !== document.body) el.focus();
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab from the last control goes to the first, and Shift+Tab the other way, so focus stays in `box`. */
export function trapTab(e: KeyboardEvent, box: HTMLElement | null) {
  if (e.key !== "Tab" || !box) return;
  const all = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (!all.length) return e.preventDefault();
  const first = all[0];
  const last = all[all.length - 1];
  const at = document.activeElement;
  if (!box.contains(at)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && at === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && at === last) {
    e.preventDefault();
    first.focus();
  }
}

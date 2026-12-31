/**
 * The app covered while its vault is idle (see idle.ts): the page stays as it is, since its jobs run
 * in it, and nothing of it is seen, clicked, typed at or tabbed to. Only the lock over it is.
 *
 * Imports nothing, and is loaded before the rest of the app (main.tsx): its listeners are the first
 * on the window, so no screen's keys, wherever they listen, are heard before these stop them.
 */

let on = false;
/** The lock's place, straight under the body, where nothing of the app is. */
let place: HTMLElement | null = null;
let before: Element | null = null;
let watcher: MutationObserver | null = null;
const waiting: (() => void)[] = [];

export const isCovered = () => on;

/** Run once the app shows: now, unless it is covered. */
export function whenShown(fn: () => void) {
  if (on) waiting.push(fn);
  else fn();
}

export function lockPlace(): HTMLElement {
  if (!place) {
    place = document.createElement("div");
    place.className = "lock-place";
  }
  if (!place.isConnected) document.body.append(place);
  return place;
}

/** What is under the body now, or comes there meanwhile (a dialog a job opens), out of reach; what already was stays so after. */
function hide() {
  for (const el of Array.from(document.body.children)) {
    if (el === place || !(el instanceof HTMLElement) || el.hasAttribute("inert")) continue;
    el.setAttribute("inert", "");
    el.dataset.covered = "";
  }
}

export function cover() {
  if (on) return;
  on = true;
  before = document.activeElement;
  lockPlace();
  document.documentElement.classList.add("covered");
  hide();
  watcher = new MutationObserver(hide);
  watcher.observe(document.body, { childList: true });
}

export function uncover() {
  if (!on) return;
  on = false;
  watcher?.disconnect();
  document.documentElement.classList.remove("covered");
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-covered]"))) {
    el.removeAttribute("inert");
    delete el.dataset.covered;
  }
  if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
  before = null;
  for (const fn of waiting.splice(0)) fn();
}

const inLock = (e: Event) => e.target instanceof Node && !!place?.contains(e.target);

/** Heard by nobody while covered. In the lock's field they still do what they do by themselves: type, paste, move on, submit. */
for (const type of ["keydown", "keyup", "keypress", "paste", "copy", "cut"]) {
  window.addEventListener(
    type,
    (e) => {
      if (!on) return;
      e.stopImmediatePropagation();
      if (inLock(e)) {
        // The page loaded again (F5, Ctrl+R on Windows) would end what runs in it.
        const { key, ctrlKey, metaKey } = e as KeyboardEvent;
        if (key === "F5" || ((ctrlKey || metaKey) && key?.toLowerCase() === "r")) e.preventDefault();
        return;
      }
      // Pressed with the focus nowhere (the ground clicked, tabbed out of the lock): it goes to the lock's field.
      const field = type === "keydown" ? place?.querySelector("input") : null;
      field?.focus();
      if (!field || (e as KeyboardEvent).key === "Tab") e.preventDefault();
    },
    true,
  );
}
/** Nothing is dropped anywhere, the lock's field included. */
for (const type of ["dragenter", "dragover", "drop"]) {
  window.addEventListener(
    type,
    (e) => {
      if (!on) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
}
/** Nothing begins to play behind it. */
window.addEventListener("play", (e) => on && e.target instanceof HTMLMediaElement && e.target.pause(), true);

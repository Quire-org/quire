/** Keys the viewer uses itself; target folders cannot claim them. */
export const RESERVED_KEYS = new Set([
  "1", "2", "3", "4", "5", "6", "7", "8", "9", "0",
  " ", "arrowleft", "arrowright", "arrowup", "arrowdown",
  "backspace", "delete", "escape", "enter", "tab",
  "z", "s", "f", "b", "u", "g", "h", "i", "?", "m", ",", ".", "d", "a", "x", "c", "r", "e", "t", "o", "[", "]", "\\",
  "p", "w", "l", "k",
]);

export const VIEWER_KEYS: { keys: string[]; label: string }[] = [
  { keys: ["1-9", "0"], label: "Rate 1-10" },
  { keys: ["U"], label: "Clear rating" },
  { keys: ["←", "→"], label: "Previous / next (an album stops at its last page: → again goes on to the next album)" },
  { keys: ["Home", "End"], label: "An album's first / last page" },
  { keys: ["⌫"], label: "Delete (to trash)" },
  { keys: ["⇧ + key"], label: "⇧ and a bucket's key (or ⇧-click its button): into a folder of yours in it, or a new one, filed by the day there" },
  { keys: ["⌘Z"], label: "Undo" },
  { keys: ["Space"], label: "Play / pause video" },
  { keys: ["M"], label: "Mute video" },
  { keys: [",", "."], label: "Scrub 5s, or step frames when paused" },
  { keys: ["[", "]", "\\"], label: "Playback speed down / up / reset" },
  { keys: ["C"], label: "Immersive: hide the HUD, black background, hidden cursor (no button, key only)" },
  { keys: ["H"], label: "Hide or show the HUD (viewer), or both the top bar and sidebar (list screens); each also has its own button" },
  { keys: ["R"], label: "Surprise me: a random item you haven't seen lately" },
  { keys: ["⏎"], label: "Slideshow: auto-advance on a timer (videos play to the end)" },
  { keys: ["S"], label: "Shuffle queue" },
  { keys: ["L"], label: "Tags: the tag folders and what carries them" },
  { keys: ["K"], label: "Scrapbook: album covers, boards and stickers" },
  { keys: ["?"], label: "Show this help" },
  { keys: ["⇧H"], label: "Home: the library's board (or click QUIRE in the top bar)" },
  { keys: ["B"], label: "Browse everything" },
  { keys: ["D"], label: "Find duplicates" },
  { keys: ["A"], label: "Albums" },
  { keys: ["P"], label: "People" },
  { keys: ["⇧P"], label: "Faces in this picture: say who each is, mark one it missed, or add someone whose face doesn't show" },
  { keys: ["W"], label: "Artists: who made the pictures" },
  { keys: ["⇧W"], label: "Who made this one (an album page: the album)" },
  { keys: ["⇧B"], label: "Choose from the burst this shot is in (Sort)" },
  { keys: ["E"], label: "Files: every file and folder, drag and drop, encrypt on the way in" },
  { keys: ["O"], label: "Show / hide plugin overlays; on an edited picture, show what it was made from" },
  { keys: ["T"], label: "Edit mode: rotate, flip, crop, resize, trim, speed, convert, and the plugins' tools; Esc cancels" },
  { keys: ["X"], label: "Fit / fill the screen" },
  { keys: ["Z", "click"], label: "Loupe: click zooms to 200% at the cursor, click again to fit; Z cycles fit / 100% / 200%; drag to pan" },
  { keys: ["G"], label: "Open settings" },
  { keys: ["I"], label: "Show file info" },
  { keys: ["F"], label: "Toggle fullscreen (key only)" },
  { keys: ["⌘L"], label: "Vault idle: everything hidden until you unlock it, while what runs goes on (with an open vault)" },
  { keys: ["Esc"], label: "Back / leave fullscreen" },
];

/** Pick a free single-letter hotkey for a new target, preferring letters from its name. */
export function suggestHotkey(name: string, taken: string[]): string {
  const used = new Set(taken.map((k) => k.toLowerCase()));
  const candidates = [
    ...name.toLowerCase().replace(/[^a-z]/g, ""),
    ..."abcdefghijklmnopqrstuvwxyz",
  ];
  for (const c of candidates) {
    if (!RESERVED_KEYS.has(c) && !used.has(c)) return c;
  }
  return "";
}

/**
 * What counts as open over the screen. A panel of its own (Activity's list, the tag filter) marks
 * itself `data-layer`; the check panel in Find has its class here because Find draws it.
 */
const LAYERS = ".modal-backdrop, .context-menu, .pop, .sel-pop, .find-check-pop, [data-layer]";

/**
 * Something is open over the screen that the keys belong to: a dialog, a menu, a popover, a list.
 * Each screen's keys stay out of the way then (⌫ over an Import dialog must not trash a picture).
 * A layer asking about what is open over it leaves itself out (`own`).
 */
export const dialogOpen = (own?: Element | null) => Array.from(document.querySelectorAll(LAYERS)).some((el) => el !== own);

/** Enter that submits or picks: not the Enter that ends an IME conversion (Japanese and other composed input). */
export function isEnter(e: { key: string; keyCode?: number; isComposing?: boolean; nativeEvent?: { isComposing?: boolean } }): boolean {
  return e.key === "Enter" && !e.nativeEvent?.isComposing && !e.isComposing && e.keyCode !== 229;
}

const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"]);

/** True when key presses should go to the focused element instead of the app's hotkeys. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT") return !NON_TEXT_INPUTS.has((el as HTMLInputElement).type);
  return tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

/** Enter on a focused button or link presses that, not the screen's own Enter as well. */
export function isControlTarget(el: EventTarget | null): boolean {
  return el instanceof Element && !!el.closest("button, a[href], summary, [role='button']");
}

import { useSyncExternalStore } from "react";

/** Whether the app runs on a Mac (for what is named or keyed differently there). */
export const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent);

/** Whether the app runs on Windows (where a child process can't be suspended). */
export const IS_WINDOWS = typeof navigator !== "undefined" && /Win/.test(navigator.userAgent);

/** The phone and tablet app: a page of its own (mobile.html). */
export const IS_MOBILE = typeof location !== "undefined" && /\/mobile(\.html)?$/.test(location.pathname);
/** Which Home this device has: a computer's (none named), a phone's or a tablet's. */
export const HOME_DEVICE: "phone" | "tablet" | undefined = !IS_MOBILE ? undefined : Math.min(window.screen.width, window.screen.height) < 600 ? "phone" : "tablet";

/** Narrower than this, a tablet's window (Split View, Slide Over) gets the phone's layout. */
const PHONE_BELOW = 520;
/** Narrower than this, the tablet's sidebar folds to its icons by itself. */
export const FOLD_BELOW = 700;

/**
 * Which layout a window of this width gets: a phone's stays a phone's (turned sideways it is still
 * one hand's reach), a tablet's follows its window, which iPad Split View and Slide Over make narrow.
 * `HOME_DEVICE` stays the device's: it names whose Home and columns are kept.
 */
const shellFor = (device: "phone" | "tablet" | undefined, width: number): "phone" | "tablet" | undefined => (device === "tablet" && width < PHONE_BELOW ? "phone" : device);

const windowWidth = () => window.innerWidth;
const onResize = (f: () => void) => (window.addEventListener("resize", f), () => window.removeEventListener("resize", f));

/** The layout this window has now (see `shellFor`), following it as it is resized. Desktop has none. */
export function useShell(): "phone" | "tablet" | undefined {
  const width = useSyncExternalStore(onResize, windowWidth);
  return shellFor(HOME_DEVICE, width);
}

/** The window's width, following it as it is resized. */
export function useWindowWidth(): number {
  return useSyncExternalStore(onResize, windowWidth);
}

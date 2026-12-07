/** Whether the app runs on a Mac (for what is named or keyed differently there). */
export const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent);

/** The phone and tablet app: a page of its own (mobile.html). */
export const IS_MOBILE = typeof location !== "undefined" && /\/mobile(\.html)?$/.test(location.pathname);
/** Which Home this device has: a computer's (none named), a phone's or a tablet's. */
export const HOME_DEVICE: "phone" | "tablet" | undefined = !IS_MOBILE ? undefined : Math.min(window.screen.width, window.screen.height) < 600 ? "phone" : "tablet";

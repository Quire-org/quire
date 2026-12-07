import { create } from "zustand";
import { api } from "./api";
import { HOME_DEVICE } from "./platform";
import { onCue, pressCue, type Cue } from "./sounds";

/**
 * A phone's touches felt: a tick for a choice made or a page turned, a light tap for a switch or a
 * rating, more weight for a long press, a picture filed or put in the trash, the system's own for
 * what went wrong. On unless turned off (Settings → Look and reading); kept on the phone, as it is
 * the phone's. A tablet and a computer have nothing to feel it with.
 */
export type Haptic = "tick" | "light" | "medium" | "rigid" | "error";

export const CAN_FEEL = HOME_DEVICE === "phone";
const KEY = "quire.haptics";

function kept(): boolean {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export const useHaptics = create<{ on: boolean; set: (on: boolean) => void }>((set) => ({
  on: kept(),
  set(on) {
    set({ on });
    try {
      localStorage.setItem(KEY, on ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  },
}));

let last = -Infinity;

/** Felt now, unless turned off; two within a moment are one (a press and what it did). */
export function haptic(kind: Haptic) {
  if (!CAN_FEEL || !useHaptics.getState().on) return;
  const now = performance.now();
  if (now - last < 50) return;
  last = now;
  void api.iosHaptic(kind).catch(() => {});
}

/** What sorting does and what goes wrong are felt as they happen (where their sounds are heard). */
const OF_CUE: Partial<Record<Cue, Haptic>> = { rate: "light", move: "medium", trash: "rigid", error: "error" };
function hapticCue(c: Cue) {
  const kind = OF_CUE[c];
  if (kind) haptic(kind);
}

/**
 * Listened to once: a tap on a button, a menu's entry or a switch is felt as it lands. On the tap,
 * not the finger going down: a scroll that starts on a button isn't one.
 */
export function listenForHaptics() {
  if (!CAN_FEEL) return;
  onCue(hapticCue);
  document.addEventListener(
    "click",
    (e) => {
      if (!(e.target instanceof Element)) return;
      const c = pressCue(e.target);
      if (c) haptic(c === "toggle" || c === "open" ? "light" : "tick");
    },
    true,
  );
}

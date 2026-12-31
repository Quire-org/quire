import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { api } from "./lib/api";
import { cover, isCovered, uncover } from "./lib/covered";
import { dialogOpen } from "./lib/hotkeys";
import { flushAll } from "./lib/pending";
import { onPresence } from "./lib/presence";
import { statsClosing } from "./lib/stats";
import { useBurstPick } from "./burstsStore";
import { useLock } from "./mobile/lifecycle";
import { boardOpen } from "./scrapbook/boardWindow";
import { useScrapbook } from "./scrapbook/store";
import { sayWrongTries, useStore } from "./store";
import type { AwaySetting } from "./lib/types";

/**
 * The vault idle: nothing of the library can be seen or reached until it is unlocked again, while
 * what runs in Activity goes on and finishes. The page is covered, not left (its jobs run in it), and
 * the backend shuts the vault to any other page (idle.rs). Once nothing runs any more the vault is
 * locked for good behind the cover, so its keys don't stay in memory all night; unlocking it then
 * still comes back to where the app was left.
 */
export const useIdle = create<{ on: boolean }>(() => ({ on: false }));

/** Whether the vault was locked behind the cover, all jobs done. */
let locked = false;
/** The backend being told, for an unlock begun meanwhile to wait for: else that would open an open vault again. */
let telling: Promise<void> | null = null;
/** That lock on its way, for an unlock begun meanwhile to wait for. */
let locking: Promise<void> | null = null;
let unlocking = false;

const open = () => {
  const { root, vault } = useStore.getState();
  return !!root && !!vault?.exists && vault.unlocked;
};

export async function goIdle() {
  if (isCovered() || !open()) return;
  cover();
  useIdle.setState({ on: true });
  locked = false;
  statsClosing();
  document.querySelectorAll("video").forEach((v) => v.pause());
  if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  const st = useStore.getState();
  if (st.slideshow.playing) st.toggleSlideshow();
  // Should it fail, the page is covered all the same, and opens again only by unlocking the vault.
  telling = api.vaultIdle().catch(() => {});
  await telling;
  // What can't be written now is kept, and written on coming back.
  await flushAll().catch(() => {});
}

/** Nothing runs any more: the vault locked behind the cover, unless something couldn't be saved into it yet. */
export function lockBehind(): Promise<void> {
  return (locking ??= (async () => {
    if ((await flushAll().catch(() => ["all"])).length || unlocking || !isCovered()) return;
    await api.vaultLock();
    locked = true;
  })()
    .catch(() => {})
    .finally(() => (locking = null)));
}

/** Unlocked again, by the passphrase, the recovery code or this computer's quick unlock: the app is as it was left. Throws what the backend says when it doesn't open. */
export async function comeBack(by: "passphrase" | "recovery" | "device", secret = "") {
  const root = useStore.getState().root;
  if (!root) return;
  unlocking = true;
  try {
    await telling;
    await locking;
    const wrong = by === "device" ? await api.vaultUnlockQuick(root) : by === "recovery" ? await api.vaultUnlockRecovery(root, secret) : await api.vaultUnlock(root, secret);
    uncover();
    useIdle.setState({ on: false });
    here();
    sayWrongTries(wrong);
    // What was asked for while it was locked, and failed, loads again.
    if (locked) useLock.setState((l) => ({ generation: l.generation + 1 }));
    locked = false;
    // The passphrase is forgotten, when the recovery code was needed: a new one is chosen now.
    useStore.getState().set({ needsNewPassphrase: by === "recovery", ...(by === "recovery" ? { settingsOpen: true, vaultOpen: true } : {}) });
  } finally {
    unlocking = false;
  }
  await useStore.getState().refreshVault();
  await flushAll().catch(() => {});
}

/* ---------- by itself, with nobody there ---------- */

/** Said this long before. */
const WARNING_MS = 30_000;

let last = Date.now();
/** The warning on show, by its toast's id. */
let warned: string | null = null;

function here() {
  last = Date.now();
  if (warned) useStore.getState().dismissToast(warned);
  warned = null;
}

/** How long a video plays by itself, being watched: its own length once, however often it goes round. */
function watching(): number {
  let ms = 0;
  for (const v of Array.from(document.querySelectorAll("video"))) if (!v.paused && !v.ended && Number.isFinite(v.duration)) ms = Math.max(ms, (v.duration / (v.playbackRate || 1)) * 1000);
  return ms;
}

export function awaySetting(): AwaySetting | null {
  const a = open() ? useStore.getState().library?.settings?.away : null;
  return a && (a.do === "idle" || a.do === "lock") && a.after >= 1 ? a : null;
}

/** Something open that closing would lose or leave on show: an edit, a cover, a choice half made, a question, a recovery code not written down yet. */
function unfinished(): boolean {
  const { vaultCode, importOpen, editMode } = useStore.getState();
  const { editing, studio } = useScrapbook.getState();
  // (A board keeps itself as it goes.)
  return !!vaultCode || !!importOpen || editMode || !!studio || (!!editing && editing.target.kind !== "board") || !!useBurstPick.getState().burst || dialogOpen();
}

async function goAway(what: AwaySetting["do"]) {
  // Logging out would lose what is unfinished, or can't be saved: idle keeps it, just as hidden.
  if (what === "lock" && !unfinished()) {
    cover();
    try {
      if (!(await flushAll()).length) await useStore.getState().lockVault();
    } catch {
      /* still open: idle, below */
    }
    uncover();
  }
  await goIdle();
}

/** Looked at by the clock, not a timer's own time, which stands still while the computer sleeps. */
function look() {
  const away = isCovered() ? null : awaySetting();
  if (!away || (away.exceptBoards && boardOpen())) return here();
  const left = last + Math.max(away.after * 60_000, watching()) - Date.now();
  if (left <= 0) {
    here();
    void goAway(away.do);
  } else if (left <= WARNING_MS && !warned) {
    warned = `away-${last}`;
    useStore.getState().toast(away.do === "idle" ? "Nobody here? The vault goes idle in 30 seconds." : "Nobody here? The vault locks and closes in 30 seconds.", "warn", { id: warned, ms: WARNING_MS });
  }
}

/** Watches for nobody being there, in this window and the boards' own. */
export function watchAway(): () => void {
  here();
  // Coming back after the time is up (the computer slept) isn't being there.
  const seen = () => {
    look();
    here();
  };
  const off = onPresence(seen);
  const boards = listen("someone-here", seen);
  const timer = setInterval(look, 1000);
  document.addEventListener("visibilitychange", look);
  window.addEventListener("focus", look);
  return () => {
    off();
    void boards.then((f) => f());
    clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("focus", look);
  };
}

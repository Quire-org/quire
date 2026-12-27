import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import { can, useJobs } from "../lib/jobs";
import { flushAll } from "../lib/pending";
import { statsClosing } from "../lib/stats";
import { useStore } from "../store";

/**
 * The vault locked itself as the app left the screen: nothing of the library shows until it is opened
 * again. `cameBack`: the app is back on the screen with it locked, and Face ID hasn't been asked yet.
 * `generation` counts the unlocks: what failed to load while it was locked loads again when it changes.
 */
export const useLock = create<{ locked: boolean; cameBack: boolean; generation: number }>(() => ({ locked: false, cameBack: false, generation: 0 }));

/** The jobs paused as the app left the screen, to go on when it is back. */
let pausedOnLeaving: string[] = [];
/** Whether some save didn't get written as the app left: it is written again when the vault is open. */
let unsaved = false;

function pauseJobs() {
  const jobs = useJobs.getState().jobs.filter((j) => !j.paused && can(j.pause));
  // Leaving twice before coming back: the second finds these already paused, and must not forget them.
  pausedOnLeaving = [...new Set([...pausedOnLeaving, ...jobs.map((j) => j.id)])];
  for (const j of jobs) if (can(j.pause)) j.pause(true);
}

function resumeJobs() {
  for (const j of useJobs.getState().jobs) if (pausedOnLeaving.includes(j.id) && can(j.pause)) j.pause(false);
  pausedOnLeaving = [];
}

/** Whether every save waiting was written (`flushAll` names those that weren't). */
const allSaved = async () => (await flushAll().catch(() => ["all"])).length === 0;

/** What plays or keeps the screen on stops: nothing may carry on behind a locked vault. */
function stopPlaying() {
  document.querySelectorAll("video").forEach((v) => v.pause());
  const st = useStore.getState();
  if (st.slideshow.playing) st.toggleSlideshow();
  void api.iosKeepAwake(false).catch(() => {});
}

/**
 * What is done as the app leaves the screen, or the vault is locked by hand: jobs paused, what is on
 * show noted, playing stopped, what waits to be saved written. Resolves with whether all of it was.
 */
async function wrapUp(): Promise<boolean> {
  pauseJobs();
  stopPlaying();
  const st = useStore.getState();
  if (!st.root) return true;
  // What is on show is noted as far as it got: the app may never come back from here.
  statsClosing();
  if (st.vault?.exists && st.vault.unlocked) useLock.setState({ locked: true });
  const ok = await allSaved();
  if (!ok) unsaved = true;
  return ok;
}

/** The app left the screen: wrapped up, then the backend is told, so the vault locks now and not on its timer. */
export async function leaveScreen() {
  await wrapUp();
  await api.iosFlushed().catch(() => {});
}

/** "Lock now": the same as leaving, then the vault locked. */
export async function lockNow() {
  await wrapUp();
  try {
    await api.vaultLock();
  } catch (e) {
    // Still open: nothing is hidden, and what was paused goes on.
    useLock.setState({ locked: false });
    resumeJobs();
    throw e;
  }
  useStore.getState().set({ settingsOpen: false, vaultOpen: false });
  useLock.setState({ locked: true });
}

/** The vault is open again: what couldn't be saved as it locked is saved now, and what failed to load loads again. */
export async function opened() {
  useLock.setState((l) => ({ locked: false, generation: l.generation + 1 }));
  resumeJobs();
  await savedAgain();
}

async function savedAgain() {
  if (!unsaved) return;
  if (!(await allSaved())) return useStore.getState().toast("Some changes still couldn't be saved", "error");
  unsaved = false;
}

/** Once what was set before it is drawn on the screen. */
const painted = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

export async function returnToScreen() {
  const st = useStore.getState();
  // The vault locked as the app left: the lock goes up at once, before anything is asked, and the
  // cover over the app (iOS keeps it on) comes off only once it is drawn, so the library never shows
  // for a moment first. (Leaving puts it up too, when the page had time to hear of it then.)
  const vaulted = !!st.root && !!st.vault?.exists;
  if (vaulted) useLock.setState({ locked: true });
  await painted();
  void api.iosUncover().catch(() => {});
  if (unsaved) st.toast("Some changes weren't saved before the vault locked: saving them now", "warn");
  if (vaulted) {
    const vault = await api.vaultStatus(st.root!).catch(() => null);
    if (vault) useStore.setState({ vault });
    // Not knowing is not knowing it is open: the lock asks for it, and jobs wait.
    if (!vault || !vault.unlocked) return useLock.setState({ locked: true, cameBack: true });
    useLock.setState({ locked: false });
  }
  resumeJobs();
  await savedAgain();
}

/** Hear the app leave the screen and come back. */
export function watchApp() {
  const offs = [listen("app-left-screen", () => void leaveScreen()), listen("app-back-on-screen", () => void returnToScreen())];
  return () => offs.forEach((o) => void o.then((f) => f()));
}

import { useEffect } from "react";
import { api } from "./api";
import { IS_MOBILE } from "./platform";

/** A swipe from one video with sound to the next isn't an end: this long without one, and the music comes back. */
const GIVE_BACK_MS = 1000;

const webviewAudio = () => (navigator as Navigator & { audioSession?: { type: string } }).audioSession;

/** Nothing the webview starts, a muted video making a poster or the app's small sounds, stops other apps' audio. */
export function leaveOtherAudioAlone() {
  const session = webviewAudio();
  if (session) session.type = "ambient";
}

/** Whether a video with sound is on the screen now; whether the app's own session has the audio; a give-back that waits. */
let wanted = false;
let holding = false;
let givingBack: ReturnType<typeof setTimeout> | null = null;

/** The webview's audio made the kind that silences other apps', once the app's own session has done that. */
function webviewTakes() {
  const session = webviewAudio();
  if (wanted && session) session.type = "playback";
}

/**
 * Other apps' music resumes only when the session that stopped it says it is done, and the webview's
 * never says so. So the app's own session stops the music first, and only then does the webview's
 * become the kind that would: with the order left to chance, the music sometimes stayed off.
 */
function hold() {
  if (givingBack) clearTimeout(givingBack);
  givingBack = null;
  wanted = true;
  if (holding) return webviewTakes();
  holding = true;
  void api
    .iosHoldOtherAudio(true)
    .catch(() => {})
    .then(webviewTakes);
}

/** The webview lets go at once: a video only just opened takes it a moment, and music told to go on
 * while the webview still has the audio can't. */
function release() {
  wanted = false;
  leaveOtherAudioAlone();
  givingBack = setTimeout(() => {
    givingBack = null;
    holding = false;
    void api.iosHoldOtherAudio(false).catch(() => {});
  }, GIVE_BACK_MS);
}

/** Back on the screen with a video still on it: the app's session was given up as it left, so it is taken again, in the same order. */
function retake() {
  if (document.visibilityState !== "visible" || !wanted) return;
  leaveOtherAudioAlone();
  holding = false;
  hold();
}

let listening = false;

/** On a phone or tablet, while `on` (a video with sound, not muted, on the screen) it has the audio, and other apps get theirs back after. */
export function useVideoSound(on: boolean) {
  useEffect(() => {
    if (!IS_MOBILE || !on) return;
    if (!listening) document.addEventListener("visibilitychange", retake);
    listening = true;
    hold();
    return release;
  }, [on]);
}

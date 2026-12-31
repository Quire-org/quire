import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "@phosphor-icons/react";
import { findFrames } from "../findStore";
import { dialogOpen, isTypingTarget } from "../lib/hotkeys";
import { wasStopped } from "../lib/jobs";
import { useMayGoOnline } from "../lib/online";

/** Looked at this long before its frames are fetched: one only passed by costs nothing. */
const SETTLED_MS = 300;

/**
 * An animation from Find, played over and over from its frames, each for its own time. Its still
 * (`children`) stands in until they are here, and stays, with why, when they can't be had. A click
 * or P pauses it; it starts paused for a reader who asked for less motion.
 */
export function AnimationPlayer({ pluginId, id, title, children }: { pluginId: string; id: string; title: string; children: React.ReactNode }) {
  const allowed = useMayGoOnline(pluginId);
  const [frames, setFrames] = useState<{ pictures: Blob[]; delays: number[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(() => !matchMedia("(prefers-reduced-motion: reduce)").matches);
  const canvas = useRef<HTMLCanvasElement>(null);
  const at = useRef(0);

  useEffect(() => {
    if (!allowed) return;
    const gone = new AbortController();
    setError(null);
    const timer = setTimeout(() => {
      findFrames(pluginId, id, title, gone.signal).then(
        (f) => !gone.signal.aborted && setFrames(f),
        (e) => !gone.signal.aborted && setError(wasStopped(e) ? "Stopped" : `Couldn't play it: ${String(e).replace(/^Error: /, "")}`),
      );
    }, SETTLED_MS);
    return () => {
      clearTimeout(timer);
      gone.abort();
    };
  }, [allowed, pluginId, id, title]);

  useEffect(() => {
    if (!frames) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    const play = async () => {
      let due = performance.now();
      while (live) {
        const picture = await createImageBitmap(frames.pictures[at.current]);
        const wait = due - performance.now();
        if (live && wait > 0) await new Promise<void>((r) => ((wake = r), (timer = setTimeout(r, wait))));
        const el = canvas.current;
        if (live && el) {
          if (el.width !== picture.width || el.height !== picture.height) Object.assign(el, { width: picture.width, height: picture.height });
          el.getContext("2d")?.drawImage(picture, 0, 0);
        }
        picture.close();
        if (!live || !playing) return;
        // From when it was due, so the times add up; from now, once it has fallen behind.
        due = Math.max(due, performance.now() - 50) + Math.max(10, frames.delays[at.current]);
        at.current = (at.current + 1) % frames.pictures.length;
      }
    };
    play().catch(() => live && (setFrames(null), setError("Couldn't play it: a frame couldn't be shown")));
    return () => {
      live = false;
      clearTimeout(timer);
      wake?.();
    };
  }, [frames, playing]);

  useEffect(() => {
    if (!frames) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "p" || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target) || dialogOpen()) return;
      e.preventDefault();
      setPlaying((p) => !p);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [frames]);

  if (!frames)
    return (
      <div className="find-animation">
        {children}
        {allowed && <span className="find-animation-note small">{error ?? "Loading the animation…"}</span>}
      </div>
    );
  return (
    <button className="find-animation" onClick={() => setPlaying((p) => !p)} title={playing ? "Pause (P)" : "Play (P)"}>
      <canvas ref={canvas} />
      <span className={`find-animation-note ${playing ? "playing" : ""}`}>{playing ? <Pause weight="fill" /> : <Play weight="fill" />}</span>
    </button>
  );
}

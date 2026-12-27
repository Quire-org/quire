import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Lightning, MagnifyingGlassPlus, Stack, Trash, X } from "@phosphor-icons/react";
import { canThumb, mediaUrl, rawPreviewUrl, thumbUrl } from "../lib/api";
import { isTypingTarget } from "../lib/hotkeys";
import { sharpest, sharpnessAt } from "../lib/sharpness";
import type { MediaItem } from "../lib/types";
import { closeBurst, useBurstPick } from "../burstsStore";
import { useStore } from "../store";
import { useLayer } from "./layers";
import { Mini } from "./Thumb";

/** The picture's own source, large: a RAW's preview, read once it is asked for. */
function useLargeSrc(item: MediaItem): string | null {
  const [raw, setRaw] = useState<{ of: string; src: string } | null>(null);
  useEffect(() => {
    if (item.kind !== "raw") return;
    let alive = true;
    rawPreviewUrl(item.primary).then(
      (src) => alive && setRaw({ of: item.key, src }),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [item]);
  if (item.kind === "raw") return raw?.of === item.key ? raw.src : null;
  return mediaUrl(item);
}

/** How far a zoom goes in: the picture at about its own pixels for most cameras. */
const ZOOM = 3;

/**
 * Choosing from a burst, on a computer: one frame large, the burst in a strip under it. ← → go
 * through it, K keeps a frame (as many as you like), Z or a click zooms in where the pointer is, and
 * every frame stays zoomed at the same spot, so focus and eyes are compared frame by frame. ⏎ keeps
 * the ticked ones and puts the rest in the trash (one ⌘Z brings them back). The sharpest frame is
 * pointed at, never chosen for you.
 */
export function BurstPicker() {
  const burst = useBurstPick((b) => b.burst);
  return burst ? <Picker key={burst.map((i) => i.key).join("|")} burst={burst} /> : null;
}

function Picker({ burst }: { burst: MediaItem[] }) {
  const root = useStore((s) => s.root);
  const [at, setAt] = useState(0);
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const [zoom, setZoom] = useState(false);
  const [origin, setOrigin] = useState({ x: 50, y: 50 });
  const [scores, setScores] = useState<(number | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const isTop = useLayer(true);
  const stage = useRef<HTMLDivElement>(null);
  const cur = burst[Math.min(at, burst.length - 1)];
  const src = useLargeSrc(cur);
  const best = sharpest(scores);

  // How sharp each frame is, one after another, from a copy about 1024 across.
  useEffect(() => {
    if (!root) return;
    let alive = true;
    (async () => {
      const found: (number | null)[] = [];
      for (const item of burst) {
        const url = canThumb(item) ? thumbUrl(root, item, 1024) : item.kind === "raw" ? await rawPreviewUrl(item.primary).catch(() => null) : mediaUrl(item);
        found.push(url ? await sharpnessAt(url) : null);
        if (!alive) return;
        setScores([...found]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [burst, root]);

  const toggle = (key: string) =>
    setKeep((k) => {
      const next = new Set(k);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const keys = burst.map((i) => i.key);
  const kept = keys.filter((k) => keep.has(k));
  const done = async () => {
    if (!kept.length || busy) return;
    setBusy(true);
    await useStore.getState().chooseFromBurst(keys, kept);
    closeBurst();
  };
  const asSeries = () => {
    useStore.getState().keepBurstAsSeries(keys);
    useStore.getState().toast(`Kept all ${keys.length}, as a series`, "ok");
    closeBurst();
  };
  const notOne = () => {
    useStore.getState().notABurst(keys);
    useStore.getState().toast("Not a burst: each picture stays on its own", "ok");
    closeBurst();
  };

  // The keys while it is open, before the screen's own (and none of them reach the screen behind).
  const act = useRef({ done, toggle, cur, at, zoom });
  act.current = { done, toggle, cur, at, zoom };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isTop() || isTypingTarget(e.target)) return;
      const { cur, at } = act.current;
      const k = e.key.toLowerCase();
      let handled = true;
      if (k === "escape") {
        if (act.current.zoom) setZoom(false);
        else closeBurst();
      } else if (k === "arrowright") setAt(Math.min(burst.length - 1, at + 1));
      else if (k === "arrowleft") setAt(Math.max(0, at - 1));
      else if (k === "home") setAt(0);
      else if (k === "end") setAt(burst.length - 1);
      else if ((k === "k" || k === " ") && !e.repeat) act.current.toggle(cur.key);
      else if (k === "z") setZoom((z) => !z);
      else if (k === "enter" && !e.repeat) void act.current.done();
      else if (/^[1-9]$/.test(k) && Number(k) <= burst.length) setAt(Number(k) - 1);
      else if (e.metaKey || e.ctrlKey) handled = false;
      else handled = k.length === 1; // other letters do nothing here, rather than file the picture behind
      if (handled) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [burst.length, isTop]);

  const aim = (e: { clientX: number; clientY: number }) => {
    const r = stage.current?.getBoundingClientRect();
    if (!r) return;
    setOrigin({ x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 });
  };

  return createPortal(
    <div className="burst-pick" data-layer role="dialog" aria-label="Choose from the burst">
      <header className="burst-head">
        <span className="burst-title">
          <Lightning weight="fill" /> Burst · {burst.length} shots
        </span>
        <span className="dim small ellipsis">
          {at + 1} of {burst.length} · {cur.name}
        </span>
        <span className="grow" />
        <span className="faint small">
          <kbd className="kbd">←</kbd> <kbd className="kbd">→</kbd> through · <kbd className="kbd">K</kbd> keep · <kbd className="kbd">Z</kbd> zoom · <kbd className="kbd">⏎</kbd> done
        </span>
        <button className="btn ghost sm" onClick={closeBurst} title="Close, nothing chosen">
          <X /> <kbd className="kbd">Esc</kbd>
        </button>
      </header>
      <div
        ref={stage}
        className={`burst-stage${zoom ? " zoomed" : ""}`}
        onPointerMove={(e) => zoom && aim(e)}
        onClick={(e) => {
          aim(e);
          setZoom((z) => !z);
        }}
        title={zoom ? "Click to see it whole" : "Click to zoom in here (every frame zooms to the same spot)"}
      >
        {src && <img src={src} alt="" draggable={false} style={{ transform: zoom ? `scale(${ZOOM})` : undefined, transformOrigin: `${origin.x}% ${origin.y}%` }} />}
        {keep.has(cur.key) && (
          <span className="burst-kept-mark">
            <Check weight="bold" /> Kept
          </span>
        )}
        {!zoom && (
          <span className="burst-zoom-hint faint small">
            <MagnifyingGlassPlus /> Z
          </span>
        )}
      </div>
      <div className="burst-strip" role="listbox" aria-label="The shots of the burst">
        {burst.map((item, i) => {
          const on = keep.has(item.key);
          return (
            <button
              key={item.key}
              role="option"
              aria-selected={i === at}
              className={`burst-frame${i === at ? " current" : ""}${on ? " on" : ""}`}
              onClick={() => setAt(i)}
              onDoubleClick={() => toggle(item.key)}
              title={`${i + 1}. ${item.name}${on ? ": kept" : ""} (double-click to ${on ? "leave it out" : "keep it"})`}
            >
              <Mini item={item} size={96} />
              <span
                className="series-mini-tick"
                role="checkbox"
                aria-checked={on}
                aria-label={on ? "Kept" : "Keep"}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(item.key);
                }}
              >
                {on && <Check weight="bold" />}
              </span>
              {best === i && <span className="burst-sharpest">Sharpest</span>}
              <span className="burst-frame-n mono">{i + 1}</span>
            </button>
          );
        })}
      </div>
      <footer className="burst-foot">
        <button className="btn primary" disabled={!kept.length || busy} onClick={() => void done()} title="Keep the ticked ones; the rest of the burst goes to the trash (⌘Z brings it back)">
          <Check /> {kept.length ? `Keep ${kept.length}` : "Tick the ones to keep (K)"}
          {kept.length > 0 && kept.length < keys.length && (
            <span className="dim">
              {" "}
              · <Trash /> {keys.length - kept.length} to the trash
            </span>
          )}
          <kbd className="kbd">⏎</kbd>
        </button>
        <button className="btn ghost" onClick={asSeries} title="Keep every shot, together as a series: one tile in Browse, whole in Sort">
          <Stack /> Keep all as a series
        </button>
        <button className="btn ghost" onClick={notOne} title="These aren't a burst to choose from: each stays on its own, and they aren't offered as one again">
          Not a burst
        </button>
      </footer>
    </div>,
    document.body,
  );
}

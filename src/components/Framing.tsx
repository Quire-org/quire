import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { MagnifyingGlassMinus, MagnifyingGlassPlus } from "@phosphor-icons/react";
import { isEnter } from "../lib/hotkeys";
import { IS_MOBILE } from "../lib/platform";

/** The stage, and the frame cut from it, in CSS pixels: as wide as a phone has room for. */
const STAGE = IS_MOBILE ? Math.min(340, Math.min(screen.width, screen.height) - 56) : 340;
const FRAME = STAGE - 60;
const EDGE = (STAGE - FRAME) / 2;

/** The picture's top left on the stage, and its scale (stage pixels a picture pixel). */
interface Placed {
  x: number;
  y: number;
  k: number;
}
interface Size {
  w: number;
  h: number;
}
/** A square of the picture, in its pixels. */
export interface Square {
  x: number;
  y: number;
  side: number;
}

/**
 * A square of a picture framed by hand: the picture dragged under a frame and zoomed (wheel, slider,
 * + and −). `size`: the picture's, once known; `start`: the square framed first; `most`: how far in
 * it zooms, of the whole picture filling the frame. ⏎ keeps it, but on a button does what the button
 * does (unless that only picks what is framed: `data-framed`).
 */
export function useFraming({ size, start, most = 8, onEnter }: { size: Size | null; start: (size: Size) => Square; most?: number; onEnter: () => void }) {
  const [moved, setMoved] = useState<Placed | null>(null);
  const least = size ? FRAME / Math.min(size.w, size.h) : 1;
  const placed = moved ?? (size ? frameOf(start(size), size, least, most) : null);

  const zoom = (k: number, at = { x: STAGE / 2, y: STAGE / 2 }) => {
    if (!size || !placed) return;
    const to = Math.min(least * most, Math.max(least, k));
    // Zoomed about a point of the stage, which stays where it is.
    setMoved(fit({ k: to, x: at.x - ((at.x - placed.x) * to) / placed.k, y: at.y - ((at.y - placed.y) * to) / placed.k }, size));
  };
  const zoomBy = (by: number, at?: { x: number; y: number }) => placed && zoom(placed.k * by, at);
  const latest = useRef({ zoomBy, onEnter });
  latest.current = { zoomBy, onEnter };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "+" || e.key === "=") latest.current.zoomBy(1.15);
      else if (e.key === "-") latest.current.zoomBy(1 / 1.15);
      else if (isEnter(e) && !(e.target instanceof Element && e.target.closest("button:not([data-framed])"))) latest.current.onEnter();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /** Where the picture lies in a square of this many pixels showing what is framed. */
  const shown = (px: number): CSSProperties | undefined =>
    size && placed ? { left: ((placed.x - EDGE) * px) / FRAME, top: ((placed.y - EDGE) * px) / FRAME, width: (size.w * placed.k * px) / FRAME, height: (size.h * placed.k * px) / FRAME } : undefined;
  /** What is framed, in the picture's pixels. */
  const square: Square | null = placed && { x: (EDGE - placed.x) / placed.k, y: (EDGE - placed.y) / placed.k, side: FRAME / placed.k };
  /** This square of it framed instead. */
  const place = (s: Square) => size && setMoved(frameOf(s, size, least, most));
  return { size, placed, setPlaced: setMoved, place, zoom, zoomBy, least, most, shown, square };
}
type Framing = ReturnType<typeof useFraming>;

/** The stage: the picture (`children`, given where it lies) under the frame, round or square. */
export function FramingStage({ framing, round, children }: { framing: Framing; round?: boolean; children: (style: CSSProperties | undefined) => ReactNode }) {
  const { size, placed, setPlaced } = framing;
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const zoomBy = useRef(framing.zoomBy);
  zoomBy.current = framing.zoomBy;
  useEffect(() => {
    // Not passive, so the page doesn't scroll while the wheel zooms.
    const el = stage.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomBy.current(Math.exp(-e.deltaY * 0.0015), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const down = (e: ReactPointerEvent) => {
    if (!placed) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { px: e.clientX, py: e.clientY, x: placed.x, y: placed.y };
  };
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (d && placed && size) setPlaced(fit({ ...placed, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }, size));
  };
  const up = () => (drag.current = null);
  return (
    <div className="framing-stage" ref={stage} style={{ width: STAGE, height: STAGE }} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      {children(size && placed ? { left: placed.x, top: placed.y, width: size.w * placed.k, height: size.h * placed.k } : undefined)}
      <div className={`framing-frame ${round ? "round" : ""}`} style={{ left: EDGE, top: EDGE, width: FRAME, height: FRAME }} />
    </div>
  );
}

export function FramingZoom({ framing: { placed, zoom, least, most } }: { framing: Framing }) {
  return (
    <label className="framing-zoom">
      <MagnifyingGlassMinus />
      <input type="range" min={0} max={1} step={0.001} value={placed ? Math.log(placed.k / least) / Math.log(most) : 0} onChange={(e) => zoom(least * Math.pow(most, Number(e.target.value)))} disabled={!placed} aria-label="Zoom" />
      <MagnifyingGlassPlus />
    </label>
  );
}

/** A square of the picture put in the frame. */
function frameOf(s: Square, size: Size, least: number, most: number): Placed {
  const k = Math.min(least * most, Math.max(least, FRAME / Math.max(1e-6, s.side)));
  // Its middle stays the middle, when it is smaller or larger than the frame can show.
  return fit({ k, x: STAGE / 2 - (s.x + s.side / 2) * k, y: STAGE / 2 - (s.y + s.side / 2) * k }, size);
}

/** Kept covering the frame: the picture never shows an edge inside it. */
function fit(p: Placed, { w, h }: Size): Placed {
  return { k: p.k, x: Math.min(EDGE, Math.max(EDGE + FRAME - w * p.k, p.x)), y: Math.min(EDGE, Math.max(EDGE + FRAME - h * p.k, p.y)) };
}

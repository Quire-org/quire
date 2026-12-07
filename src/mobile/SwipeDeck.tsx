import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowCounterClockwise, Check, X } from "@phosphor-icons/react";
import { canThumb, faceUrl, mediaUrl, thumbUrl } from "../lib/api";
import type { MediaItem } from "../lib/types";
import { useStore } from "../store";
import { SWIPE } from "./gestures";

/** One thing asked about: the picture it is (a face in it outlined), and what is said under it. */
export interface SwipeCard {
  id: string;
  item: MediaItem;
  mark?: [number, number, number, number];
  /** A face in a video: the moment it was seen at (the card shows it cut from that frame, with room around it). */
  at?: number;
  caption: ReactNode;
}

/** How far across a card is let go to count as an answer, and how far for its stamp to show fully. */
const ANSWER = SWIPE * 1.6;
/** A finger put down and lifted within this far was a tap, not a drag. */
const TAP = 10;

/**
 * Suggestions one at a time, the picture over the whole screen: swiped right is a yes, left a no
 * (the buttons lying over its foot say the same), and the last answer can be taken back. A tap on
 * the picture puts away what lies over it, another brings it back. The cards are the ones there
 * were when it opened: answers change what is suggested, and the deck mustn't shuffle under the
 * finger.
 */
export function SwipeDeck({ title, cards, onAnswer, onUndo, onClose }: { title: ReactNode; cards: SwipeCard[]; onAnswer: (id: string, yes: boolean) => void; onUndo: (id: string, yes: boolean) => void; onClose: () => void }) {
  const [deck] = useState(cards);
  const [at, setAt] = useState(0);
  const [dx, setDx] = useState(0);
  const [last, setLast] = useState<{ yes: boolean } | null>(null);
  const [bare, setBare] = useState(false);
  // The card just answered, on its way off the screen.
  const [off, setOff] = useState<{ card: SwipeCard; yes: boolean; from: number } | null>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  // As far as the finger has gone, known at once: a quick flick is let go before the card has been drawn there.
  const gone = useRef(0);
  const drag = (x: number) => ((gone.current = x), setDx(x));
  const card = deck[at];
  const answer = (yes: boolean, from = 0) => {
    if (!card) return;
    onAnswer(card.id, yes);
    setOff({ card, yes, from });
    setLast({ yes });
    setAt(at + 1);
    drag(0);
  };
  const undo = () => {
    if (!last || at === 0) return;
    onUndo(deck[at - 1].id, last.yes);
    setLast(null);
    setOff(null);
    setAt(at - 1);
  };
  const down = (e: PointerEvent) => {
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent) => start.current && drag(e.clientX - start.current.x);
  const up = (e: PointerEvent) => {
    const from = start.current;
    if (!from) return;
    start.current = null;
    const x = gone.current;
    if (Math.abs(x) >= ANSWER) return answer(x > 0, x);
    drag(0);
    if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < TAP) setBare((b) => !b);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") answer(true);
      else if (e.key === "ArrowLeft") answer(false);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const lean = Math.max(-1, Math.min(1, dx / ANSWER));
  return createPortal(
    <div className={`swipe-deck${bare && card ? " bare" : ""}`} role="dialog" aria-label="Review suggestions">
      <div className="swipe-stage">
        {deck[at + 1] && <Card key={deck[at + 1].id} card={deck[at + 1]} className="next" />}
        {card ? (
          <Card
            key={card.id}
            card={card}
            className={start.current ? "held" : ""}
            style={{ transform: `translateX(${dx}px) rotate(${lean * 6}deg)` }}
            stamp={lean}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={() => ((start.current = null), drag(0))}
          />
        ) : (
          <div className="swipe-done">
            <b>That was all of them.</b>
            <span className="dim small">Your answers are kept with the library: what is suggested next learns from them.</span>
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        )}
        {off && <Card key={`off-${off.card.id}`} card={off.card} className={`off ${off.yes ? "yes" : "no"}`} style={{ "--from": `${off.from}px` } as React.CSSProperties} stamp={off.yes ? 1 : -1} onAnimationEnd={() => setOff(null)} />}
      </div>
      <header className="swipe-head">
        <button className="m-icon" aria-label="Close" onClick={onClose}>
          <X />
        </button>
        <div className="swipe-title ellipsis">{title}</div>
        <span className="mono faint small">{card ? `${at + 1} of ${deck.length}` : `${deck.length} done`}</span>
        <button className="m-icon" aria-label="Undo" disabled={!last || at === 0} onClick={undo}>
          <ArrowCounterClockwise />
        </button>
      </header>
      {card && (
        <footer className="swipe-foot">
          <button className="swipe-btn no" aria-label="No" onClick={() => answer(false)}>
            <X weight="bold" />
          </button>
          <div className="swipe-caption">{card.caption}</div>
          <button className="swipe-btn yes" aria-label="Yes" onClick={() => answer(true)}>
            <Check weight="bold" />
          </button>
        </footer>
      )}
    </div>,
    document.body,
  );
}

function Card({ card, className = "", stamp = 0, ...rest }: { card: SwipeCard; className?: string; stamp?: number } & React.HTMLAttributes<HTMLDivElement>) {
  const root = useStore((s) => s.root);
  const [shape, setShape] = useState<number | null>(null);
  if (!root) return null;
  // A face seen in a video's frame: that frame's part, the face with room around it (the video's own picture is another moment).
  const cut = card.mark && card.at != null;
  const src = cut ? faceUrl(root, card.item, card.mark!, 512, 3.5, card.at) : canThumb(card.item) ? thumbUrl(root, card.item, 1024) : mediaUrl(card.item);
  const m = cut ? undefined : card.mark;
  return (
    <div className={`swipe-card ${className}`} {...rest}>
      {/* Sized to the picture once it has come, so the outline sits on the face. */}
      <div className="swipe-pic" style={shape ? { aspectRatio: String(shape), width: `min(100%, calc(var(--swipe-pic) * ${shape}))` } : undefined}>
        <img src={src} alt="" draggable={false} onLoad={(e) => setShape(e.currentTarget.naturalWidth / Math.max(1, e.currentTarget.naturalHeight))} />
        {m && shape && <span className="compare-one-mark" style={{ left: `${m[0] * 100}%`, top: `${m[1] * 100}%`, width: `${(m[2] - m[0]) * 100}%`, height: `${(m[3] - m[1]) * 100}%` }} />}
      </div>
      {stamp !== 0 && (
        <span className={`swipe-stamp ${stamp > 0 ? "yes" : "no"}`} style={{ opacity: Math.min(1, Math.abs(stamp)) }}>
          {stamp > 0 ? "Yes" : "No"}
        </span>
      )}
    </div>
  );
}

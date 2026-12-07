import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowCounterClockwise, ArrowUp, Check, X } from "@phosphor-icons/react";
import { canThumb, faceUrl, mediaUrl, thumbUrl } from "../lib/api";
import { haptic } from "../lib/haptics";
import type { MediaItem } from "../lib/types";
import { useStore } from "../store";

/** One thing asked about: the picture it is (a face in it outlined), and what is said under it. */
export interface SwipeCard {
  id: string;
  item: MediaItem;
  mark?: [number, number, number, number];
  /** A face in a video: the moment it was seen at (the card shows it cut from that frame, with room around it). */
  at?: number;
  caption: ReactNode;
  /** Nothing is asked of this one (the first of a row of comparisons): any swipe, or its one button, goes on. */
  start?: string;
}

/** The words for an answer, where they aren't yes and no. */
export interface SwipeWords {
  yes: string;
  no: string;
}

/** What a swipe up says, where it says something (else it skips, and nothing is answered). */
export interface SwipeUp {
  label: string;
  stamp: string;
  onAnswer: (id: string) => void;
  onUndo: (id: string) => void;
}

type Way = "yes" | "no" | "up" | "on";

/** How far across a card is let go to count as an answer, and how far for its stamp to show fully. */
const ANSWER = 90;
/** A finger put down and lifted within this far was a tap, not a drag. */
const TAP = 10;

/**
 * Suggestions one at a time, the picture over the whole screen: swiped right is a yes, left a no,
 * up a skip (the buttons lying over its foot say the same), and the last answer can be taken back.
 * A skip answers nothing: the suggestion is left as it was, to come up another time. A tap on
 * the picture puts away what lies over it, another brings it back. The cards are the ones there
 * were when it opened: answers change what is suggested, and the deck mustn't shuffle under the
 * finger.
 *
 * Other questions are asked the same way: `words` for what right and left say, `up` for what a
 * swipe up says where it is an answer, `more` for a deck dealt one card at a time (each chosen
 * once the last was answered; `total` then says how many there will be), `tools` in its head and
 * `aside` over the picture (given which card is on show).
 */
export function SwipeDeck({
  title,
  cards,
  onAnswer,
  onUndo,
  onClose,
  words = { yes: "Yes", no: "No" },
  up: upSays,
  more,
  total,
  tools,
  aside,
  done = "Your answers are kept with the library: what is suggested next learns from them.",
}: {
  title: ReactNode;
  cards: SwipeCard[];
  onAnswer: (id: string, yes: boolean) => void;
  onUndo: (id: string, yes: boolean) => void;
  onClose: () => void;
  words?: SwipeWords;
  up?: SwipeUp;
  more?: () => SwipeCard | null;
  total?: number;
  tools?: ReactNode;
  aside?: (at: number) => ReactNode;
  done?: ReactNode;
}) {
  const [deck, setDeck] = useState(cards);
  const [at, setAt] = useState(0);
  const [dx, setDx] = useState(0);
  // How far up, when the finger went up rather than across: a skip.
  const [dy, setDy] = useState(0);
  /** The last answer, to take back. */
  const [last, setLast] = useState<Way | null>(null);
  const [bare, setBare] = useState(false);
  // The card just answered, on its way off the screen.
  const [off, setOff] = useState<{ card: SwipeCard; way: Way; from: number } | null>(null);
  const start = useRef<{ x: number; y: number; id: number; up: boolean | null } | null>(null);
  // As far as the finger has gone, known at once: a quick flick is let go before the card has been drawn there.
  const gone = useRef({ x: 0, y: 0 });
  const drag = (x: number, y = 0) => ((gone.current = { x, y }), setDx(x), setDy(y));
  const card = deck[at];
  const answer = (said: Way, from = 0) => {
    if (!card) return;
    // Of a card that asks nothing, any way is just on to the next.
    const way = card.start ? "on" : said;
    if (way === "yes" || way === "no") onAnswer(card.id, way === "yes");
    else if (way === "up") upSays?.onAnswer(card.id);
    haptic(way === "yes" || way === "no" ? "light" : "tick");
    // Dealt one at a time: the next is chosen now that this one is answered.
    if (more && at + 1 >= deck.length) {
      const next = more();
      if (next) setDeck([...deck, next]);
    }
    setOff({ card, way, from });
    setLast(way);
    setAt(at + 1);
    drag(0);
  };
  const undo = () => {
    if (!last || at === 0) return;
    if (last === "yes" || last === "no") onUndo(deck[at - 1].id, last === "yes");
    else if (last === "up") upSays?.onUndo(deck[at - 1].id);
    setLast(null);
    setOff(null);
    setAt(at - 1);
  };
  const down = (e: PointerEvent) => {
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, up: null };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  // Up or across is settled by where the finger first goes, and the card then keeps to it.
  const move = (e: PointerEvent) => {
    const from = start.current;
    if (!from) return;
    const x = e.clientX - from.x;
    const y = e.clientY - from.y;
    if (from.up === null && Math.hypot(x, y) >= TAP) from.up = y < 0 && -y > Math.abs(x);
    if (from.up) drag(0, Math.min(0, y));
    else drag(x);
  };
  const up = (e: PointerEvent) => {
    const from = start.current;
    if (!from) return;
    start.current = null;
    const { x, y } = gone.current;
    if (-y >= ANSWER) return answer("up", y);
    if (Math.abs(x) >= ANSWER) return answer(x > 0 ? "yes" : "no", x);
    drag(0);
    if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < TAP) setBare((b) => !b);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") answer("yes");
      else if (e.key === "ArrowLeft") answer("no");
      else if (e.key === "ArrowUp") answer("up");
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const lean = Math.max(-1, Math.min(1, dx / ANSWER));
  const lift = Math.min(1, -dy / ANSWER);
  const upStamp = upSays?.stamp ?? "Skip";
  const count = total ?? deck.length;
  return createPortal(
    <div className={`swipe-deck${bare && card ? " bare" : ""}`} role="dialog" aria-label="Review suggestions">
      <div className="swipe-stage">
        {deck[at + 1] && <Card key={deck[at + 1].id} card={deck[at + 1]} className="next" />}
        {card ? (
          <Card
            key={card.id}
            card={card}
            className={start.current ? "held" : ""}
            style={{ transform: `translate(${dx}px, ${dy}px) rotate(${lean * 6}deg)` }}
            live
            words={words}
            stamp={card.start ? 0 : lean}
            up={card.start ? 0 : lift}
            upStamp={upStamp}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={() => ((start.current = null), drag(0))}
          />
        ) : (
          <div className="swipe-done">
            <b>That was all of them.</b>
            <span className="dim small">{done}</span>
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        )}
        {off && (
          <Card
            key={`off-${off.card.id}`}
            card={off.card}
            className={`off ${off.way === "yes" || off.way === "no" ? off.way : "skip"}`}
            style={{ "--from": `${off.from}px` } as React.CSSProperties}
            words={words}
            stamp={off.way === "yes" ? 1 : off.way === "no" ? -1 : 0}
            up={off.way === "up" ? 1 : 0}
            upStamp={upStamp}
            onAnimationEnd={() => setOff(null)}
          />
        )}
        {card && aside?.(at)}
      </div>
      <header className="swipe-head">
        <button className="m-icon" aria-label="Close" onClick={onClose}>
          <X />
        </button>
        <div className="swipe-title ellipsis">{title}</div>
        {tools}
        <span className="mono faint small">{card ? `${at + 1} of ${count}` : `${at} done`}</span>
        <button className="m-icon" aria-label="Undo" disabled={!last || at === 0} onClick={undo}>
          <ArrowCounterClockwise />
        </button>
      </header>
      {card?.start && (
        <footer className="swipe-foot">
          <div className="swipe-middle">
            <div className="swipe-caption">{card.caption}</div>
            <button className="btn primary" onClick={() => answer("on")}>
              {card.start}
            </button>
          </div>
        </footer>
      )}
      {card && !card.start && (
        <footer className="swipe-foot">
          <button className="swipe-btn no" aria-label={words.no} onClick={() => answer("no")}>
            <X weight="bold" />
          </button>
          <div className="swipe-middle">
            <div className="swipe-caption">{card.caption}</div>
            <button className="swipe-skip" onClick={() => answer("up")}>
              <ArrowUp /> {upSays?.label ?? "Not sure: skip"}
            </button>
          </div>
          <button className="swipe-btn yes" aria-label={words.yes} onClick={() => answer("yes")}>
            <Check weight="bold" />
          </button>
        </footer>
      )}
    </div>,
    document.body,
  );
}

function Card({ card, className = "", live = false, words, stamp = 0, up = 0, upStamp = "Skip", ...rest }: { card: SwipeCard; className?: string; live?: boolean; words?: SwipeWords; stamp?: number; up?: number; upStamp?: string } & React.HTMLAttributes<HTMLDivElement>) {
  const root = useStore((s) => s.root);
  const [shape, setShape] = useState<number | null>(null);
  if (!root) return null;
  // A face seen in a video's frame: that frame's part, the face with room around it (the video's own picture is another moment).
  const cut = card.mark && card.at != null;
  const src = cut ? faceUrl(root, card.item, card.mark!, 512, 3.5, card.at) : canThumb(card.item) ? thumbUrl(root, card.item, 1024) : mediaUrl(card.item);
  const m = cut ? undefined : card.mark;
  // A video that is the thing asked about (not a face from one) plays, without its sound, while it is the one on show.
  const plays = live && card.item.kind === "video" && !card.mark;
  return (
    <div className={`swipe-card ${className}`} {...rest}>
      {/* Sized to the picture once it has come, so the outline sits on the face. */}
      <div className="swipe-pic" style={shape ? { aspectRatio: String(shape), width: `min(100%, calc(var(--swipe-pic) * ${shape}))` } : undefined}>
        {plays ? (
          <video src={mediaUrl(card.item)} poster={canThumb(card.item) ? thumbUrl(root, card.item, 1024) : undefined} muted autoPlay loop playsInline draggable={false} onLoadedMetadata={(e) => setShape(e.currentTarget.videoWidth / Math.max(1, e.currentTarget.videoHeight))} />
        ) : (
          <img src={src} alt="" draggable={false} onLoad={(e) => setShape(e.currentTarget.naturalWidth / Math.max(1, e.currentTarget.naturalHeight))} />
        )}
        {m && shape && <span className="compare-one-mark" style={{ left: `${m[0] * 100}%`, top: `${m[1] * 100}%`, width: `${(m[2] - m[0]) * 100}%`, height: `${(m[3] - m[1]) * 100}%` }} />}
      </div>
      {stamp !== 0 && (
        <span className={`swipe-stamp ${stamp > 0 ? "yes" : "no"}`} style={{ opacity: Math.min(1, Math.abs(stamp)) }}>
          {stamp > 0 ? (words?.yes ?? "Yes") : (words?.no ?? "No")}
        </span>
      )}
      {up > 0 && (
        <span className="swipe-stamp skip" style={{ opacity: up }}>
          {upStamp}
        </span>
      )}
    </div>
  );
}

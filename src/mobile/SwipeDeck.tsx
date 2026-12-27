import { useEffect, useRef, useState, type PointerEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { ArrowCounterClockwise, ArrowUp, Check, X } from "@phosphor-icons/react";
import { canThumb, faceUrl, mediaUrl, thumbUrl } from "../lib/api";
import { haptic } from "../lib/haptics";
import { dialogOpen } from "../lib/hotkeys";
import type { MediaItem } from "../lib/types";
import { useStore } from "../store";
import { useLock } from "./lifecycle";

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
  /** The last answer, to take back. */
  const [last, setLast] = useState<Way | null>(null);
  const [bare, setBare] = useState(false);
  // The card just answered, on its way off the screen.
  const [off, setOff] = useState<{ card: SwipeCard; way: Way; from: number } | null>(null);
  const start = useRef<{ x: number; y: number; id: number; up: boolean | null } | null>(null);
  // As far as the finger has gone (across, or up when it went up rather than across: a skip), known
  // at once: a quick flick is let go before the card has been drawn there.
  const gone = useRef({ x: 0, y: 0 });
  const card = deck[at];
  // The card under the finger is moved by writing to it, once a frame: a render per pointer move would be one per touch sample.
  const cardEl = useRef<HTMLDivElement>(null);
  const asks = useRef(false);
  asks.current = !!card && !card.start;
  const frame = useRef(0);
  const paint = () => {
    frame.current = 0;
    const el = cardEl.current;
    if (!el) return;
    const { x, y } = gone.current;
    const lean = Math.max(-1, Math.min(1, x / ANSWER));
    el.style.transform = `translate(${x}px, ${y}px) rotate(${lean * 6}deg)`;
    // A card that asks nothing has no stamps.
    el.style.setProperty("--yes", String(asks.current ? Math.max(0, lean) : 0));
    el.style.setProperty("--no", String(asks.current ? Math.max(0, -lean) : 0));
    el.style.setProperty("--up", String(asks.current ? Math.min(1, -y / ANSWER) : 0));
  };
  const drag = (x: number, y = 0) => {
    gone.current = { x, y };
    if (!frame.current) frame.current = requestAnimationFrame(paint);
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const held = (on: boolean) => cardEl.current?.classList.toggle("held", on);
  // The card answered: a second answer (a key, a button, another finger) before it has gone can't go to it again.
  const answered = useRef<string | null>(null);
  const answer = (said: Way, from = 0) => {
    if (!card || answered.current === card.id) return;
    answered.current = card.id;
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
    answered.current = null;
    setLast(null);
    setOff(null);
    setAt(at - 1);
  };
  const down = (e: PointerEvent) => {
    // A second finger is not another card: the first one's drag goes on.
    if (start.current) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, up: null };
    held(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  // Up or across is settled by where the finger first goes, and the card then keeps to it.
  const move = (e: PointerEvent) => {
    const from = start.current;
    if (!from || e.pointerId !== from.id) return;
    const x = e.clientX - from.x;
    const y = e.clientY - from.y;
    if (from.up === null && Math.hypot(x, y) >= TAP) from.up = y < 0 && -y > Math.abs(x);
    if (from.up) drag(0, Math.min(0, y));
    else drag(x);
  };
  const up = (e: PointerEvent) => {
    const from = start.current;
    if (!from || e.pointerId !== from.id) return;
    start.current = null;
    held(false);
    const { x, y } = gone.current;
    if (-y >= ANSWER) return answer("up", y);
    if (Math.abs(x) >= ANSWER) return answer(x > 0 ? "yes" : "no", x);
    drag(0);
    if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < TAP) setBare((b) => !b);
  };
  // Bound once; what the keys do is read from the latest render, so the card they answer is the one on show.
  const keys = useRef({ answer, onClose });
  keys.current = { answer, onClose };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog over the deck, or the lock, has the keys: typing a passphrase must not answer a card.
      if (dialogOpen() || useLock.getState().locked) return;
      if (e.key === "Escape") keys.current.onClose();
      // A key held down repeats: one press is one answer.
      else if (e.key === "ArrowRight" && !e.repeat) keys.current.answer("yes");
      else if (e.key === "ArrowLeft" && !e.repeat) keys.current.answer("no");
      else if (e.key === "ArrowUp" && !e.repeat) keys.current.answer("up");
      else if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "ArrowUp") return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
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
            elRef={cardEl}
            live
            words={words}
            upStamp={upStamp}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={(e) => start.current?.id === e.pointerId && ((start.current = null), held(false), drag(0))}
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

function Card({ card, className = "", live = false, elRef, words, stamp = 0, up = 0, upStamp = "Skip", ...rest }: { card: SwipeCard; className?: string; live?: boolean; elRef?: Ref<HTMLDivElement>; words?: SwipeWords; stamp?: number; up?: number; upStamp?: string } & React.HTMLAttributes<HTMLDivElement>) {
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
    <div ref={elRef} className={`swipe-card ${className}`} {...rest}>
      {/* Sized to the picture once it has come, so the outline sits on the face. */}
      <div className="swipe-pic" style={shape ? { aspectRatio: String(shape), width: `min(100%, calc(var(--swipe-pic) * ${shape}))` } : undefined}>
        {plays ? (
          <video src={mediaUrl(card.item)} poster={canThumb(card.item) ? thumbUrl(root, card.item, 1024) : undefined} muted autoPlay loop playsInline draggable={false} onLoadedMetadata={(e) => setShape(e.currentTarget.videoWidth / Math.max(1, e.currentTarget.videoHeight))} />
        ) : (
          <img src={src} alt="" draggable={false} onLoad={(e) => setShape(e.currentTarget.naturalWidth / Math.max(1, e.currentTarget.naturalHeight))} />
        )}
        {m && shape && <span className="compare-one-mark" style={{ left: `${m[0] * 100}%`, top: `${m[1] * 100}%`, width: `${(m[2] - m[0]) * 100}%`, height: `${(m[3] - m[1]) * 100}%` }} />}
      </div>
      {/* The card on show has all three, as strong as the finger has gone that way (written to its --yes, --no and --up as it moves); the others the one they were answered with. */}
      {(live || stamp > 0) && (
        <span className="swipe-stamp yes" style={{ opacity: live ? "var(--yes, 0)" : Math.min(1, stamp) }}>
          {words?.yes ?? "Yes"}
        </span>
      )}
      {(live || stamp < 0) && (
        <span className="swipe-stamp no" style={{ opacity: live ? "var(--no, 0)" : Math.min(1, -stamp) }}>
          {words?.no ?? "No"}
        </span>
      )}
      {(live || up > 0) && (
        <span className="swipe-stamp skip" style={{ opacity: live ? "var(--up, 0)" : up }}>
          {upStamp}
        </span>
      )}
    </div>
  );
}

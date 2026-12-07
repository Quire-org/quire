import { useRef, useState } from "react";
import { Lightbulb, ListNumbers } from "@phosphor-icons/react";
import { canThumb, mediaUrl, thumbUrl } from "../lib/api";
import { guess, nextToCompare, type CompareOrder } from "../lib/duels";
import { duelStanding, haveMet, stat } from "../lib/stats";
import type { MediaItem } from "../lib/types";
import { useStore } from "../store";
import { SwipeDeck, type SwipeCard } from "./SwipeDeck";

const ORDER_KEY = "quire.compare.order";
const keptOrder = (): CompareOrder => {
  try {
    return localStorage.getItem(ORDER_KEY) === "learn" ? "learn" : "browse";
  } catch {
    return "browse";
  }
};

type Entry = { key: string; still: boolean; item: MediaItem; n: number };
const still = (it: MediaItem) => it.kind !== "video";

/** Whether there are two pictures, or two videos, among these: what a comparison takes. */
export const canCompare = (items: MediaItem[]) => items.filter(still).length >= 2 || items.filter((i) => !still(i)).length >= 2;

/** The next card (see `nextToCompare`), with what is said under it. */
function next(pool: Entry[], dealt: SwipeCard[], order: CompareOrder, ratings: Record<string, number>): SwipeCard | null {
  const found = nextToCompare(
    pool,
    dealt.map((c) => ({ key: c.id, still: still(c.item) })),
    order,
    (key) => duelStanding(key) ?? guess(ratings[key]),
    haveMet,
  );
  if (!found) return null;
  const { item, n } = found.pick;
  if (!found.start)
    return {
      id: item.key,
      item,
      caption: (
        <>
          <b>Better than the last one?</b>
          <span className="dim small ellipsis">
            {item.name}
            {n > 1 ? ` · series of ${n}` : ""}
          </span>
        </>
      ),
    };
  return {
    id: item.key,
    item,
    start: "Next",
    caption: (
      <>
        <b>{dealt.length ? (still(item) ? "Now the pictures" : "Now the videos") : "Start with this one"}</b>
        <span className="dim small">The next is set against it: better, worse or about the same.</span>
      </>
    ),
  };
}

/** The one before, small in a corner: held, it shows whole, so nothing is compared from memory. */
function Last({ item }: { item: MediaItem }) {
  const root = useStore((s) => s.root);
  const [held, setHeld] = useState(false);
  if (!root) return null;
  const src = (size: number) => (canThumb(item) ? thumbUrl(root, item, size) : mediaUrl(item));
  const up = () => setHeld(false);
  return (
    <>
      <button className="swipe-last" aria-label="The last one: hold to see it whole" onPointerDown={() => setHeld(true)} onPointerUp={up} onPointerCancel={up} onPointerLeave={up} onContextMenu={(e) => e.preventDefault()}>
        <img src={src(256)} alt="" draggable={false} />
        <span>Last</span>
      </button>
      {held && (
        <div className="swipe-last-whole">
          <img src={src(1024)} alt="" draggable={false} />
        </div>
      )}
    </>
  );
}

/**
 * What Browse shows, compared a pair at a time: each picture against the one before it. Right says
 * it is better, left worse, up about the same; the answers are kept with the library (lib/stats),
 * and what they add up to shows in a picture's Info. A series kept together is one card, its front
 * picture the one compared.
 */
export function Compare({ tiles, ratings, filter, onClose }: { tiles: { item: MediaItem; members: MediaItem[] }[]; ratings: Record<string, number>; filter: unknown; onClose: () => void }) {
  // As it was when this opened: the deck doesn't change under the finger.
  const [pool] = useState<Entry[]>(() => tiles.map((t) => ({ key: t.item.key, still: still(t.item), item: t.item, n: t.members.length })));
  const [began] = useState(() => Date.now());
  const [order, setOrder] = useState<CompareOrder>(keptOrder);
  const [first] = useState(() => next(pool, [], order, ratings));
  // Every card dealt, in order: the one before a card is what it was compared with.
  const dealt = useRef<SwipeCard[]>([]);
  if (first) dealt.current[0] = first;
  const reorder = () => {
    const to: CompareOrder = order === "learn" ? "browse" : "learn";
    setOrder(to);
    try {
      localStorage.setItem(ORDER_KEY, to);
    } catch {
      /* storage unavailable */
    }
  };
  const say = (id: string, r: 1 | 0 | -1) => {
    const before = dealt.current[dealt.current.findIndex((c) => c.id === id) - 1];
    if (before) stat({ e: "duel", s: began, filter, order, a: id, b: before.id, r });
  };
  const takeBack = () => stat({ e: "duel-undo", s: began });
  if (!first) return null;
  return (
    <SwipeDeck
      title="Compare"
      cards={[first]}
      total={pool.length}
      words={{ yes: "Better", no: "Worse" }}
      up={{ label: "About the same", stamp: "Same", onAnswer: (id) => say(id, 0), onUndo: takeBack }}
      onAnswer={(id, yes) => say(id, yes ? 1 : -1)}
      onUndo={takeBack}
      more={() => {
        const card = next(pool, dealt.current, order, ratings);
        if (card) dealt.current.push(card);
        return card;
      }}
      tools={
        <button className="btn sm ghost swipe-order" aria-pressed={order === "learn"} onClick={reorder} title={order === "learn" ? "Each next picture is the one whose answer tells the most: close calls, and what is known least" : "The pictures come as Browse has them"}>
          {order === "learn" ? <Lightbulb /> : <ListNumbers />} {order === "learn" ? "Learns the most" : "Browse's order"}
        </button>
      }
      aside={(at) => {
        const before = dealt.current[at - 1];
        return before && !dealt.current[at]?.start ? <Last key={before.id} item={before.item} /> : null;
      }}
      done="Your answers are kept with the library. What they add up to shows in each picture's Info."
      onClose={onClose}
    />
  );
}

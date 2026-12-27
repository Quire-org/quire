import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Lightning, Stack, Trash, X } from "@phosphor-icons/react";
import { canThumb, mediaUrl, thumbUrl } from "../lib/api";
import type { MediaItem } from "../lib/types";
import { closeBurst, useBurstPick } from "../burstsStore";
import { useStore } from "../store";
import { SwipeDeck, type SwipeCard } from "./SwipeDeck";

/**
 * Choosing from a burst on a phone or tablet: winner stays. The first shot is the one you have; each
 * next one is set against it: right, it is better (and is the one you have now), left, it isn't, up,
 * keep both. Then what is kept and what goes to the trash shows, each a tap to change, before
 * anything goes (one Undo brings it back).
 */
export function BurstDeck() {
  const burst = useBurstPick((b) => b.burst);
  return burst ? <Deck key={burst.map((i) => i.key).join("|")} burst={burst} /> : null;
}

/** Where the choosing stands: the one you have, and the ones kept besides it. */
type Standing = { best: string; also: string[] };

function Deck({ burst }: { burst: MediaItem[] }) {
  // Every answer's standing, so Undo goes back one; the last is the one now.
  const [steps, setSteps] = useState<Standing[]>([{ best: burst[0].key, also: [] }]);
  const [review, setReview] = useState<Set<string> | null>(null);
  const answered = useRef(0);
  const now = steps[steps.length - 1];
  const byKey = new Map(burst.map((i) => [i.key, i]));
  const cards: SwipeCard[] = burst.map((item, i) =>
    i === 0
      ? {
          id: item.key,
          item,
          start: "Next",
          caption: (
            <>
              <b>
                <Lightning weight="fill" /> A burst of {burst.length}: start with the first
              </b>
              <span className="dim small">Each next shot is set against the one you have: better, not better, or keep both.</span>
            </>
          ),
        }
      : {
          id: item.key,
          item,
          caption: (
            <>
              <b>Better than the one you have?</b>
              <span className="dim small ellipsis">
                {i + 1} of {burst.length} · {item.name}
              </span>
            </>
          ),
        },
  );
  const push = (s: Standing) => setSteps((all) => [...all, s]);
  const back = () => setSteps((all) => (all.length > 1 ? all.slice(0, -1) : all));
  const close = () => {
    // Every shot answered: what is kept and what goes, to look over; else nothing is done.
    if (answered.current >= burst.length - 1) setReview(new Set([now.best, ...now.also]));
    else closeBurst();
  };
  if (review) return <Review burst={burst} keep={review} onChange={setReview} />;
  return (
    <SwipeDeck
      title="Choose from the burst"
      cards={cards}
      words={{ yes: "Better", no: "Not better" }}
      up={{
        label: "Keep both",
        stamp: "Both",
        onAnswer: (id) => {
          answered.current++;
          push({ ...now, also: [...now.also, id] });
        },
        onUndo: () => {
          answered.current--;
          back();
        },
      }}
      onAnswer={(id, yes) => {
        answered.current++;
        push(yes ? { best: id, also: now.also } : now);
      }}
      onUndo={() => {
        answered.current--;
        back();
      }}
      aside={(at) => (at > 0 && byKey.get(now.best) ? <Held key={now.best} item={byKey.get(now.best)!} /> : null)}
      done="Next: what is kept and what goes to the trash, to look over before anything goes."
      onClose={close}
    />
  );
}

/** The one you have, small in a corner: held, it shows whole, so nothing is compared from memory. */
function Held({ item }: { item: MediaItem }) {
  const root = useStore((s) => s.root);
  const [held, setHeld] = useState(false);
  if (!root) return null;
  const src = (size: number) => (canThumb(item) ? thumbUrl(root, item, size) : mediaUrl(item));
  const up = () => setHeld(false);
  return (
    <>
      <button className="swipe-last" aria-label="The one you have: hold to see it whole" onPointerDown={() => setHeld(true)} onPointerUp={up} onPointerCancel={up} onPointerLeave={up} onContextMenu={(e) => e.preventDefault()}>
        <img src={src(256)} alt="" draggable={false} />
        <span>Yours</span>
      </button>
      {held && (
        <div className="swipe-last-whole">
          <img src={src(1024)} alt="" draggable={false} />
        </div>
      )}
    </>
  );
}

/** What is kept (ticked) and what goes to the trash, each a tap to change, before anything goes. */
function Review({ burst, keep, onChange }: { burst: MediaItem[]; keep: Set<string>; onChange: (k: Set<string>) => void }) {
  const root = useStore((s) => s.root);
  const [busy, setBusy] = useState(false);
  const keys = burst.map((i) => i.key);
  const kept = keys.filter((k) => keep.has(k));
  const toggle = (k: string) => {
    const next = new Set(keep);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    onChange(next);
  };
  const done = async () => {
    if (!kept.length || busy) return;
    setBusy(true);
    await useStore.getState().chooseFromBurst(keys, kept);
    closeBurst();
  };
  return createPortal(
    <div className="burst-review" data-layer role="dialog" aria-label="What is kept">
      <header className="burst-review-head">
        <button className="m-icon" aria-label="Close, nothing chosen" onClick={closeBurst}>
          <X />
        </button>
        <b className="grow">
          Keep {kept.length} of {burst.length}
        </b>
      </header>
      <p className="dim small burst-review-say">Ticked ones stay; the rest go to the trash. Tap one to change it.</p>
      <div className="burst-review-grid">
        {burst.map((item) => {
          const on = keep.has(item.key);
          return (
            <button key={item.key} className={`burst-review-shot${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggle(item.key)} aria-label={`${item.name}: ${on ? "kept" : "to the trash"}`}>
              {root && <img src={canThumb(item) ? thumbUrl(root, item, 512) : mediaUrl(item)} alt="" draggable={false} />}
              <span className="series-mini-tick">{on && <Check weight="bold" />}</span>
            </button>
          );
        })}
      </div>
      <footer className="burst-review-foot">
        <button className="btn primary" disabled={!kept.length || busy} onClick={() => void done()}>
          <Check /> {kept.length ? `Keep ${kept.length}` : "Tick one to keep"}
          {kept.length > 0 && kept.length < keys.length && (
            <span>
              {" "}
              · <Trash /> {keys.length - kept.length} to the trash
            </span>
          )}
        </button>
        <span className="row">
          <button
            className="btn ghost"
            onClick={() => {
              useStore.getState().keepBurstAsSeries(keys);
              useStore.getState().toast(`Kept all ${keys.length}, as a series`, "ok");
              closeBurst();
            }}
          >
            <Stack /> Keep all as a series
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              useStore.getState().notABurst(keys);
              closeBurst();
            }}
          >
            Not a burst
          </button>
        </span>
      </footer>
    </div>,
    document.body,
  );
}

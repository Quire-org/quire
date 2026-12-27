import { Lightning } from "@phosphor-icons/react";
import { IS_MOBILE } from "../lib/platform";
import { useStore } from "../store";
import { openBurst, useBurstOf } from "../burstsStore";
import { Mini } from "./Thumb";

/** At most this many of a burst's shots in the strip; the picker shows them all. */
const SHOWN = 8;

/**
 * Sort's word that the picture on show is one shot of a burst: its shots small, and Choose (⇧B),
 * which opens the picker (on a phone or tablet, the swipe deck). Shown in place of the series
 * suggestion, which would offer the same pictures to keep all of.
 */
export function BurstStrip() {
  const root = useStore((s) => s.root);
  const sorting = useStore((s) => s.source.kind === "unsorted" && !s.editMode && !s.hudHidden && !s.slideshow.playing);
  const queue = useStore((s) => s.queue);
  const current = useStore((s) => s.queue[s.index]);
  const burst = useBurstOf(sorting ? current : undefined, queue);
  if (!sorting || !current || !root || !burst) return null;
  const byKey = new Map(queue.map((q) => [q.key, q]));
  const at = burst.indexOf(current.key);
  // The shots around the one on show (it stays in view however long the burst).
  const from = Math.max(0, Math.min(at - Math.floor(SHOWN / 2), burst.length - SHOWN));
  const shown = burst.slice(from, from + SHOWN);
  return (
    <div className="series-strip burst-strip-sort panel" role="region" aria-label="A burst to choose from">
      <span className="series-strip-say">
        <Lightning weight="fill" /> Burst · {at + 1} of {burst.length}
      </span>
      <span className="series-strip-pics">
        {from > 0 && <span className="dim small">+{from}</span>}
        {shown.map((k) => {
          const it = byKey.get(k);
          return it ? (
            <span key={k} className={`series-mini${k === current.key ? " current" : ""}`} title={it.name}>
              <Mini item={it} size={64} />
            </span>
          ) : null;
        })}
        {from + shown.length < burst.length && <span className="dim small">+{burst.length - from - shown.length}</span>}
      </span>
      <button className="btn sm primary" onClick={() => openBurst(burst, "sort")} title="Choose which shots to keep; the rest go to the trash">
        <Lightning /> Choose{!IS_MOBILE && <kbd className="kbd">⇧B</kbd>}
      </button>
    </div>
  );
}

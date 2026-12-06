import { useMemo, useState } from "react";
import { Stack } from "@phosphor-icons/react";
import { Modal } from "./Modal";
import { Thumb } from "./Thumb";
import { useStore } from "../store";
import { useDupes, type IgnoredGroup } from "../dupesStore";
import { seriesIndex } from "../lib/series";
import type { MediaItem } from "../lib/types";

/**
 * The groups said not to be duplicates (Keep all), looked through again: each a series in waiting.
 * Its pictures are ticked to start; the ticked become a series, or the group goes back into
 * Duplicates. A picture moved since is found by its fingerprint.
 */
export function NotDuplicates({ onClose }: { onClose: () => void }) {
  const ignored = useDupes((d) => d.ignored);
  const cache = useDupes((d) => d.cache);
  const items = useStore((s) => s.allItems);
  const groups = useMemo(() => {
    const byKey = new Map(items.map((i) => [i.key, i]));
    const byFp = new Map<string, MediaItem>();
    for (const it of items) {
      const fp = cache[it.key]?.fp;
      if (fp) byFp.set(fp, it);
    }
    return ignored
      .map((g) => {
        const found = new Map<string, MediaItem>();
        for (const k of g.keys) if (byKey.has(k)) found.set(k, byKey.get(k)!);
        for (const fp of g.fps) {
          const it = byFp.get(fp);
          if (it) found.set(it.key, it);
        }
        return { group: g, items: [...found.values()] };
      })
      .filter((g) => g.items.length >= 2);
  }, [ignored, cache, items]);
  return (
    <Modal title="Marked not duplicates" onClose={onClose} wide>
      <div className="not-dupes">
        <p className="dim small">Groups you kept whole in Duplicates. Pictures alike kept on purpose are a series: tick the ones that belong together and make them one.</p>
        {groups.length ? groups.map((g, i) => <NotDupeGroup key={i} group={g.group} items={g.items} />) : <p className="dim">None left whose pictures are still in the library.</p>}
      </div>
    </Modal>
  );
}

function NotDupeGroup({ group, items }: { group: IgnoredGroup; items: MediaItem[] }) {
  const [left, setLeft] = useState<Set<string>>(new Set());
  const series = useStore((s) => s.library?.series);
  const inSeries = useMemo(() => seriesIndex(series), [series]);
  const ticked = items.filter((it) => !left.has(it.key));
  const already = ticked.length > 1 && ticked.every((it) => inSeries.get(it.key) && inSeries.get(it.key) === inSeries.get(ticked[0].key));
  const flip = (key: string) => setLeft((l) => (l.has(key) ? new Set([...l].filter((k) => k !== key)) : new Set([...l, key])));
  return (
    <section className="not-dupe-group">
      <div className="not-dupe-pics">
        {items.map((it) => (
          <div key={it.key} className="not-dupe-pic">
            <Thumb item={it} aspect={1} selected={!left.has(it.key)} onClick={() => flip(it.key)} />
            {inSeries.has(it.key) && <span className="badge accent">SERIES</span>}
          </div>
        ))}
      </div>
      <div className="row">
        <button
          className="btn sm"
          disabled={ticked.length < 2 || already}
          onClick={() => {
            useStore.getState().makeSeries(ticked.map((it) => it.key));
            useStore.getState().toast(`${ticked.length} made a series`, "ok");
          }}
        >
          <Stack /> {already ? "A series already" : `Make a series of the ${ticked.length} ticked`}
        </button>
        <button className="btn sm ghost" onClick={() => useDupes.getState().unignore(group)} title="Back into Duplicates, to be looked at as duplicates again">
          Show again
        </button>
      </div>
    </section>
  );
}

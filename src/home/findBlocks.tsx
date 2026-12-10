import { useContext, useEffect } from "react";
import { useStore } from "../store";
import { BASKET, showWork, useFind, useFindImage, type BasketItem } from "../findStore";
import { usePlugins } from "../plugins/store";
import { sendEvent } from "../plugins/host";
import { PluginIcon } from "../components/PluginButtons";
import type { SharedItem } from "../plugins/types";
import { FitButtons, type FitItem } from "./fit";
import { mayGoOnline, useOnline } from "../lib/online";
import { PlatformRows, type RowGroup } from "./rows";
import { useFinders } from "../plugins/find";
import { PlatformIcon } from "../components/PlatformIcon";
import { BlockCtx, defaultSearches, Go, Quiet, useSharedPanels } from "./blocks";
import type { Block } from "./board";

// The Home's blocks that read Find's store, kept apart so the phone's first load needn't carry that
// store (and the duplicates code it pulls in): blocks.tsx loads this file when one is shown.

/** A saved search run in Find: its platform chosen, then the search. */
export const runSaved = (s: { id: string; pluginId: string }) => {
  useFind.getState().choose(s.pluginId);
  void useFind.getState().openSaved(s.id);
  useStore.getState().openFind();
};

export function FindNewBlock() {
  const root = useStore((s) => s.root);
  const saved = useFind((f) => f.saved);
  const finders = useFinders((f) => f.finders);
  useEffect(() => void useFind.getState().loadBaskets(), [root]);
  const fresh = saved.filter((s) => (s.fresh ?? 0) > 0).sort((a, b) => (b.fresh ?? 0) - (a.fresh ?? 0));
  if (!saved.length) return <Quiet action={<Go label="Find" to={() => useStore.getState().openFind()} />}>No saved searches yet: save one in Find to see what it finds here.</Quiet>;
  if (!fresh.length) return <Quiet action={<Go label="Find" to={() => useStore.getState().openFind()} />}>Nothing new since you last looked.</Quiet>;
  // Each platform under its logo, its searches with what they found.
  const platforms = [...new Set(fresh.map((s) => s.pluginId))];
  return (
    <div className="home-list">
      {platforms.map((pid) => (
        <div key={pid} className="home-list-group">
          <div className="home-list-head small">
            <PlatformIcon pluginId={pid} url={finders[pid]?.icon ?? null} />
            <span className="ellipsis">{finders[pid]?.name ?? pid}</span>
          </div>
          {fresh
            .filter((s) => s.pluginId === pid)
            .map((s) => (
              <button key={s.id} className="home-row" onClick={() => runSaved(s)}>
                <span className="ellipsis grow">{s.name}</span>
                <span className="mono accent-text">
                  {s.fresh}
                  {s.more ? "+" : ""} new
                </span>
              </button>
            ))}
        </div>
      ))}
    </div>
  );
}

/** Find on a platform, at its basket. */
const openBasket = (pluginId: string) => {
  useFind.getState().choose(pluginId);
  useFind.getState().open({ section: BASKET });
  useStore.getState().openFind();
};

function BasketTile({ pluginId, item }: { pluginId: string; item: BasketItem }) {
  const img = useFindImage(pluginId, item.thumb);
  return (
    <button className="home-pic" onClick={() => openBasket(pluginId)} title={item.title}>
      {img.src && <img src={img.src} alt="" loading="lazy" decoding="async" draggable={false} />}
    </button>
  );
}

export function BasketBlock() {
  const maxRows = useContext(BlockCtx)?.maxRows;
  const root = useStore((s) => s.root);
  const baskets = useFind((f) => f.baskets);
  const finders = useFinders((f) => f.finders);
  const online = useOnline();
  useEffect(() => void useFind.getState().loadBaskets(), [root]);
  const groups: RowGroup[] = Object.entries(baskets)
    .filter(([, items]) => items.length)
    .map(([pid, items]) => ({
      id: pid,
      name: finders[pid]?.name ?? pid,
      icon: <PlatformIcon pluginId={pid} url={finders[pid]?.icon ?? null} />,
      count: items.length,
      open: () => openBasket(pid),
      tiles: items.slice(0, 40).map((item) => ({ key: item.id, node: <BasketTile pluginId={pid} item={item} /> })),
      connect: mayGoOnline(pid, online) ? undefined : () => useOnline.getState().connect(pid),
    }));
  if (!groups.length) return <Quiet action={<Go label="Find" to={() => useStore.getState().openFind()} />}>The basket is empty: put works in it in Find to look at them later.</Quiet>;
  return <PlatformRows groups={groups} maxRows={maxRows} />;
}

/** One thing an extension shares: its picture, by address (fetched as the plugin's) or its own. */
function SharedTile({ pluginId, panel, item }: { pluginId: string; panel: string; item: SharedItem }) {
  const img = useFindImage(item.image ? null : pluginId, item.thumb ?? null);
  const src = item.image ?? img.src;
  const open = () => {
    const f = useFinders.getState().finders[pluginId];
    if (item.work && f) void showWork(f.platform, item.work, null);
    else sendEvent(pluginId, "home", { panel, id: item.id });
  };
  return (
    <button className="home-pic" onClick={open} title={item.title}>
      {src && <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />}
    </button>
  );
}

export function SharedBlock({ block }: { block: Block }) {
  const panels = useSharedPanels();
  const panel = block.panel ?? panels[0]?.id;
  const parts = usePlugins((p) => (panel ? p.shared[panel] : undefined));
  const plugins = usePlugins((p) => p.list);
  const finders = useFinders((f) => f.finders);
  const online = useOnline();
  if (!panels.length) return <Quiet>No extension shares anything on the Home yet.</Quiet>;
  if (!parts) return <Quiet>The extensions sharing this panel aren't running.</Quiet>;
  const groups: RowGroup[] = Object.entries(parts)
    .filter(([, part]) => part.items.length)
    .map(([pid, part]) => {
      const info = plugins.find((x) => x.id === pid);
      return {
        id: pid,
        name: info?.manifest?.name ?? pid,
        // A Find platform's logo where the extension is one; else the plugins' own mark.
        icon: finders[pid] ? <PlatformIcon pluginId={pid} url={finders[pid].icon} /> : <PluginIcon />,
        count: part.items.length,
        open: () => sendEvent(pid, "home", { panel, id: null }),
        tiles: part.items.map((item) => ({ key: item.id, node: <SharedTile pluginId={pid} panel={panel!} item={item} /> })),
        // Pictures by address wait for Connect; pictures of its own are here already.
        connect: part.items.some((i) => i.thumb && !i.image) && !mayGoOnline(pid, online) ? () => useOnline.getState().connect(pid) : undefined,
      };
    });
  return groups.length ? <PlatformRows groups={groups} maxRows={block.maxRows} /> : <Quiet>Nothing in it right now.</Quiet>;
}

export function JumpInBlock({ block }: { block: Block }) {
  const root = useStore((s) => s.root);
  const saved = useFind((f) => f.saved);
  const finders = useFinders((f) => f.finders);
  useEffect(() => void useFind.getState().loadBaskets(), [root]);
  const ids = block.searches ?? defaultSearches(saved);
  const items: FitItem[] = ids.flatMap((id) => {
    const s = saved.find((x) => x.id === id);
    return s ? [{ id: s.id, label: s.name, icon: <PlatformIcon pluginId={s.pluginId} url={finders[s.pluginId]?.icon ?? null} />, badge: s.fresh ? `${s.fresh}${s.more ? "+" : ""}` : undefined, go: () => runSaved(s) }] : [];
  });
  if (!saved.length) return <Quiet action={<Go label="Find" to={() => useStore.getState().openFind()} />}>No saved searches yet: save one in Find.</Quiet>;
  // Several searches share a platform's logo: names, shortened if need be, never logos alone.
  return items.length ? <FitButtons items={items} icons={false} /> : <Quiet>Pick its saved searches in Arrange.</Quiet>;
}

/** Find on the platform with the most in its basket, else just Find. */
export function openMostBasket() {
  const most = Object.entries(useFind.getState().baskets).sort((a, b) => b[1].length - a[1].length)[0];
  if (most?.[1].length) openBasket(most[0]);
  else useStore.getState().openFind();
}

/** Find on a platform. */
export function openPlatform(pluginId: string) {
  useFind.getState().choose(pluginId);
  useStore.getState().openFind();
}

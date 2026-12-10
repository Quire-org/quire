import { useEffect, useMemo } from "react";
import { useArtists } from "../artistsStore";
import { filterPictures, NO_FILTER, useFilterData } from "../components/PictureFilters";
import { formatBytes } from "../lib/format";
import { dayOf, useStatsDoc } from "../lib/stats";
import type { MediaItem } from "../lib/types";
import { usePeople } from "../peopleStore";
import { eachOnce, useStore } from "../store";
import { albumKeyOf, useTags } from "../tagsStore";
import { picturesOf } from "../peopleStore";
import { BREAKDOWNS, DEFAULT_NUMBERS, MEASURES, shownOnHome, type Block, type BlockFilter, type StatLine } from "./board";
import { partsOf, slices, topParts, type Part } from "./statsData";
import { useHome } from "./store";

/**
 * The Home's statistics: numbers of the library (a block holds as many as wanted, each of the
 * pictures its own filters choose), and charts of it split up (a pie, bars, or a line over time).
 * Counted from what the library knows; what was viewed, and for how long, from the viewing log
 * (lib/stats), which begins when it was first kept.
 */

/** Everything the Home may count: pictures and videos (the trash left out), in the folders its filter allows. */
function useEverything(): MediaItem[] {
  const all = useStore((s) => s.allItems);
  const trash = useStore((s) => s.library?.trashDir);
  const folders = useHome((h) => h.doc?.folders);
  return useMemo(() => {
    const t = trash ? `${trash.replace(/\/+$/, "")}/` : null;
    return all.filter((i) => (!t || !i.key.startsWith(t)) && (!folders || shownOnHome(i.key, folders)));
  }, [all, trash, folders]);
}

/**
 * What the Home may count among, when some folders are kept off it: the keys of its pictures (album
 * pages too) and of its albums (as tags and artists have them, `album:…`). Null when nothing is kept off.
 */
function useAllowed(): ReadonlySet<string> | null {
  const pool = useEverything();
  const albums = useStore((s) => s.albums);
  const folders = useHome((h) => h.doc?.folders);
  return useMemo(() => {
    // "Only these folders" with none listed allows nothing, so it is not "nothing kept off".
    if (!folders || folders.mode === "all" || (folders.mode === "hide" && !folders.list.length)) return null;
    return new Set([...pool.map((i) => i.key), ...albums.filter((a) => shownOnHome(a.key, folders)).map((a) => albumKeyOf(a.key))]);
  }, [pool, albums, folders]);
}

const narrows = (f: BlockFilter | undefined) => !!f && Object.entries(f).some(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify((NO_FILTER as unknown as Record<string, unknown>)[k]));

/** The pictures and videos some filters choose, as Browse would (album pages left out), or one album's pages. */
function useChosen(filter: BlockFilter | undefined): MediaItem[] {
  const pool = useEverything();
  const data = useFilterData(filter);
  const wants = !!(filter?.tags?.length || filter?.tagsOut?.length || filter?.tagged || filter?.query);
  useEffect(() => {
    if (wants) void useTags.getState().load();
    if (filter?.people?.length) void usePeople.getState().load();
    if (filter?.artists?.length) void useArtists.getState().load();
  }, [wants, filter?.people?.length, filter?.artists?.length]);
  return useMemo(() => {
    if (filter?.gone) return [];
    const base = filter?.album ? pool.filter((i) => i.albumKey === filter.album) : pool.filter((i) => !i.albumKey);
    return filterPictures(base, filter ?? {}, data);
  }, [pool, filter, data]);
}

const lasted = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
};
const stills = (i: MediaItem) => i.kind === "image" || i.kind === "raw";

/* ---------- numbers ---------- */

export function NumbersBlock({ block }: { block: Block }) {
  const lines = block.numbers ?? DEFAULT_NUMBERS;
  return (
    <div className="home-numbers">
      {lines.map((l) => (
        <NumberLine key={l.id} line={l} />
      ))}
    </div>
  );
}

function NumberLine({ line }: { line: StatLine }) {
  const m = MEASURES[line.measure];
  const all = useEverything();
  const chosen = useChosen(line.filter);
  const albums = useStore((s) => s.albums);
  const people = usePeople((p) => p.doc);
  const faces = usePeople((p) => p.faces);
  const tags = useTags((t) => t.data);
  const artists = useArtists((a) => a.doc);
  // With folders kept off the Home, only who and what is in the rest is counted.
  const allowed = useAllowed();
  const folders = useHome((h) => h.doc?.folders);
  const logged = line.measure === "viewed" || line.measure === "read" || line.measure === "time";
  // What was viewed, and for how long, is the viewing statistics' to say (lib/stats).
  const stats = useStatsDoc();
  useEffect(() => {
    if (line.measure === "albums" || line.measure === "read") void (useStore.getState().albumsLoaded || useStore.getState().loadAlbums());
    if (line.measure === "people" || line.measure === "characters") void usePeople.getState().load();
    if (line.measure === "tags") void useTags.getState().load();
    if (line.measure === "artists") void useArtists.getState().load();
  }, [line.measure]);
  const narrowed = narrows(line.filter);
  const [value, whole] = useMemo((): [number | null, number | null] => {
    const log = logged ? stats?.doc : undefined;
    const mine = eachOnce(albums).filter((a) => !folders || shownOnHome(a.key, folders));
    switch (line.measure) {
      case "pictures":
        return [chosen.filter(stills).length, all.filter((i) => stills(i) && !i.albumKey).length];
      case "videos":
        return [chosen.filter((i) => i.kind === "video").length, all.filter((i) => i.kind === "video" && !i.albumKey).length];
      case "size":
        return [chosen.reduce((n, i) => n + i.size, 0), null];
      case "albums":
        return [mine.length, null];
      case "viewed":
        return log ? [chosen.filter((i) => (log.items[i.key]?.[3] ?? 0) > 0).length, chosen.length] : [null, null];
      case "read":
        return log ? [mine.filter((a) => (log.albums[a.key]?.[1] ?? 0) > 0).length, mine.length] : [null, null];
      case "time": {
        if (!log) return [null, null];
        // Over the last week or month: everything looked at then, by the day.
        if (line.period) {
          const days = line.period === "week" ? 7 : 30;
          let ms = 0;
          for (let d = 0; d < days; d++) ms += log.days[dayOf(Date.now() - d * 86_400_000)] ?? 0;
          return [ms, null];
        }
        // In all: of the pictures chosen; nothing chosen, of everything the Home may show (album pages too).
        if (!narrowed && !allowed) return [Object.values(log.days).reduce((n, v) => n + v, 0), null];
        return [(narrowed ? chosen : all).reduce((n, i) => n + (log.items[i.key]?.[5] ?? 0), 0), null];
      }
      case "people":
      case "characters": {
        const kind = line.measure === "people" ? "person" : "character";
        const theirs = allowed && people ? picturesOf(people, faces) : null;
        return [Object.values(people?.people ?? {}).filter((p) => p.kind === kind && (!theirs || (theirs.get(p.id) ?? []).some((k) => allowed!.has(k)))).length, null];
      }
      case "tags":
        return [tags ? new Set(Object.entries(tags.tags).flatMap(([k, ids]) => (!allowed || allowed.has(k) ? ids : []))).size : null, null];
      case "artists":
        return [artists ? (allowed ? new Set(Object.entries(artists.items).flatMap(([k, ids]) => (allowed.has(k) ? ids : []))).size : Object.keys(artists.artists).length) : null, null];
    }
    // The summary is changed in place: its rev says when.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line.measure, line.period, chosen, all, albums, people, faces, tags, artists, allowed, folders, stats?.doc, stats?.rev, logged, narrowed]);
  const share = line.share && m.share && whole !== null;
  const pct = share && value !== null && whole ? (value / whole) * 100 : 0;
  const shown = value === null ? "…" : share ? `${pct >= 10 || pct === 0 ? Math.round(pct) : pct.toFixed(1)}%` : line.measure === "size" ? formatBytes(value) : line.measure === "time" ? lasted(value) : value.toLocaleString("en-GB");
  const caption = line.caption ?? (share ? m.share! : line.measure === "time" && line.period ? `${m.caption}, this ${line.period}` : m.caption);
  return (
    <div className="home-number" title={share && value !== null && whole !== null ? `${value.toLocaleString("en-GB")} of ${whole.toLocaleString("en-GB")}` : undefined}>
      <b>{shown}</b>
      <span className="dim small">{caption}</span>
      {share && (
        <span className="home-number-bar">
          <i style={{ width: `${Math.min(100, pct)}%` }} />
        </span>
      )}
    </div>
  );
}

/* ---------- charts ---------- */

/** Slices more than this can't be told apart; bars past this aren't the biggest any more. */
const SLICES = 8;
const BARS = 30;

/** A statistic with a chart (`block.chart` set). */
export function ChartBlock({ block }: { block: Block }) {
  const chart = block.chart!;
  const kind = BREAKDOWNS[chart.of];
  const items = useChosen(kind.filtered ? block.filter : undefined);
  const ratings = useStore((s) => s.library?.ratings);
  const tags = useTags((t) => t.data);
  const people = usePeople((p) => p.doc);
  const faces = usePeople((p) => p.faces);
  const allowed = useAllowed();
  const artists = useArtists((a) => a.doc);
  const stats = useStatsDoc();
  useEffect(() => {
    if (chart.of === "tags") void useTags.getState().load();
    if (chart.of === "people" || chart.of === "kinds") void usePeople.getState().load();
    if (chart.of === "artists") void useArtists.getState().load();
  }, [chart.of]);
  const narrowed = !!kind.filtered && narrows(block.filter);
  // Tags, people and artists: among the pictures its filters chose, else among all the Home may show.
  const among = useMemo(() => (narrowed ? new Set(items.map((i) => i.key)) : allowed), [narrowed, items, allowed]);
  // The summary is changed in place: its rev says when.
  const parts = useMemo(() => partsOf(chart, { items, among, ratings: ratings ?? {}, tags, people: people ?? null, faces, artists: artists ?? null, days: stats?.doc.days ?? {}, now: Date.now() }), [chart, items, among, ratings, tags, people, faces, artists, stats?.doc, stats?.rev]); // eslint-disable-line react-hooks/exhaustive-deps
  const say = (v: number) => (chart.bytes && kind.sized ? formatBytes(v) : chart.of === "time" ? `${v.toLocaleString("en-GB")} h` : v.toLocaleString("en-GB"));
  // A click goes to what a part is of, in Browse, where Browse can show it.
  const go = (p: Part) => {
    const filter = chart.of === "tags" ? { tags: [p.id!] } : chart.of === "people" ? { people: [p.id!] } : chart.of === "artists" ? { artists: [p.id!] } : chart.of === "ratings" && p.id ? { minRating: Number(p.id) } : null;
    if (!filter || !p.id) return undefined;
    return () => {
      useStore.getState().setBrowseFilters({ ...NO_FILTER, ...filter });
      useStore.getState().openBrowse();
    };
  };
  if (!parts.some((p) => p.value > 0)) return <div className="home-quiet dim small">{chart.of === "time" ? "No time logged yet: it counts from when the viewing statistics began." : "Nothing to count here yet."}</div>;
  if (chart.as === "line") return <Line parts={parts} say={say} />;
  if (chart.as === "pie") return <Pie parts={topParts(parts, SLICES)} say={say} go={go} />;
  return <Bars parts={parts.slice(0, BARS)} say={say} go={go} />;
}

function Pie({ parts, say, go }: { parts: Part[]; say: (v: number) => string; go: (p: Part) => (() => void) | undefined }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  const paths = slices(parts.map((p) => p.value), 50);
  return (
    <div className="home-pie">
      <svg viewBox="0 0 100 100" role="img" aria-label={parts.map((p) => `${p.label}: ${say(p.value)}`).join(", ")}>
        {paths.map((d, i) => (
          <path key={parts[i].label} d={d} className={`stat-c${i % 8}`}>
            <title>{`${parts[i].label}: ${say(parts[i].value)}`}</title>
          </path>
        ))}
      </svg>
      <ul className="home-legend">
        {parts.map((p, i) => {
          const to = go(p);
          const row = (
            <>
              <i className={`stat-c${i % 8}`} />
              <span className="ellipsis grow">{p.label}</span>
              <span className="mono small dim">{say(p.value)}</span>
              <span className="mono small faint home-legend-pct">{Math.round((p.value / total) * 100)}%</span>
            </>
          );
          return <li key={p.label}>{to ? <button onClick={to}>{row}</button> : <span>{row}</span>}</li>;
        })}
      </ul>
    </div>
  );
}

function Bars({ parts, say, go }: { parts: Part[]; say: (v: number) => string; go: (p: Part) => (() => void) | undefined }) {
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <ul className="home-bars">
      {parts.map((p) => {
        const to = go(p);
        const row = (
          <>
            <span className="ellipsis stat-bar-label">{p.label}</span>
            <span className="stat-bar">
              <i style={{ width: `${(p.value / max) * 100}%` }} />
            </span>
            <span className="mono small dim">{say(p.value)}</span>
          </>
        );
        return <li key={p.id ?? p.label}>{to ? <button onClick={to}>{row}</button> : <span>{row}</span>}</li>;
      })}
    </ul>
  );
}

/** Over time: a line with what is under it filled, its highest point and both ends named. */
function Line({ parts, say }: { parts: Part[]; say: (v: number) => string }) {
  const max = Math.max(...parts.map((p) => p.value), 0) || 1;
  const x = (i: number) => (parts.length > 1 ? (i / (parts.length - 1)) * 100 : 50);
  const y = (v: number) => 38 - (v / max) * 36;
  const line = parts.map((p, i) => `${x(i).toFixed(2)},${y(p.value).toFixed(2)}`).join(" ");
  return (
    <div className="home-line">
      <span className="mono small dim">most: {say(max)}</span>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={parts.map((p) => `${p.label}: ${say(p.value)}`).join(", ")}>
        <polygon points={`0,40 ${line} 100,40`} className="home-line-fill" />
        <polyline points={line} className="home-line-stroke" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="row mono small faint">
        <span className="grow">{parts[0]?.label}</span>
        <span>{parts[parts.length - 1]?.label}</span>
      </div>
    </div>
  );
}

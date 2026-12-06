import type { ArtistsDoc } from "../artistsStore";
import { ext } from "../lib/format";
import { dayOf } from "../lib/stats";
import type { FaceView, MediaItem, TagData } from "../lib/types";
import { picturesOf, type PeopleDoc } from "../peopleStore";
import type { StatChart } from "./board";

/**
 * What a chart on the Home shows, worked out: the library split by file type, folder, rating, month,
 * tag, person, artist, kind of person, or the weeks' time spent. Pure: the pictures and the documents
 * go in, the parts come out, each with its name and how big it is.
 */
export interface Part {
  /** What it is, for going there (a tag's or a person's id). */
  id?: string;
  label: string;
  value: number;
}

export interface ChartData {
  /** The pictures and videos the chart is of (its filters applied). */
  items: MediaItem[];
  /**
   * What tags, people and artists are counted among (pictures' keys and albums' `album:` keys): the
   * pictures the chart's filters chose, or all the Home may show when some folders are kept off it;
   * null for everything.
   */
  among: ReadonlySet<string> | null;
  ratings: Record<string, number>;
  tags: TagData | null;
  people: PeopleDoc | null;
  /** Every face found, for where each person's are. */
  faces: FaceView[];
  artists: ArtistsDoc | null;
  /** Day (`yyyymmdd`) → ms on show, from the viewing statistics. */
  days: Record<string, number>;
  now: number;
}

const MONTHS = 24;
const WEEKS = 12;
const DAY = 86_400_000;

const counted = (m: Map<string, number>): Part[] => [...m].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
const add = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/** The parts of a chart, the biggest first (ratings, months and weeks in their own order). */
export function partsOf(chart: StatChart, d: ChartData): Part[] {
  const amount = (i: MediaItem) => (chart.bytes ? i.size : 1);
  const among = d.among;
  switch (chart.of) {
    case "types": {
      const m = new Map<string, number>();
      for (const i of d.items) add(m, ext(i.primary) || "Other", amount(i));
      return counted(m);
    }
    case "folders": {
      const m = new Map<string, number>();
      for (const i of d.items) add(m, i.key.includes("/") ? i.key.slice(0, i.key.indexOf("/")) : "(top)", amount(i));
      return counted(m);
    }
    case "ratings": {
      const n = new Array<number>(11).fill(0);
      for (const i of d.items) n[Math.min(10, Math.max(0, Math.round(d.ratings[i.key] ?? 0)))]++;
      return [...[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((r) => ({ id: String(r), label: String(r), value: n[r] })), { label: "Unrated", value: n[0] }];
    }
    case "added": {
      const at = new Date(d.now);
      const months = Array.from({ length: MONTHS }, (_, k) => new Date(at.getFullYear(), at.getMonth() - (MONTHS - 1 - k), 1));
      const n = new Array<number>(MONTHS).fill(0);
      for (const i of d.items) {
        const m = new Date(i.modified);
        const k = MONTHS - 1 - ((at.getFullYear() - m.getFullYear()) * 12 + at.getMonth() - m.getMonth());
        if (k >= 0 && k < MONTHS) n[k]++;
      }
      return months.map((m, k) => ({ label: m.toLocaleDateString("en-GB", { month: "short", year: "2-digit" }), value: n[k] }));
    }
    case "tags": {
      if (!d.tags) return [];
      const type = chart.tagType ?? d.tags.types[0];
      const m = new Map<string, number>();
      for (const [key, list] of Object.entries(d.tags.tags)) {
        // What carries a tag: pictures and albums (an album as one), of those counted.
        if (!key || (among && !among.has(key))) continue;
        for (const id of list) if (id.startsWith(`${type}/`)) add(m, id);
      }
      return [...m].map(([id, value]) => ({ id, label: id.slice(type.length + 1).replace(/_/g, " "), value })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
    }
    case "people": {
      if (!d.people) return [];
      const theirs = picturesOf(d.people, d.faces);
      return Object.values(d.people.people)
        .filter((p) => !chart.who || p.kind === chart.who)
        .map((p) => ({ id: p.id, label: p.name, value: (theirs.get(p.id) ?? []).filter((k) => !among || among.has(k)).length }))
        .filter((p) => p.value > 0)
        .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
    }
    case "artists": {
      if (!d.artists) return [];
      const m = new Map<string, number>();
      for (const [key, ids] of Object.entries(d.artists.items)) if (!among || among.has(key)) for (const id of ids) add(m, id);
      return [...m].flatMap(([id, value]) => (d.artists!.artists[id] ? [{ id, label: d.artists!.artists[id].name, value }] : [])).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
    }
    case "kinds": {
      // Of the people in what is counted (someone with no picture yet counts where nothing is kept off).
      const theirs = among && d.people ? picturesOf(d.people, d.faces) : null;
      const all = Object.values(d.people?.people ?? {}).filter((p) => !theirs || (theirs.get(p.id) ?? []).some((k) => among!.has(k)));
      return [
        { label: "People", value: all.filter((p) => p.kind === "person").length },
        { label: "Characters", value: all.filter((p) => p.kind === "character").length },
      ];
    }
    case "time": {
      // Hours on show in each of the last weeks (seven days back from today, and so on), the latest last.
      return Array.from({ length: WEEKS }, (_, k) => {
        const back = (WEEKS - 1 - k) * 7;
        let ms = 0;
        for (let day = back; day < back + 7; day++) ms += d.days[dayOf(d.now - day * DAY)] ?? 0;
        return { label: new Date(d.now - (back + 6) * DAY).toLocaleDateString("en-GB", { day: "numeric", month: "short" }), value: Math.round(ms / 36_000) / 100 };
      });
    }
  }
}

/** The biggest `most` parts, the rest as one ("Other"), for a pie: more slices than that can't be told apart. */
export function topParts(parts: Part[], most: number): Part[] {
  const shown = parts.filter((p) => p.value > 0);
  if (shown.length <= most) return shown;
  const rest = shown.slice(most - 1).reduce((n, p) => n + p.value, 0);
  return [...shown.slice(0, most - 1), { label: "Other", value: rest }];
}

/** A pie's slices as SVG paths, in a circle of radius `r` around (`r`, `r`), from the top, clockwise. */
export function slices(values: number[], r: number): string[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return values.map(() => "");
  let at = 0;
  return values.map((v) => {
    const from = at;
    at += v / total;
    // One part alone is the whole circle: an arc from a point to itself draws nothing.
    if (v === total) return `M ${r} 0 A ${r} ${r} 0 1 1 ${r} ${2 * r} A ${r} ${r} 0 1 1 ${r} 0 Z`;
    const p = (f: number) => `${(r + r * Math.sin(2 * Math.PI * f)).toFixed(3)} ${(r - r * Math.cos(2 * Math.PI * f)).toFixed(3)}`;
    return `M ${r} ${r} L ${p(from)} A ${r} ${r} 0 ${at - from > 0.5 ? 1 : 0} 1 ${p(at)} Z`;
  });
}

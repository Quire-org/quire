import { api } from "./api";
import type { Gate } from "./jobs";
import { PART, partOf, planParts } from "./filing";
import { useStore } from "../store";
import type { MediaItem } from "./types";

/**
 * Pictures into a folder (`byDay`: a day's, in parts of 1000), each moved as a whole with its other
 * files and told to `onEach`. What moved is followed (ratings, tags and the rest), a move failing
 * halfway too. What went where, by path, and the pictures' new keys.
 */
export async function fileInto(root: string, items: MediaItem[], base: string, byDay: boolean, gate: Gate, onEach: (item: MediaItem) => void): Promise<{ moved: [string, string][]; keys: string[] }> {
  // What the day's folder and its parts hold now: parts fill in order, so up to the first with room.
  const have: number[] = [];
  if (byDay) for (let k = 1; !have.length || have[have.length - 1] >= PART; k++) have.push(await api.listDir(root, partOf(base, k)).then((es) => es.filter((e) => !e.isDir).length, () => 0));
  const plan = byDay
    ? planParts(
        items.map((i) => i.primary),
        base,
        (f) => {
          const m = /, part (\d+)$/.exec(f);
          return have[m ? Number(m[1]) - 1 : 0] ?? 0;
        },
      )
    : [];
  // A picture's other files (its RAW, its Live Photo's video) go with it: planned by the picture.
  const destOf = new Map(plan.map((p) => [p.src, p.dest]));
  const moved: [string, string][] = [];
  const keys: string[] = [];
  try {
    for (const it of items) {
      if (!(await gate.pass()) || useStore.getState().root !== root) break;
      const res = await api.moveItem(root, it, destOf.get(it.primary) ?? base);
      moved.push(...res.moved);
      keys.push(res.item.key);
      onEach(it);
    }
  } finally {
    // Another library opened meanwhile: this one finds them where they are when it opens again.
    if (moved.length && useStore.getState().root === root) useStore.getState().relocatePaths(moved);
  }
  return { moved, keys };
}

import { fold } from "./names";

/**
 * The tag Enter takes in a tag picker: the one named exactly what was typed (the whole id, else its
 * name inside a folder, `prefer`'s first), looked for in the WHOLE list, not the few shown; null when
 * nothing is named that.
 */
export function exactTag(list: string[], typed: string, prefer?: string): string | null {
  const q = fold(typed);
  if (!q) return null;
  const whole = list.find((id) => fold(id) === q);
  if (whole) return whole;
  const named = list.filter((id) => fold(id).endsWith(`/${q}`));
  return (prefer && named.find((id) => id.startsWith(`${prefer}/`))) || named[0] || null;
}

/** What Enter picks: the exact match, else the first of those shown. */
export function enterPicks(list: string[], shown: string[], typed: string): string | null {
  return exactTag(list, typed) ?? shown[0] ?? null;
}

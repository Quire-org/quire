/**
 * The moon as it is tonight, for Midnight's sky: its phase worked out from the date (no lookup, no
 * network), drawn as a small picture the theme's stylesheet hangs in the sky (`--moon` by night,
 * `--moon-day`, paler, by day). Lit from the right while it grows and from the left as it wanes,
 * as it is seen north of the equator.
 */

/** A new moon (6 January 2000, 18:14 UTC), and the days from one to the next, on average. */
const NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);
const MONTH = 29.530588853;

/** Where the moon is in its month: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter. Right to a few hours. */
export function moonPhase(at = Date.now()): number {
  const months = (at - NEW_MOON) / 86_400_000 / MONTH;
  return months - Math.floor(months);
}

/** The lit part of a disc of radius 40 around (50, 50), for a phase: the edge on one side, and the line between light and dark, which is half an ellipse. */
export function moonLit(phase: number): { path: string; waning: boolean } {
  const k = Math.cos(2 * Math.PI * phase);
  // A crescent's inner line bows toward the lit edge; past the quarter it bows away, to the full disc.
  const rx = (40 * Math.abs(k)).toFixed(2);
  return { path: `M50 10A40 40 0 0 1 50 90A${rx} 40 0 0 ${k > 0 ? 0 : 1} 50 10Z`, waning: phase > 0.5 };
}

/** The moon's picture: a glow as bright as it is full, its dark side faintly, the lit part with its seas. */
export function moonSvg(phase: number, day = false): string {
  const { path, waning } = moonLit(phase);
  const full = (1 - Math.cos(2 * Math.PI * phase)) / 2;
  const turn = waning ? ` transform="translate(100 0) scale(-1 1)"` : "";
  const lit = day ? "#ffffff" : "#eef3ff";
  const glow = day ? "" : `<circle cx="50" cy="50" r="50" fill="url(#g)" opacity="${(0.25 + 0.6 * full).toFixed(2)}"/>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<defs><radialGradient id="g"><stop offset=".72" stop-color="#9fc6ff" stop-opacity=".5"/><stop offset="1" stop-color="#9fc6ff" stop-opacity="0"/></radialGradient>` +
    `<clipPath id="l"><path d="${path}"/></clipPath></defs>` +
    glow +
    `<circle cx="50" cy="50" r="40" fill="${day ? "#8fa6c8" : "#1a2742"}" opacity="${day ? 0.12 : 0.6}"/>` +
    `<g${turn} opacity="${day ? 0.6 : 1}"><path d="${path}" fill="${lit}"/>` +
    `<g clip-path="url(#l)" fill="${day ? "#c5d2e6" : "#c3cfe6"}" opacity=".75"><ellipse cx="38" cy="36" rx="10" ry="7"/><circle cx="60" cy="44" r="6"/><ellipse cx="45" cy="64" rx="9" ry="6"/><circle cx="66" cy="68" r="3.5"/></g></g>` +
    `</svg>`
  );
}

const asUrl = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

/** Tonight's moon hung in the sky (and again each hour: it changes slowly). */
export function showMoon() {
  const hang = () => {
    const phase = moonPhase();
    document.documentElement.style.setProperty("--moon", asUrl(moonSvg(phase)));
    document.documentElement.style.setProperty("--moon-day", asUrl(moonSvg(phase, true)));
  };
  hang();
  setInterval(hang, 3_600_000);
}

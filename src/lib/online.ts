import { create } from "zustand";
import { keptByApp, keptWith, settingChanged } from "./settingsHome";

/**
 * Asking before going online: with it on, nothing an extension fetches (Find's searches, works and
 * pictures, artists' pages, the basket's pictures, saved searches checked, an extension's own
 * requests) goes out until the reader says Connect, for every platform at once or each on its own.
 * For a reader on mobile data or a public Wi-Fi. A setting like the others: the open library's, or
 * the app's own on this computer (see settingsHome); a connection lasts until the app closes, or
 * until Disconnect.
 */
interface OnlineSettings {
  ask: boolean;
  /** Connect each platform on its own, rather than all at once. */
  each: boolean;
  /** A connection stays (across launches) until Disconnect, rather than until the app closes. */
  keep: boolean;
}

interface Connected {
  all: boolean;
  /** Platforms (their plugins' ids) connected one by one. */
  platforms: string[];
}

const SETTINGS_KEY = "quire.online";
const KEPT_KEY = "quire.online.connected";
/** The libraries a connection was kept for on this computer: a library's own file can't say it was. */
const KEPT_FOR_KEY = "quire.online.keptFor";
const NONE: Connected = { all: false, platforms: [] };

function keptFor(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEPT_FOR_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

/** Whether a connection kept in this library's file was kept for it here, and so may stand. */
export const connectionKeptFor = (root: string | null) => !!root && keptFor().includes(root);

/** Noted when a library is made to keep a connection here, and forgotten when it is ended. */
function noteKept(on: boolean) {
  const root = keptWith();
  if (!root) return;
  const rest = keptFor().filter((r) => r !== root);
  try {
    localStorage.setItem(KEPT_FOR_KEY, JSON.stringify(on ? [...rest, root] : rest));
  } catch {
    /* storage off: a connection kept in a library then waits for Connect */
  }
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...(JSON.parse(raw) as T) } : fallback;
  } catch {
    return fallback;
  }
}
/** Written on this computer when it is the app's own that changed, not an open library's. */
function write(key: string, value: unknown) {
  if (!keptByApp()) return;
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage off: it lasts this run */
  }
}

interface OnlineState {
  settings: OnlineSettings;
  connected: Connected;
  set(patch: Partial<OnlineSettings>): void;
  /** Settings shown (a library's as it opens, the app's as it closes), and what they kept connected (when connections are kept). */
  take(settings: OnlineSettings, connected?: Connected): void;
  /** Connected: a platform (when each is asked for on its own), or all. */
  connect(pluginId?: string): void;
  disconnect(): void;
  /** A platform removed: no longer connected. */
  forget(pluginId: string): void;
}

const initial = read<OnlineSettings>(SETTINGS_KEY, { ask: false, each: false, keep: false });

export const useOnline = create<OnlineState>((set, get) => ({
  settings: initial,
  connected: initial.keep ? read<Connected>(KEPT_KEY, NONE) : NONE,
  set(patch) {
    const settings = { ...get().settings, ...patch };
    write(SETTINGS_KEY, settings);
    write(KEPT_KEY, settings.keep ? get().connected : null);
    set({ settings });
    // Whether connections are kept is where the connection goes with it; the other fields go alone.
    if (patch.keep === undefined) settingChanged({ online: settings });
    else {
      noteKept(settings.keep);
      settingChanged({ online: settings, connected: settings.keep ? get().connected : undefined });
    }
  },
  take(settings, kept) {
    // A connection kept with the settings shown before is not this one's; one made without keeping lasts the run.
    set({ settings, connected: settings.keep ? (kept ?? NONE) : get().settings.keep ? NONE : get().connected });
  },
  connect(pluginId) {
    const c = get().connected;
    const connected = get().settings.each && pluginId ? { ...c, platforms: [...new Set([...c.platforms, pluginId])] } : { ...c, all: true };
    if (get().settings.keep) write(KEPT_KEY, connected), noteKept(true), settingChanged({ online: get().settings, connected });
    set({ connected });
  },
  disconnect() {
    write(KEPT_KEY, null);
    set({ connected: NONE });
    noteKept(false);
    // "None" is recorded, not "unset": unset would show the app's kept connection again.
    settingChanged(get().settings.keep ? { online: get().settings, connected: NONE } : { connected: undefined });
  },
  forget(pluginId) {
    const c = get().connected;
    if (!c.platforms.includes(pluginId)) return;
    const connected = { ...c, platforms: c.platforms.filter((p) => p !== pluginId) };
    if (get().settings.keep) write(KEPT_KEY, connected), settingChanged({ online: get().settings, connected });
    set({ connected });
  },
}));

/** Whether an extension (a platform) may go online now. */
export function mayGoOnline(pluginId: string | null, s: Pick<OnlineState, "settings" | "connected"> = useOnline.getState()): boolean {
  if (!s.settings.ask || s.connected.all) return true;
  return !!pluginId && s.settings.each && s.connected.platforms.includes(pluginId);
}

/** The same, kept up to date for a screen. */
export const useMayGoOnline = (pluginId: string | null) => useOnline((s) => mayGoOnline(pluginId, s));

/** What a refused request says. */
export const NOT_CONNECTED = "not connected: Quire asks before going online (Settings → Going online)";

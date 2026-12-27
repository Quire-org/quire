/**
 * A library's settings and the app's own. A library keeps the settings set while it was open (in its
 * `.quire.json`, inside a vault when it is one), so whichever copy of the app opens it has them: the
 * released app and a dev build keep storage of their own, as two computers do. While it is open
 * those win. What it has never had set shows as the app's own, which are kept on this computer, show
 * while no library is open, and are changed in Settings from the start card. A library told to
 * follow the app uses the app's for everything, and what is changed in it changes them; its own stay
 * put aside. Where a change is kept is `settingsHome`'s to say; every setting's setter asks it.
 */
import { useStore } from "../store";
import { appSettings, changesGoTo, libraryIs, quietly, showing } from "./settingsHome";
import { themes } from "../themes";
import { connectionKeptFor, useOnline } from "./online";
import { useSounds } from "./sounds";
import { useUpdates } from "./updates";
import type { LibrarySettings, ShownSettings } from "./types";

/** The settings as they stand in the stores. */
function settingsNow(): ShownSettings {
  const s = useStore.getState();
  const { menus, sorting, volume } = useSounds.getState();
  const online = useOnline.getState();
  return {
    theme: s.theme,
    mode: s.themeMode,
    sounds: { menus, sorting, volume },
    slideshow: { interval: s.slideshow.interval, hideUi: s.slideshow.hideUi },
    pageTurns: s.pageTurns,
    seriesTogether: s.seriesTogether,
    burstGap: s.burstGap,
    boardPictures: s.boardPictures,
    boardFix: s.boardFix,
    fit: s.fitMode,
    online: online.settings,
    connected: online.settings.keep ? online.connected : undefined,
    updates: { auto: useUpdates.getState().auto },
  };
}

/** The app's own: read off the stores the first time, which is before any library's were shown. */
const theApps = () => appSettings(settingsNow);

/** What shows in a library: its own where it has one, the app's for the rest (for all, when it follows the app). */
function shownIn(own: LibrarySettings, app: ShownSettings): ShownSettings {
  if (own.follow) return app;
  const { sounds, slideshow, online, ...whole } = own;
  // Field by field: what the library set over the app's, and the app's for the rest (the app's own are all whole).
  const shown: ShownSettings = { ...app };
  for (const k of Object.keys(app) as (keyof typeof whole)[]) if (whole[k] !== undefined) Object.assign(shown, { [k]: whole[k] });
  if (sounds) shown.sounds = { ...app.sounds!, ...sounds };
  if (slideshow) shown.slideshow = { ...app.slideshow!, ...slideshow };
  // A library's file can tighten asking, never loosen it.
  if (online) shown.online = { ...app.online!, ...online, ask: !!app.online?.ask || !!online.ask };
  // What is connected belongs to the asking it was kept under, and stands only if this computer kept it for the library.
  if (own.online || own.connected) shown.connected = connectionKeptFor(useStore.getState().root) ? own.connected : undefined;
  if (!themes.some((t) => t.id === shown.theme)) shown.theme = app.theme;
  return shown;
}

/** Settings put into the stores, as shown: nothing is kept by it. */
function show(v: ShownSettings) {
  quietly(() => {
    const s = useStore.getState();
    if (v.theme && v.theme !== s.theme) s.setTheme(v.theme);
    if (v.mode && v.mode !== useStore.getState().themeMode) s.setThemeMode(v.mode);
    if (v.sounds) useSounds.getState().set(v.sounds);
    if (v.slideshow) {
      s.setSlideshowInterval(v.slideshow.interval);
      s.setSlideshowHideUi(v.slideshow.hideUi);
    }
    if (v.pageTurns !== undefined && v.pageTurns !== s.pageTurns) s.setPageTurns(v.pageTurns);
    if (v.seriesTogether !== undefined && v.seriesTogether !== s.seriesTogether) s.setSeriesTogether(v.seriesTogether);
    if (v.burstGap !== undefined && v.burstGap !== s.burstGap) s.setBurstGap(v.burstGap);
    if (v.boardPictures && v.boardPictures !== s.boardPictures) s.setBoardPictures(v.boardPictures);
    if (v.boardFix !== undefined && JSON.stringify(v.boardFix) !== JSON.stringify(s.boardFix)) s.setBoardFix(v.boardFix);
    if (v.fit && v.fit !== s.fitMode) s.setFitMode(v.fit);
    if (v.online) useOnline.getState().take(v.online, v.connected);
    if (v.updates) useUpdates.getState().setAuto(v.updates.auto);
  });
}

/** Updates are looked for once a run, when the first library that asks for it opens. */
let looked = false;

/** A library opened: its own settings show, the app's for those it never had set, and a change from here on is kept with it. */
export function adoptSettings() {
  const library = useStore.getState().library;
  if (!library) return;
  const app = theApps();
  const own = library.settings ?? {};
  const shown = shownIn(own, app);
  libraryIs(useStore.getState().root);
  showing(shown, own.follow ? {} : own);
  show(shown);
  changesGoTo(own.follow ? "app" : "library");
  if (!looked && useUpdates.getState().auto) {
    looked = true;
    setTimeout(() => void useUpdates.getState().check(true), 5000);
  }
}

/** The library closed: the app's own show again, and are what a change is kept in. */
export function leaveSettings() {
  // Another one opened meanwhile: its settings stand.
  if (useStore.getState().library) return;
  libraryIs(null);
  show(theApps());
  changesGoTo("app");
}

/** The open library told to use the app's settings (and change them), or its own again. */
export function followApp(on: boolean) {
  const s = useStore.getState();
  if (!s.library) return;
  s.keepSettings({ follow: on || undefined });
  adoptSettings();
}

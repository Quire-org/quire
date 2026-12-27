import { lazy, Suspense, useEffect, useRef } from "react";
import { IconContext } from "@phosphor-icons/react";
import { ActivityScreen } from "../components/Activity";
import { ConfirmHost } from "../components/Confirm";
import { FolderBrowserHost } from "../components/FolderBrowser";
import { PluginHost } from "../components/PluginHost";
import { ScreenGuard } from "../components/ScreenGuard";
import { Toasts } from "../components/Toasts";
import { SCREENS } from "../components/TopNav";
import { api } from "../lib/api";
import { dialogOpen, isTypingTarget } from "../lib/hotkeys";
import { useShell } from "../lib/platform";
import { Home } from "../screens/Home";
import { VaultUnlock } from "../screens/VaultUnlock";
import { useStore, type Screen } from "../store";
import { themes } from "../themes";
import { MobileBrowse } from "./Browse";
import { useLock, watchApp } from "./lifecycle";
import { MobileLock } from "./Lock";
import { Sidebar } from "./Sidebar";
import { ThumbBar } from "./ThumbBar";
import { MobileViewer } from "./Viewer";
import { MobileWelcome } from "./Welcome";

// What isn't on the first screen is read when it is first opened, so the app is there sooner.
const Find = lazy(() => import("../screens/Find").then((m) => ({ default: m.Find })));
const Settings = lazy(() => import("../screens/Settings").then((m) => ({ default: m.Settings })));
const ImportDialog = lazy(() => import("../components/ImportDialog").then((m) => ({ default: m.ImportDialog })));
const InfoPanel = lazy(() => import("../components/InfoPanel").then((m) => ({ default: m.InfoPanel })));
const MobileAlbums = lazy(() => import("./Albums").then((m) => ({ default: m.MobileAlbums })));
const MobileTags = lazy(() => import("./Tags").then((m) => ({ default: m.MobileTags })));
const MobilePeople = lazy(() => import("./People").then((m) => ({ default: m.MobilePeople })));
const MobileArtists = lazy(() => import("./Artists").then((m) => ({ default: m.MobileArtists })));
// The dialogs of Find, series and plugins come with their stores, which the first screen has no use for.
const KeepDialog = lazy(() => import("../components/KeepDialog").then((m) => ({ default: m.KeepDialog })));
const FindSourceDialog = lazy(() => import("../components/FindSourceDialog").then((m) => ({ default: m.FindSourceDialog })));
const SeriesAddDialog = lazy(() => import("../components/SeriesAdd").then((m) => ({ default: m.SeriesAddDialog })));
const BurstDeck = lazy(() => import("./BurstDeck").then((m) => ({ default: m.BurstDeck })));
const FindLogin = lazy(() => import("../components/FindLogin").then((m) => ({ default: m.FindLogin })));
const MobileScrapbook = lazy(() => import("./Scrapbook").then((m) => ({ default: m.MobileScrapbook })));

let startupHandled = false;

/** The screens a phone or tablet has; a way to any other (a person's name in Info, say) stays where it is. */
const HERE = new Set<Screen>(["welcome", "home", "viewer", "browse", "albums", "tags", "people", "artists", "scrapbook", "find", "activity"]);
/** The screens a picture opened from one lies over: still there, as they were, behind it. */
const UNDER = new Set<Screen>(["browse", "albums", "tags", "people", "artists"]);

/** The library last open, its folder opened again (or, on the simulator, the one given by QUIRE_ROOT). */
async function reopen() {
  const restored = await api.iosRestoreFolder().catch(() => null);
  const root = restored ?? (await api.initialRoot(useStore.getState().recentRoots[0]).catch(() => null));
  if (root) void useStore.getState().openRoot(root);
}

/** The app on a phone or tablet: the same library and stores, its screens made for touch. */
export default function MobileApp() {
  const screen = useStore((s) => s.screen);
  const source = useStore((s) => s.source);
  const hudHidden = useStore((s) => s.hudHidden);
  const viewerBack = useStore((s) => s.viewerBack);
  const pendingRoot = useStore((s) => s.pendingRoot);
  const importOpen = useStore((s) => s.importOpen);
  const settings = useStore((s) => s.settingsOpen || s.trashOpen || s.vaultOpen || s.pluginsOpen);
  const theme = useStore((s) => s.theme);
  const locked = useLock((l) => l.locked);
  const iconWeight = themes.find((t) => t.id === theme)?.iconWeight ?? "regular";

  useEffect(() => watchApp(), []);
  useEffect(() => {
    if (startupHandled) return;
    startupHandled = true;
    void reopen();
  }, []);
  const lastHere = useRef<Screen>("welcome");
  useEffect(() => {
    if (HERE.has(screen)) lastHere.current = screen;
    else {
      useStore.setState({ screen: lastHere.current });
      useStore.getState().toast("That one is on your computer", "warn");
    }
  }, [screen]);
  // A keyboard on a tablet: the Mac's keys for its screens (B, A, L, P, W, K; ⇧H the Home; ⌘, Settings).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.repeat || isTypingTarget(e.target) || dialogOpen() || useLock.getState().locked || document.querySelector(".swipe-deck")) return;
      const st = useStore.getState();
      if (st.screen === "welcome") return;
      const key = e.key.toLowerCase();
      const to = e.shiftKey || e.metaKey ? undefined : (Object.keys(SCREENS) as Screen[]).find((s) => HERE.has(s) && SCREENS[s]!.key?.toLowerCase() === key);
      if (e.metaKey && key === ",") st.set({ settingsOpen: true });
      else if (e.metaKey) return;
      else if (key === "h" && e.shiftKey) st.openHome();
      else if (to) SCREENS[to]!.go();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Find's side panel is folded away until asked for, and folds away again as a section is picked.
  const shell = useShell();
  useEffect(() => {
    if (shell === "phone") useStore.setState({ sideCollapsed: true });
  }, [shell]);
  const onFind = screen === "find";
  useEffect(() => {
    if (shell !== "phone" || !onFind) return;
    let off: (() => void) | undefined;
    let gone = false;
    // Find's store is read when Find is first on the screen, not at the start.
    void import("../findStore").then(({ useFind }) => {
      if (gone) return;
      off = useFind.subscribe((f, prev) => {
        if (f.view !== prev.view) useStore.setState({ sideCollapsed: true });
      });
    });
    return () => {
      gone = true;
      off?.();
    };
  }, [shell, onFind]);

  // Pictures opened from a list come back to that list; the bars give the picture the screen.
  const viewing = screen === "viewer" && (source.kind !== "unsorted" || hudHidden);
  // A picture opened from a list lies over it: the list is still there, as it was, behind it as it is pulled away.
  const under = screen === "viewer" && source.kind !== "unsorted" && UNDER.has(viewerBack) ? viewerBack : null;
  const shown = under ?? screen;
  const tablet = shell === "tablet";
  // A tablet's sidebar stays beside a picture opened from a list; a phone's bar makes way for the picture's own.
  const showNav = screen !== "welcome" && (!viewing || (tablet && !!under));

  return (
    <IconContext.Provider value={{ weight: iconWeight, size: 20, className: "ico" }}>
      <div className={`m-app ${shell ?? "phone"}`}>
        {showNav && tablet && <Sidebar current={shown} />}
        <main className="m-main">
          <ScreenGuard key={shown} screen={shown}>
            <Suspense fallback={null}>
              {shown === "welcome" && <MobileWelcome />}
              {shown === "home" && <Home />}
              {shown === "viewer" && <MobileViewer />}
              {shown === "browse" && <MobileBrowse />}
              {shown === "albums" && <MobileAlbums />}
              {shown === "tags" && <MobileTags />}
              {shown === "people" && <MobilePeople />}
              {shown === "artists" && <MobileArtists />}
              {shown === "scrapbook" && <MobileScrapbook />}
              {shown === "find" && <Find />}
              {shown === "activity" && <ActivityScreen />}
              {under && <MobileViewer over />}
            </Suspense>
          </ScreenGuard>
        </main>
        {showNav && !tablet && <ThumbBar current={shown} />}
      </div>
      <ConfirmHost />
      <FolderBrowserHost />
      <PluginHost />
      <Suspense fallback={null}>
        <KeepDialog />
        <FindSourceDialog />
        <SeriesAddDialog />
        <BurstDeck />
        <FindLogin />
        <InfoPanel />
        {settings && <Settings />}
        {importOpen && <ImportDialog />}
      </Suspense>
      {pendingRoot && <VaultUnlock />}
      <Toasts />
      {locked && <MobileLock />}
    </IconContext.Provider>
  );
}

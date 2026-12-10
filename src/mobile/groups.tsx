import { useEffect, useState, type ReactNode } from "react";
import { House, MagnifyingGlass, Pulse } from "@phosphor-icons/react";
import { PlatformIcon } from "../components/PlatformIcon";
import { GROUPS, SCREENS } from "../components/TopNav";
import { useFinders } from "../plugins/find";
import { useStore, type Screen } from "../store";

/** A place to go: a screen, or one of Find's platforms. */
export type Place = { id: string; label: string; icon: ReactNode; on: boolean; go: () => void; key?: string };

/** The screens a phone or tablet has, in the Mac's groups; the Home leads Library, as the Mac's brand leads its bar. */
const ON_MOBILE = new Set<Screen>(["viewer", "browse", "albums", "tags", "people", "artists", "scrapbook"]);

const HOME = { label: "Home", icon: <House />, go: () => useStore.getState().openHome() };

/**
 * The platform Find shows now. Find's store is read when it is first needed, not at start: it brings
 * Find and the duplicates code with it, which the phone's first screen has no use for.
 */
function usePlatformOn(): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let off = () => {};
    void import("../findStore").then(({ useFind }) => {
      if (!live) return;
      setId(useFind.getState().pluginId);
      off = useFind.subscribe((f) => setId(f.pluginId));
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  return id;
}

/** Every group and its places, with the one on screen marked; Find lists each platform when there are any. */
export function usePlaces(current: Screen): { name: string; places: Place[] }[] {
  const finders = useFinders((f) => f.finders);
  const platformOn = usePlatformOn();
  const platforms = Object.values(finders);
  return GROUPS.map((g) => {
    if (g.name === "Find" && platforms.length)
      return {
        name: g.name,
        places: platforms.map((p) => ({
          id: `find:${p.pluginId}`,
          label: p.name,
          icon: <PlatformIcon pluginId={p.pluginId} url={p.icon} />,
          on: current === "find" && platformOn === p.pluginId,
          go: () =>
            void import("../findStore").then(({ useFind }) => {
              useFind.getState().choose(p.pluginId);
              useStore.getState().openFind();
            }),
        })),
      };
    const screens = g.screens.filter((s) => ON_MOBILE.has(s) || s === "find");
    // A screen's key, for a tablet with a keyboard (Sort's on a computer is Esc, which here closes things).
    const places: Place[] = screens.map((s) => ({ id: s, label: SCREENS[s]!.label, icon: SCREENS[s]!.icon, on: current === s, go: SCREENS[s]!.go, key: SCREENS[s]!.key?.length === 1 ? SCREENS[s]!.key : undefined }));
    if (g.name === "Library") places.unshift({ id: "home", ...HOME, on: current === "home", key: "⇧H" });
    return { name: g.name, places };
  });
}

/** Where you are, as a name and an icon: the screen, or on Find the platform shown. */
export function useHere(current: Screen): { label: string; icon: ReactNode } {
  const finders = useFinders((f) => f.finders);
  const platformOn = usePlatformOn();
  if (current === "home") return HOME;
  if (current === "find") {
    const p = platformOn ? finders[platformOn] : Object.values(finders)[0];
    return p ? { label: p.name, icon: <PlatformIcon pluginId={p.pluginId} url={p.icon} /> } : { label: "Find", icon: <MagnifyingGlass /> };
  }
  if (current === "activity") return { label: "Activity", icon: <Pulse /> };
  return { label: SCREENS[current]?.label ?? "", icon: SCREENS[current]?.icon };
}

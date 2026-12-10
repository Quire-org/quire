import type { ReactNode } from "react";
import { List } from "@phosphor-icons/react";
import { useShell } from "../lib/platform";
import { useFinders } from "../plugins/find";
import { useStore, type Screen } from "../store";
import { useHere } from "./groups";
import { BarActions } from "./ThumbBar";

/**
 * A screen's head on a phone or tablet. On a tablet, a row with where you are and the screen's own buttons
 * (the sidebar has the rest); on a phone, the buttons go into the bar at the foot and only what a screen
 * lays out up here (Home's arranging) stays.
 */
export function MobileTop({ current, children, bar }: { current: Screen; children?: ReactNode; bar?: ReactNode }) {
  const here = useHere(current);
  const shell = useShell();
  // Find's sections, once there is a platform to have some.
  const platforms = useFinders((f) => Object.keys(f.finders).length > 0);
  const sections = current === "find" && platforms && (
    <button className="m-icon" aria-label="Find's sections" onClick={() => useStore.setState((s) => ({ sideCollapsed: !s.sideCollapsed }))}>
      <List />
    </button>
  );
  if (shell === "phone")
    return (
      <header className="m-top thin">
        {bar && <div className="m-top-bar">{bar}</div>}
        {(sections || children) && (
          <BarActions>
            {sections}
            {children}
          </BarActions>
        )}
      </header>
    );
  return (
    <header className="m-top">
      <div className="m-top-row">
        {sections}
        <h1 className="m-title">{here.label}</h1>
        <span className="grow" />
        {children}
      </div>
      {bar && <div className="m-top-bar">{bar}</div>}
    </header>
  );
}

import { useState } from "react";
import { GearSix, SidebarSimple } from "@phosphor-icons/react";
import { ActivityButton } from "../components/Activity";
import { QuireMark } from "../components/QuireMark";
import { FOLD_BELOW, useWindowWidth } from "../lib/platform";
import { useStore, type Screen } from "../store";
import { usePlaces } from "./groups";

const FOLDED = "quire.mobile.sideFolded";

function folded() {
  try {
    return localStorage.getItem(FOLDED) === "1";
  } catch {
    return false;
  }
}

/**
 * A tablet's screens down its side, in the Mac's groups, folding to their icons; Activity and Settings
 * at its foot. In a window too narrow for the names (Split View) it is folded whatever was chosen.
 */
export function Sidebar({ current }: { current: Screen }) {
  const [chosen, setFold] = useState(folded);
  const narrow = useWindowWidth() < FOLD_BELOW;
  const fold = chosen || narrow;
  const groups = usePlaces(current);
  const toggle = () => {
    setFold(!chosen);
    try {
      localStorage.setItem(FOLDED, chosen ? "0" : "1");
    } catch {
      // A sidebar that forgets is no harm.
    }
  };
  return (
    <nav className={`m-side ${fold ? "folded" : ""}`} aria-label="Screens">
      <div className="m-side-head">
        {!fold && <QuireMark className="m-side-mark" />}
        <button className="m-icon" aria-label={fold ? "Show the names" : "Fold to icons"} aria-pressed={fold} disabled={narrow} onClick={toggle}>
          <SidebarSimple />
        </button>
      </div>
      <div className="m-side-list">
        {groups.map((g) => (
          <section key={g.name} className="m-side-group">
            <div className="m-side-name">{fold ? "" : g.name}</div>
            {g.places.map((p) => (
              <button key={p.id} className={`m-side-item ${p.on ? "on" : ""}`} aria-current={p.on ? "page" : undefined} aria-label={fold ? p.label : undefined} title={p.key ? `${p.label} (${p.key})` : fold ? p.label : undefined} onClick={p.go}>
                {p.icon}
                {!fold && <span className="ellipsis">{p.label}</span>}
              </button>
            ))}
          </section>
        ))}
      </div>
      <div className="m-side-foot">
        <ActivityButton />
        <button className="m-side-item" aria-label={fold ? "Settings" : undefined} onClick={() => useStore.getState().set({ settingsOpen: true })}>
          <GearSix />
          {!fold && <span>Settings</span>}
        </button>
      </div>
    </nav>
  );
}

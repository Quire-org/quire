import { useEffect, type ReactNode } from "react";
import { Folder, GearSix, HardDrive, Network, Question, SimCard, Usb } from "@phosphor-icons/react";
import { clearRecent, useStore } from "../store";
import { pickFolder } from "../lib/api";
import { DRIVE_KIND_NAME, type DriveKind } from "../lib/drive";
import { dialogOpen, isTypingTarget } from "../lib/hotkeys";
import { ActivityButton } from "../components/Activity";
import { useUpdateCount, useUpdates } from "../lib/updates";

/** What a recent folder is on, as its icon: a plain folder until it has been opened once and asked. */
const KIND_ICON: Record<DriveKind, ReactNode> = {
  computer: <Folder />,
  usb: <Usb />,
  card: <SimCard />,
  disk: <HardDrive />,
  network: <Network />,
};

/**
 * Before a library is open: choosing its folder, or one opened before. Settings (the pages that
 * need no library) and the keys are here too.
 */
export function Welcome() {
  const openRoot = useStore((s) => s.openRoot);
  const recent = useStore((s) => s.recentRoots);
  const kinds = useStore((s) => s.recentKinds);
  const loading = useStore((s) => s.loading);
  const problem = useStore((s) => s.openProblem);
  const version = useUpdates((u) => u.build?.version);
  const updates = useUpdateCount();

  const pick = async () => {
    const dir = await pickFolder("Choose a folder with your media");
    if (dir) void openRoot(dir);
  };

  // G and ?, as on every screen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useStore.getState();
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target) || dialogOpen() || st.settingsOpen || st.helpOpen) return;
      if (e.key.toLowerCase() === "g") st.set({ settingsOpen: true });
      else if (e.key === "?") st.set({ helpOpen: true });
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="welcome">
      <div className="welcome-card panel">
        <div className="row welcome-head">
          <span className="label">Quire{version ? ` // v${version}` : ""}</span>
          <span className="grow" />
          {/* Jobs start from here too (an update's download, local models), where Activity has no other place. */}
          <ActivityButton />
          <button className="btn sm ghost settings-btn" onClick={() => useStore.getState().set({ settingsOpen: true })} title={updates ? `Settings (G): ${updates} update${updates === 1 ? "" : "s"} waiting, in Updates` : "Settings (G): the look, plugins and updates"}>
            <GearSix /> <kbd className="kbd">G</kbd>
            {updates > 0 && <span className="update-dot" aria-hidden />}
          </button>
          <button className="btn sm ghost" onClick={() => useStore.getState().set({ helpOpen: true })} title="Keys (?)">
            <Question />
          </button>
        </div>
        <h1 className="brand glitch" data-text="QUIRE">
          QUIRE
        </h1>
        <p className="dim">Point it at any folder: an SD card, an external drive or a folder on this computer. What you rate, tag and arrange is kept in that folder, beside your files, so the library is whole wherever it is opened.</p>
        {problem && !loading && (
          <p className="open-problem" role="alert">
            {problem}
          </p>
        )}
        {loading ? (
          <div className="mono accent-text">{loading}</div>
        ) : (
          <button className="btn primary" onClick={pick}>
            Open folder
          </button>
        )}
        {recent.length > 0 && !loading && (
          <>
            <hr className="rule" />
            <div className="row">
              <span className="label">Recent</span>
              <span className="grow" />
              <button className="btn sm ghost" onClick={clearRecent} title="Empty this list; the folders stay as they are">
                Clear
              </button>
            </div>
            <ul className="recent">
              {recent.map((r) => {
                const kind = kinds[r];
                return (
                  <li key={r}>
                    <button className="btn ghost sm mono" onClick={() => void openRoot(r)} title={kind ? `${DRIVE_KIND_NAME[kind]}, when it was last open` : undefined}>
                      {kind ? KIND_ICON[kind] : <Folder />} {r}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

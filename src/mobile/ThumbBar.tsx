import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { CaretUp, GearSix } from "@phosphor-icons/react";
import { ActivityButton } from "../components/Activity";
import { Modal } from "../components/Modal";
import { useHome } from "../home/store";
import { haptic } from "../lib/haptics";
import { HOME_DEVICE } from "../lib/platform";
import { useStore, type Screen } from "../store";
import { useHere, usePlaces } from "./groups";

/**
 * Where a phone screen's own buttons and search field go: into the one bar at the foot. Wide is the
 * count of screens asking for the room of a whole bar (Sort's actions); searching, of open search fields.
 */
const useSlot = create<{ actions: HTMLElement | null; search: HTMLElement | null; wide: number; searching: number }>(() => ({ actions: null, search: null, wide: 0, searching: 0 }));

/** Where a slot is, told the store once (and its going). */
const slotAt = (which: "actions" | "search") => (el: HTMLElement | null) => {
  if (useSlot.getState()[which] !== el) useSlot.setState({ [which]: el });
};
const actionsAt = slotAt("actions");
const searchAt = slotAt("search");

function useCount(key: "wide" | "searching", on: boolean) {
  useEffect(() => {
    if (!on) return;
    useSlot.setState((s) => ({ [key]: s[key] + 1 }));
    return () => useSlot.setState((s) => ({ [key]: s[key] - 1 }));
  }, [key, on]);
}

/** A screen's buttons, put in the bar on a phone. Wide gives them the bar's room: the place shows as its icon alone. */
export function BarActions({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const el = useSlot((s) => s.actions);
  useCount("wide", wide);
  return el ? createPortal(children, el) : null;
}

/** A screen's search field: in the bar on a phone, over the keyboard where the thumb already is; under the screen's head on a tablet. */
export function BarSearch({ children }: { children: ReactNode }) {
  const el = useSlot((s) => s.search);
  const phone = HOME_DEVICE === "phone";
  useCount("searching", phone);
  if (!phone) return <div className="m-search">{children}</div>;
  return el ? createPortal(children, el) : null;
}

/** How far the keyboard reaches up the screen, so the bar can sit on it. */
function useKeyboard() {
  const [kb, setKb] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const on = () => setKb(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    vv.addEventListener("resize", on);
    vv.addEventListener("scroll", on);
    on();
    return () => {
      vv.removeEventListener("resize", on);
      vv.removeEventListener("scroll", on);
    };
  }, []);
  return kb;
}

/** Scrolling down a list sends the bar away, scrolling up or reaching the top brings it back. */
function useAway(current: Screen) {
  const [away, setAway] = useState(false);
  useEffect(() => {
    setAway(false);
    const last = new WeakMap<EventTarget, number>();
    const on = (e: Event) => {
      const el = e.target;
      if (!(el instanceof HTMLElement) || el.closest(".modal, .pop, .m-bar, .filters-panel, .find-side")) return;
      const top = el.scrollTop;
      const was = last.get(el);
      last.set(el, top);
      if (was == null) return;
      if (top < 24) setAway(false);
      else if (top - was > 6) setAway(true);
      else if (was - top > 6) setAway(false);
    };
    document.addEventListener("scroll", on, true);
    return () => document.removeEventListener("scroll", on, true);
  }, [current]);
  return [away, setAway] as const;
}

/** Every screen, in the Mac's groups, as big targets for a thumb; Settings at the foot. */
function Places({ current, onClose }: { current: Screen; onClose: () => void }) {
  const groups = usePlaces(current);
  const go = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <Modal title="Go to" onClose={onClose}>
      <div className="m-places">
        {groups.map((g) => (
          <section key={g.name}>
            <div className="label">{g.name}</div>
            <div className="m-places-grid">
              {g.places.map((p) => (
                <button key={p.id} className={`m-place-tile ${p.on ? "on" : ""}`} aria-current={p.on ? "page" : undefined} onClick={go(p.go)}>
                  {p.icon}
                  <span className="ellipsis">{p.label}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
        <div className="m-places-grid">
          <button className="m-place-tile quiet" onClick={go(() => useStore.getState().set({ settingsOpen: true }))}>
            <GearSix />
            <span>Settings</span>
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** A phone's one bar, at the foot where the thumb is: where you are (a tap or a swipe up goes anywhere), the screen's own buttons, Activity. */
export function ThumbBar({ current }: { current: Screen }) {
  const [open, setOpen] = useState(false);
  const [away, setAway] = useAway(current);
  const wide = useSlot((s) => s.wide > 0);
  const searching = useSlot((s) => s.searching > 0);
  const kb = useKeyboard();
  const here = useHere(current);
  const from = useRef<number | null>(null);
  const gone = away && !searching && !open;
  // Arranging the Home wants the whole screen; Done brings the bar back.
  const arranging = useHome((h) => h.arranging) && current === "home";
  if (arranging) return null;
  return (
    <>
      {gone && <button className="m-bar-peek" aria-label="Show the bar" onClick={() => setAway(false)} />}
      <div
        className={`m-bar ${gone ? "away" : ""} ${wide ? "wide" : ""} ${kb ? "lifted" : ""}`}
        style={kb ? { bottom: kb + 8 } : undefined}
        onTouchStart={(e) => (from.current = e.touches[0].clientY)}
        onTouchEnd={(e) => {
          if (from.current != null && from.current - e.changedTouches[0].clientY > 30) (haptic("light"), setOpen(true));
          from.current = null;
        }}
      >
        <div className="m-bar-search" ref={searchAt} />
        <div className="m-bar-row">
          <button className="m-place" aria-label={`${here.label}: go to another screen`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
            {here.icon}
            {!wide && <span className="m-place-name ellipsis">{here.label}</span>}
            <CaretUp className="m-place-caret" />
          </button>
          <div className="m-bar-acts" ref={actionsAt} />
          <ActivityButton />
        </div>
      </div>
      {open && <Places current={current} onClose={() => setOpen(false)} />}
    </>
  );
}

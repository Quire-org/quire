import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";
import { cue } from "../lib/sounds";
import { giveFocusBack, trapTab, useLayer } from "./layers";

/** Inside a Settings page, a dialog shows as the page's body: no backdrop, title or Esc of its own. */
export const AsPage = createContext(false);

export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const asPage = useContext(AsPage);
  // A dialog opening and closing (one shown as a Settings page is part of it, so isn't heard).
  useEffect(() => {
    if (asPage) return;
    cue("open");
    return () => cue("close");
  }, [asPage]);
  const backdrop = useRef<HTMLDivElement>(null);
  // What had focus before the dialog opened (read while rendering, before an autofocused field takes it).
  const before = useRef<Element | null>(asPage ? null : document.activeElement);
  const isTop = useLayer(!asPage);
  useEffect(() => {
    if (asPage) return;
    const back = before.current;
    return () => giveFocusBack(back);
  }, [asPage]);
  // Modals close on Escape regardless of which screen is behind them; with a menu or another dialog
  // opened over one, only the one on top reacts, whichever listener runs first.
  useEffect(() => {
    if (asPage) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "Escape") {
        // Only the modal reacts; screen-level Escape handlers on window must not fire too.
        e.stopImmediatePropagation();
        onClose();
      } else trapTab(e, backdrop.current);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, asPage, isTop]);

  // A dialog it opens is a dialog again.
  if (asPage) return <AsPage.Provider value={false}><div className="modal-body settings-embed">{children}</div></AsPage.Provider>;
  // Drawn over everything, not where it is opened: a panel it opens from (a person's suggested
  // faces, say) may clip what is inside it to its own shape, as the themes with cut corners do.
  return createPortal(
    <div className="modal-backdrop" ref={backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal panel ${wide ? "wide" : ""}`} role="dialog" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost sm" onClick={onClose}>
            <X /> <kbd className="kbd">Esc</kbd>
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

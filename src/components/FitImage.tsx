import { useEffect, useLayoutEffect, useState } from "react";
import { ZoomBox } from "./ZoomBox";
import { PluginOverlay } from "./PluginOverlay";
import { AreaPicker } from "./AreaPicker";
import { FaceLayer } from "./FacesInPicture";

export type FitMode = "fit" | "fill";
export interface Natural {
  w: number;
  h: number;
}

/**
 * Explicit pixel size for media inside `containerRef` from its natural
 * aspect ratio. Avoids percentage heights and `object-fit`, which WebKit
 * gets wrong for EXIF-rotated (portrait) photos and inside grid areas.
 */
export function useFitSize(el: HTMLElement | null, natural: Natural | null, mode: FitMode): { width: number; height: number } | null {
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setBox((b) => (b && b.w === w && b.h === h ? b : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  if (!box || !natural || !natural.w || !natural.h || !box.w || !box.h) return null;
  const sx = box.w / natural.w;
  const sy = box.h / natural.h;
  const scale = mode === "fill" ? Math.max(sx, sy) : Math.min(sx, sy);
  return { width: Math.round(natural.w * scale), height: Math.round(natural.h * scale) };
}

/** Allowed short of the screen's pixels before a copy counts as stretched (a few percent can't be seen). */
const STRETCH_SLACK = 1.1;

/** A copy drawn bigger than it is: fewer pixels across than the screen shows it at, so it looks soft. */
export function stretched(size: { width: number } | null, natural: Natural | null, ratio: number): boolean {
  return !!size && !!natural?.w && size.width * ratio > natural.w * STRETCH_SLACK;
}

/**
 * An image fitted (or filling) its parent box, portrait or landscape. `zoomable` adds the click-to-loupe.
 * `full` is the same picture whole: once `upgrade` is true, or `src` turns out smaller than the screen
 * shows it, it is read in the background and put in `src`'s place the moment it can be drawn, in the
 * same element, so nothing flashes or moves.
 */
export function FitImage({ src, full, upgrade, mode = "fit", className = "", alt = "", onError, blurBackdrop, zoomable, overlayKey }: { src: string; full?: string; upgrade?: boolean; mode?: FitMode; className?: string; alt?: string; onError?: () => void; blurBackdrop?: boolean; zoomable?: boolean; overlayKey?: string }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<Natural | null>(null);
  useEffect(() => setNatural(null), [src]);
  const [drawn, setDrawn] = useState<string | null>(null);
  const size = useFitSize(el, natural, mode);
  const wanted = upgrade || stretched(size, natural, window.devicePixelRatio || 1);
  useEffect(() => {
    if (!full || !wanted || drawn === full) return;
    let alive = true;
    const im = new Image();
    im.src = full;
    // One that can't be decoded stays as the small one is.
    im.decode().then(() => alive && setDrawn(full), () => {});
    return () => {
      alive = false;
    };
  }, [full, wanted, drawn]);
  const shown = full && drawn === full ? full : src;
  const img = (
    <img
      key={src}
      className={`stage-media ${size ? "sized" : ""}`}
      src={shown}
      alt={alt}
      draggable={false}
      style={size ?? undefined}
      onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
      onError={onError}
    />
  );
  return (
    <div ref={setEl} className={`fitbox ${className}`}>
      {blurBackdrop && <img className="fit-backdrop" src={src} alt="" aria-hidden draggable={false} />}
      {zoomable ? (
        <ZoomBox fitted={size} natural={natural}>
          {overlayKey ? (
            <div className="overlay-host" style={size ?? undefined}>
              {img}
              <PluginOverlay itemKey={overlayKey} />
              <AreaPicker itemKey={overlayKey} />
              <FaceLayer itemKey={overlayKey} />
            </div>
          ) : (
            img
          )}
        </ZoomBox>
      ) : (
        img
      )}
    </div>
  );
}

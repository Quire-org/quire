import { useMemo, useState, type CSSProperties } from "react";
import { ArrowCounterClockwise, Check } from "@phosphor-icons/react";
import { Modal } from "./Modal";
import { FaceCrop, useItems } from "./faces";
import { FramingStage, FramingZoom, useFraming, type Square } from "./Framing";
import { canThumb, mediaUrl, thumbUrl } from "../lib/api";
import { usePeople, type Person } from "../peopleStore";
import { IS_MOBILE } from "../lib/platform";
import { useStore } from "../store";
import type { FaceView, MediaItem } from "../lib/types";

/** How much more than the face shows beside a name on a banner: where framing one starts. */
export const PORTRAIT_AROUND = 2.2;
const FIRST = 120;

/**
 * Which of someone's faces stands for them, and how it is cut from its picture: every face of theirs
 * to pick from (or `of`: those in one picture), the one picked framed beside it, dragged and zoomed.
 */
export function PortraitChooser({ person, faces, of, now, onClose }: { person: Person; faces: FaceView[]; of?: FaceView[]; now: FaceView | null; onClose: () => void }) {
  const items = useItems();
  const [all, setAll] = useState(!of);
  const [limit, setLimit] = useState(FIRST);
  // The best first; the one shown now before them.
  const list = useMemo(
    () => (all || !of ? faces : of).filter((f) => items.get(f.key)).sort((a, b) => Number(b.id === now?.id) - Number(a.id === now?.id) || b.size * b.score - a.size * a.score),
    [all, of, faces, items, now?.id],
  );
  const [picked, setPicked] = useState<number | null>(list[0]?.id ?? null);
  const face = list.find((f) => f.id === picked) ?? list[0];
  return (
    <Modal title={`A portrait of ${person.name}`} onClose={onClose} wide>
      <div className="portrait-choose">
        {face && <Frame key={face.id} person={person} face={face} item={items.get(face.key)!} onDone={onClose} />}
        <div className="portrait-faces">
          <div className="row">
            <span className="label grow">{all || !of ? "Their faces" : "Their faces in this picture"}</span>
            {!all && faces.length > list.length && (
              <button className="btn sm ghost" onClick={() => setAll(true)}>
                All their faces
              </button>
            )}
          </div>
          <div className="portrait-grid">
            {list.slice(0, limit).map((f) => (
              <button key={f.id} data-framed className={`portrait-face ${f === face ? "on" : ""}`} aria-pressed={f === face} onClick={() => setPicked(f.id)} onFocus={() => setPicked(f.id)}>
                <FaceCrop face={f} size={84} />
              </button>
            ))}
            {list.length > limit && (
              <button className="btn sm ghost" onClick={() => setLimit(limit + FIRST * 2)}>
                Show more
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/** One face, framed: its picture dragged and zoomed under the square kept. */
function Frame({ person, face, item, onDone }: { person: Person; face: FaceView; item: MediaItem; onDone: () => void }) {
  const root = useStore((s) => s.root)!;
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const crop = person.portrait === face.id ? person.crop : undefined;
  /** The square around the face, as it is shown unless framed by hand. */
  const plain = ({ w, h }: { w: number; h: number }): Square => around(face.bbox, PORTRAIT_AROUND, w, h);
  const wide = size ? plain(size).side : 1;
  const framing = useFraming({
    size,
    start: (s) => (crop ? around(crop, 1, s.w, s.h) : plain(s)),
    // In as far as the face itself filling the frame, however small it is in its picture.
    most: size ? Math.max(8, (Math.min(size.w, size.h) / wide) * PORTRAIT_AROUND * 1.5) : 8,
    onEnter: () => keep(),
  });
  const keep = () => {
    const s = framing.square;
    if (!s || !size) return;
    usePeople.getState().setPortrait(person.id, face.id, [s.x / size.w, s.y / size.h, (s.x + s.side) / size.w, (s.y + s.side) / size.h]);
    onDone();
  };
  const src = item.kind === "video" ? `${mediaUrl(item)}#t=${(face.at ?? 0).toFixed(2)}` : canThumb(item) ? thumbUrl(root, item, 2048) : mediaUrl(item);
  const media = (style: CSSProperties | undefined) =>
    item.kind === "video" ? (
      <video src={src} muted playsInline preload="auto" style={style ?? { opacity: 0 }} onLoadedMetadata={(e) => setSize({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })} />
    ) : (
      <img src={src} alt="" draggable={false} style={style ?? { opacity: 0 }} onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
    );
  return (
    <div className="portrait-frame">
      <FramingStage framing={framing}>{media}</FramingStage>
      <FramingZoom framing={framing} />
      <span className="small dim">{IS_MOBILE ? "Drag to move, slide to zoom." : "Drag to move, scroll to zoom."}</span>
      <div className="row">
        <span className="grow" />
        {framing.placed && (
          <button className="btn sm ghost" onClick={() => size && framing.place(plain(size))} title="As it was cut by itself">
            <ArrowCounterClockwise /> Reset
          </button>
        )}
        <button className="btn sm primary" disabled={!framing.square} onClick={keep}>
          <Check /> Use as portrait {!IS_MOBILE && <kbd className="kbd">⏎</kbd>}
        </button>
      </div>
    </div>
  );
}

/** The square `by` times a box (fractions of a picture of w × h) about its middle, in the picture's pixels. */
function around([x0, y0, x1, y1]: readonly number[], by: number, w: number, h: number): Square {
  const side = Math.min(Math.max((x1 - x0) * w, (y1 - y0) * h) * by, w, h);
  return { side, x: ((x0 + x1) / 2) * w - side / 2, y: ((y0 + y1) / 2) * h - side / 2 };
}

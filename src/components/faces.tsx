import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "@phosphor-icons/react";
import { canThumb, faceUrl, mediaUrl } from "../lib/api";
import { formatTime } from "../lib/format";
import type { FaceView, MediaItem } from "../lib/types";
import { mayBe, nameMatches, useFaceMode, usePeople, type PeopleDoc, type Person, type PersonKind } from "../peopleStore";
import { useStore } from "../store";
import { fold, sameName } from "../lib/names";
import { isEnter } from "../lib/hotkeys";

/**
 * Faces, wherever one shows: cut from its picture, the one that stands for a person, each person's
 * own, and the box a name is given in. Apart from the People screen, so that what only shows a face
 * (the Home, the filters, Info, the viewer, a phone) doesn't carry that whole screen with it.
 */

/** The library's pictures by key (album pages too), for faces to find their pictures: one map for
 * the whole screen (every face and tile asks), made again only when the list changes. */
let itemsMap: { all: MediaItem[]; map: Map<string, MediaItem> } | null = null;
export function useItems(): Map<string, MediaItem> {
  const all = useStore((s) => s.allItems);
  if (itemsMap?.all !== all) itemsMap = { all, map: new Map(all.map((i) => [i.key, i])) };
  return itemsMap.map;
}

/**
 * What a list works out from the same things, worked out once for all who ask: every row of a long
 * list (a person each) asks for the same map, and each would make it again for itself.
 */
export function shared<A extends unknown[], R>(make: (...from: A) => R): (...from: A) => R {
  let last: { from: A; made: R } | null = null;
  return (...from) => {
    if (!last || from.some((x, i) => x !== last!.from[i])) last = { from, made: make(...from) };
    return last.made;
  };
}
export const put = <K, V>(m: Map<K, V[]>, k: K, v: V) => void (m.get(k)?.push(v) ?? m.set(k, [v]));

/** A face cut from its picture, square, with some of what is around it (`around`: how much more than the face). */
export const FaceCrop = memo(function FaceCrop({ face, size, around: asked = 1.8, className = "" }: { face: Portrait; size: number; around?: number; className?: string }) {
  const around = face.framed ? 1 : asked;
  const items = useItems();
  const root = useStore((s) => s.root);
  const item = items.get(face.key);
  const [ratio, setRatio] = useState<number | null>(null);
  if (!item || !root) return <span className={`face-crop ${className}`} style={{ width: size, height: size }} />;
  // Cut out by the backend: a small square, not the whole picture (only once it scrolls near). A
  // face in a video is cut from the frame at its moment, which the crop says.
  if (canThumb(item) || item.kind === "video")
    return (
      <span className={`face-crop ${className}`} style={{ width: size, height: size }}>
        <img className="face-cut" src={faceUrl(root, item, face.bbox, size, around, face.at)} alt="" width={size} height={size} loading="lazy" decoding="async" draggable={false} />
        {face.at != null && <span className="face-at mono">{formatTime(face.at)}</span>}
      </span>
    );
  // A picture only the webview can read (HEIC, say): the whole of it, moved and clipped.
  const [x0, y0, x1, y1] = face.bbox;
  const src = mediaUrl(item);
  let style: React.CSSProperties = { opacity: 0 };
  if (ratio) {
    const h = 1 / ratio; // the picture's height, its width being 1
    const side = Math.max(x1 - x0, (y1 - y0) * h) * around;
    const scale = size / side;
    // Moved inside the picture where it's big enough, so no empty edge shows beside a face near one.
    const inside = (c: number, extent: number) => (side >= extent ? extent / 2 : Math.min(extent - side / 2, Math.max(side / 2, c)));
    const cx = inside((x0 + x1) / 2, 1);
    const cy = inside(((y0 + y1) / 2) * h, h);
    style = { width: scale, height: scale * h, left: size / 2 - cx * scale, top: size / 2 - cy * scale };
  }
  return (
    <span className={`face-crop ${className}`} style={{ width: size, height: size }}>
      <img src={src} alt="" draggable={false} loading="lazy" decoding="async" style={style} onLoad={(e) => setRatio(e.currentTarget.naturalWidth / Math.max(1, e.currentTarget.naturalHeight))} />
    </span>
  );
});

/** A face in a video, opened in the viewer: at the moment it was seen, paused there, the face picked. */
export function atItsMoment(face: FaceView) {
  if (face.at != null) useFaceMode.setState({ on: true, marking: false, picked: [face.id], moment: { key: face.key, at: face.at, face: face.id } });
}

/** The face that stands for a person: theirs chosen (as they framed it), else their biggest. */
export function portraitOf(person: Person, faces: FaceView[]): Portrait | null {
  const chosen = person.portrait != null ? faces.find((f) => f.id === person.portrait) : null;
  return chosen && person.crop ? { ...chosen, bbox: person.crop, framed: true } : (chosen ?? bestFace(faces));
}
/** A face as it stands for someone; `framed`: its box is the square to show, with nothing more around it. */
type Portrait = FaceView & { framed?: boolean };

/** The face that shows someone best: the largest, as surely a face as it is. */
const bestFace = (faces: FaceView[]) => faces.reduce<FaceView | null>((best, f) => (!best || f.size * f.score > best.size * best.score ? f : best), null);

/** Each person's faces. */
export function useFacesOf(): Map<string, FaceView[]> {
  return facesOf(usePeople((s) => s.doc), usePeople((s) => s.byId));
}
const facesOf = shared((doc: PeopleDoc | null, byId: Map<number, FaceView>) => {
  const out = new Map<string, FaceView[]>();
  for (const [id, a] of Object.entries(doc?.faces ?? {})) {
    const f = byId.get(Number(id));
    if (f) put(out, a.p, f);
  }
  return out;
});

/* ---------- naming ---------- */

/** The names given lately (lower case), the latest first: offered before anything is typed. */
const lately: string[] = [];

type NameOption = { person: Person } | { fresh: string };

/**
 * A name: someone named already (whose faces these join), or a new one. Those the typing matches are
 * listed under the box, the closest first and lit: Enter takes the one lit (↑ ↓ move it), ⇧⏎ makes
 * a new one by exactly what is typed. Nothing typed: the ones named lately, none lit until ↓.
 * `refocus`: a change to it puts the typing back in the box (another face picked beside it).
 */
export function NameField({ kind, onDone, placeholder, anyKind, focus = true, refocus }: { kind: PersonKind; onDone: (name: string | null, person?: Person) => void; placeholder?: string; anyKind?: boolean; focus?: boolean; refocus?: unknown }) {
  const people = usePeople((s) => s.doc?.people);
  const facesOf = useFacesOf();
  const [text, setText] = useState("");
  const [lit, setLit] = useState(-1);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus, refocus]);
  const one = kind === "person" ? "person" : "character";
  const typed = text.trim();
  const options = useMemo((): NameOption[] => {
    // Of either kind where it may be either (someone in a picture with no face to show it).
    const all = Object.values(people ?? {}).filter((x) => anyKind || mayBe(x, kind, facesOf.get(x.id) ?? []));
    if (!typed) return lately.map((n) => all.find((x) => fold(x.name) === n)).filter((x): x is Person => !!x).map((person) => ({ person }));
    const found = nameMatches(all, typed, (id) => facesOf.get(id)?.length ?? 0).slice(0, 6);
    // No one by exactly that name: a new one, last.
    return [...found.map((person) => ({ person })), ...(found.some((x) => sameName(x.name, typed)) ? [] : [{ fresh: typed }])];
  }, [people, anyKind, kind, typed, facesOf]);
  const take = (o: NameOption | undefined) => {
    if (!o) return onDone(null);
    const name = "person" in o ? o.person.name : o.fresh;
    lately.splice(0, lately.length, ...[fold(name), ...lately.filter((n) => n !== fold(name))].slice(0, 6));
    onDone(name, "person" in o ? o.person : undefined);
  };
  /** By exactly what is typed: the one of that name, else a new one. */
  const exact = (): NameOption => options.find((o) => "person" in o && sameName(o.person.name, typed)) ?? { fresh: typed };
  return (
    <div className="name-field">
      <input
        ref={ref}
        className="input"
        role="combobox"
        aria-expanded={options.length > 0}
        aria-autocomplete="list"
        placeholder={placeholder ?? (kind === "person" ? "Who is it?" : "Which character?")}
        value={text}
        onChange={(e) => (setText(e.target.value), setLit(e.target.value.trim() ? 0 : -1))}
        onKeyDown={(e) => {
          e.stopPropagation();
          // A name being put together (Japanese, Chinese…): its Enter ends that, not this.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (isEnter(e)) take(typed && (e.shiftKey || e.metaKey || e.ctrlKey) ? exact() : options[lit]);
          else if (e.key === "Escape") onDone(null);
          else if (e.key === "ArrowDown") setLit(Math.min(lit + 1, options.length - 1));
          else if (e.key === "ArrowUp") setLit(Math.max(lit - 1, typed ? 0 : -1));
          else return;
          e.preventDefault();
        }}
      />
      <div className="name-options" role="listbox">
        {!typed && options.length > 0 && <span className="label">Named lately</span>}
        {options.map((o, i) => {
          const on = i === lit;
          // Lit by the pointer only when it moves: a list coming up under it lights nothing.
          const row = { role: "option", "aria-selected": on, className: `name-option ${on ? "lit" : ""}`, onMouseMove: () => !on && setLit(i), onMouseDown: (e: React.MouseEvent) => e.preventDefault(), onClick: () => take(o) };
          if ("fresh" in o)
            return (
              <button key="new" {...row}>
                <span className="name-option-new">
                  <Plus />
                </span>
                <span className="ellipsis grow">
                  A new {one}: <b>{o.fresh}</b>
                </span>
                <kbd className="kbd">{on ? "⏎" : "⇧⏎"}</kbd>
              </button>
            );
          const m = o.person;
          const face = portraitOf(m, facesOf.get(m.id) ?? []);
          const n = facesOf.get(m.id)?.length ?? 0;
          return (
            <button key={m.id} {...row}>
              {face ? <FaceCrop face={face} size={28} className="round" /> : <span className="name-option-new" />}
              <span className="ellipsis grow">
                {m.name}
                {m.kind === "character" && m.from && <span className="faint"> · {m.from}</span>}
                {m.kind !== kind && <span className="faint"> · {m.kind}</span>}
              </span>
              <span className="mono faint small">{n.toLocaleString("en-GB")}</span>
              {on && <kbd className="kbd">⏎</kbd>}
            </button>
          );
        })}
        {!options.length && <span className="faint small">Type a name, or part of one you've named.</span>}
      </div>
    </div>
  );
}

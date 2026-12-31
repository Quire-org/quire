import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Cards, DotsThree, MagnifyingGlass } from "@phosphor-icons/react";
import { askText } from "../components/Confirm";
import { ContextMenu } from "../components/ContextMenu";
import { PortraitChooser } from "../components/PortraitChooser";
import { picturesOf, usePeople, type Person } from "../peopleStore";
import { FaceCrop, portraitOf, useFacesOf, useItems } from "../components/faces";
import { useDoubts, useSuggestions } from "../screens/People";
import type { FaceView, MediaItem } from "../lib/types";
import { useStore } from "../store";
import { SwipeDeck, type SwipeCard } from "./SwipeDeck";
import { TileGrid } from "./TileGrid";
import { BarSearch } from "./ThumbBar";
import { MobileTop } from "./TopBar";

/** A person's tile and the space between rows, as the stylesheet has them (.m-person, .m-people-grid); the tile's narrowest width and the gap between tiles. */
const TILE_H = 196;
const ROW_GAP = 14;
const TILE_MIN = 104;
const COL_GAP = 8;
/** Rows kept ready above and below the view. */
const OVERSCAN = 3;

/**
 * Everyone named, their pictures, and the faces that look like each of them to say yes or no to, one
 * at a time (swiped). Finding faces, naming the groups no one has named, and the rest of People are
 * on the computer: what is answered here is kept with the library, and it learns from it there too.
 */
export function MobilePeople() {
  const root = useStore((s) => s.root);
  const doc = usePeople((s) => s.doc);
  const open = usePeople((s) => s.open);
  useEffect(() => {
    void usePeople.getState().load();
    void useStore.getState().loadAll();
  }, [root]);
  const person = open && doc?.people[open] ? doc.people[open] : null;
  return <div className="m-collection">{person ? <PersonPage key={person.id} person={person} /> : <Roster />}</div>;
}

function Roster() {
  const doc = usePeople((s) => s.doc);
  const faces = usePeople((s) => s.faces);
  const facesOf = useFacesOf();
  const suggested = useSuggestions();
  const doubts = useDoubts();
  const [q, setQ] = useState("");
  const [searching, setSearching] = useState(false);
  // Only the rows in and near the view are made: a library of hundreds of people is hundreds of face crops.
  const body = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, h: 0, w: 0, at: 0 });
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const measure = () => {
      const g = grid.current;
      setView({ top: el.scrollTop, h: el.clientHeight, w: g?.clientWidth ?? el.clientWidth, at: g ? g.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop : 0 });
    };
    measure();
    let raf = 0;
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), measure()));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);
  const toReview = (id: string) => (suggested.get(id)?.length ?? 0) + (doubts.get(id)?.length ?? 0);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const theirs = doc ? picturesOf(doc, faces) : new Map<string, string[]>();
    return Object.values(doc?.people ?? {})
      .filter((x) => !needle || x.name.toLowerCase().includes(needle))
      .map((x) => ({ person: x, pictures: theirs.get(x.id)?.length ?? 0 }))
      .sort((a, b) => b.pictures - a.pictures || a.person.name.localeCompare(b.person.name));
  }, [doc, q, faces]);
  const cols = Math.max(1, Math.floor((view.w + COL_GAP) / (TILE_MIN + COL_GAP)));
  const stride = TILE_H + ROW_GAP;
  const rows = Math.ceil(list.length / cols);
  const firstRow = Math.max(0, Math.floor((view.top - view.at) / stride) - OVERSCAN);
  const lastRow = Math.min(rows, Math.ceil((view.top - view.at + view.h) / stride) + OVERSCAN);
  // Before it is measured, one screenful.
  const shown = view.h ? list.slice(firstRow * cols, lastRow * cols) : list.slice(0, 60);
  return (
    <>
      <MobileTop current="people">
        <button className={`m-icon ${searching ? "on" : ""}`} aria-label="Search" onClick={() => (searching && setQ(""), setSearching(!searching))}>
          <MagnifyingGlass />
        </button>
      </MobileTop>
      {searching && (
        <BarSearch>
          <input className="input" autoFocus type="search" autoCorrect="off" autoCapitalize="off" spellCheck={false} placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
        </BarSearch>
      )}
      <div className="m-collection-body" ref={body}>
        {!doc && <p className="m-empty dim">Loading People…</p>}
        {doc && !list.length && <p className="m-empty dim">{q ? "No one is called that." : "No one named yet: faces are found and named on your computer."}</p>}
        <div className="m-people-grid" ref={grid} style={view.h ? { paddingTop: firstRow * stride, paddingBottom: Math.max(0, rows - lastRow) * stride } : undefined}>
          {shown.map(({ person: x, pictures }) => {
            const face = portraitOf(x, facesOf.get(x.id) ?? []);
            const n = toReview(x.id);
            return (
              <button key={x.id} className="m-person" onClick={() => usePeople.getState().setOpen(x.id)}>
                {face ? <FaceCrop face={face} size={96} className="round" /> : <span className="face-crop round" style={{ width: 96, height: 96 }} />}
                <span className="m-person-name">{x.name}</span>
                <span className="mono faint small">{pictures.toLocaleString("en-GB")}</span>
                {n > 0 && <span className="badge">{n.toLocaleString("en-GB")} to review</span>}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

function PersonPage({ person }: { person: Person }) {
  const p = usePeople();
  const items = useItems();
  const mine = useFacesOf().get(person.id);
  const suggested = useSuggestions().get(person.id);
  const doubted = useDoubts().get(person.id);
  const [reviewing, setReviewing] = useState<SwipeCard[] | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [choosing, setChoosing] = useState(false);
  const drawn = person.kind === "character";
  // Each answer would set the whole matching going again: once, when the deck closes.
  const going = !!reviewing;
  useEffect(() => {
    if (!going) return;
    usePeople.getState().holdSort(true);
    return () => usePeople.getState().holdSort(false);
  }, [going]);
  const face = portraitOf(person, mine ?? []);
  // Their pictures, each once, the newest first; with those they are in with no face to show it.
  const theirs = useMemo(() => {
    const keys = new Set([...(mine ?? []).map((f) => f.key), ...Object.entries(p.doc?.present ?? {}).filter(([, ids]) => ids.includes(person.id)).map(([k]) => k)]);
    return [...keys]
      .map((k) => items.get(k))
      .filter((i): i is MediaItem => !!i)
      .sort((a, b) => b.modified - a.modified);
  }, [mine, p.doc, person.id, items]);
  // The faces to say yes or no to: those given them that look like none of their others, then the suggested ones, the surest first.
  const waiting = useMemo(() => {
    const given = (doubted ?? []).map((id) => ({ face: p.byId.get(id), s: undefined as number | undefined, given: true }));
    const found = [...(suggested ?? [])].sort((a, b) => b.s - a.s).map(({ face, s }) => ({ face: p.byId.get(face), s, given: false }));
    return [...given, ...found].filter((x): x is { face: FaceView; s: number | undefined; given: boolean } => !!x.face && !!items.get(x.face.key));
  }, [doubted, suggested, p.byId, items]);
  const given = useMemo(() => new Set(doubted ?? []), [doubted]);
  const review = () =>
    setReviewing(
      waiting.map(({ face: f, s, given }) => ({
        id: String(f.id),
        item: items.get(f.key)!,
        mark: f.bbox,
        at: f.at ?? undefined,
        caption: (
          <>
            <b>Is this {person.name}?</b>
            <span className="dim small">{given ? "Given them, but like none of their other faces" : `${Math.round((s ?? 0) * 100)}% like the closest of their faces`}</span>
          </>
        ),
      })),
    );
  const rename = async () => {
    const name = await askText({ title: "Rename", message: <>New name for <b>{person.name}</b>:</>, initial: person.name, confirm: "Rename" });
    if (name?.trim()) p.rename(person.id, name);
  };
  return (
    <>
      <MobileTop current="people" />
      <div className="m-page-head">
        <button className="m-icon" aria-label="Everyone" onClick={() => p.setOpen(null)}>
          <ArrowLeft />
        </button>
        {face && (
          <button className="m-page-face" aria-label="Choose their portrait" onClick={() => setChoosing(true)}>
            <FaceCrop face={face} size={40} className="round" />
          </button>
        )}
        <div className="m-page-name">
          <b className="ellipsis">{person.name}</b>
          <span className="mono faint small">
            {theirs.length.toLocaleString("en-GB")} picture{theirs.length === 1 ? "" : "s"}
          </span>
        </div>
        <button className="m-icon" aria-label="More" onClick={(e) => setMenu({ x: e.clientX, y: e.clientY })}>
          <DotsThree weight="bold" />
        </button>
      </div>
      <ContextMenu
        at={menu}
        items={[
          { label: "Rename…", onClick: () => void rename() },
          ...(face ? [{ label: "Choose their portrait…", onClick: () => setChoosing(true) }] : []),
          { label: drawn ? "Make a person" : "Make a character", onClick: () => (p.setKind(person.id, drawn ? "person" : "character"), useStore.getState().toast(`${person.name} is a ${drawn ? "person" : "character"} now`, "ok")) },
        ]}
        onClose={() => setMenu(null)}
      />
      {choosing && <PortraitChooser person={person} faces={mine ?? []} now={face} onClose={() => setChoosing(false)} />}
      <TileGrid
        items={theirs}
        memory={`m-person-${person.id}`}
        head={
          waiting.length > 0 && (
            <button className="btn primary m-review" onClick={review}>
              <Cards /> Review {waiting.length.toLocaleString("en-GB")} suggestion{waiting.length === 1 ? "" : "s"}
            </button>
          )
        }
      />
      {reviewing && (
        <SwipeDeck
          title={person.name}
          cards={reviewing}
          // A yes: a face given them is checked, a suggested one theirs. A no: not them, and never suggested for them again.
          onAnswer={(id, yes) => (yes ? (given.has(Number(id)) ? p.confirm([Number(id)]) : p.accept([Number(id)], person.id)) : p.notThem([Number(id)], person.id))}
          onUndo={() => p.revert()}
          onClose={() => setReviewing(null)}
        />
      )}
    </>
  );
}

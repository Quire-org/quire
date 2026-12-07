import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ArrowLeft, Cards, MagnifyingGlass, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { ask, askText } from "../components/Confirm";
import { renameTagTo } from "../components/TagBits";
import { AlbumCard } from "../screens/Albums";
import { eachOnce, useStore } from "../store";
import { albumKeyOf, ancestorsOf, blockerOf, nameOf, tagIdFrom, treeOfType, typeOf, useTags } from "../tagsStore";
import type { MediaItem } from "../lib/types";
import { SwipeDeck, type SwipeCard } from "./SwipeDeck";
import { TileGrid } from "./TileGrid";
import { BarSearch } from "./ThumbBar";
import { MobileTop } from "./TopBar";

const ignoreMenu = (e: MouseEvent) => e.preventDefault();

/**
 * What might carry a tag, from the library's tag index (made on the computer): pictures, and albums
 * by their cover, the likeliest first. Asked for when they are wanted, not as a tag opens: the index
 * is a lot for a phone to read.
 */
async function tagSuggestions(id: string): Promise<{ key: string; item: MediaItem; score: number; album: string | null }[]> {
  const t = useTags.getState();
  const d = t.data;
  if (!d) return [];
  const st = useStore.getState();
  const [pictures, albums] = await Promise.all([t.suggestedFor(id, "images"), t.suggestedFor(id, "albums")]);
  const blocked = blockerOf(d, id);
  const byKey = new Map(st.allItems.map((i) => [i.key, i]));
  const albumOf = new Map(eachOnce(st.albums).map((al) => [albumKeyOf(al.key), al]));
  return [
    // An album's pages are asked about as the album.
    ...pictures.map((x) => ({ ...x, item: byKey.get(x.key), album: null as string | null })).filter((x) => x.item && !x.item.albumKey),
    ...albums.map((x) => ({ ...x, item: albumOf.get(x.key)?.cover ?? undefined, album: albumOf.get(x.key)?.name ?? null })),
  ]
    .filter((x): x is typeof x & { item: MediaItem } => !!x.item && !blocked(d.tags[x.key]))
    .sort((a, b) => b.score - a.score);
}

/** The library's tags by folder: found, made, renamed, deleted, what carries each, and what might (to say yes or no to, swiped). Merging, subtags and folder rules are on the computer. */
export function MobileTags() {
  const root = useStore((s) => s.root);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    void useTags.getState().load();
    void useStore.getState().loadAll();
    void useStore.getState().loadAlbums();
  }, [root]);
  return <div className="m-collection">{open ? <TagPage id={open} onMoved={setOpen} /> : <Folders onOpen={setOpen} />}</div>;
}

function Folders({ onOpen }: { onOpen: (id: string) => void }) {
  const d = useTags((s) => s.data);
  const [q, setQ] = useState("");
  const [searching, setSearching] = useState(false);
  const needle = q.trim().toLowerCase();
  const folders = useMemo(() => (d ? d.types.map((type) => ({ type, tags: treeOfType(d, type).filter((t) => !needle || t.name.toLowerCase().includes(needle)) })).filter((f) => f.tags.length || !needle) : []), [d, needle]);
  const add = async () => {
    const typed = await askText({ title: "New tag", message: d?.types.length ? <>As folder/name, or just a name to put it in <b>{d.types[0]}</b>:</> : "As folder/name, or just a name:", initial: "", confirm: "Make it" });
    const id = typed ? tagIdFrom(typed, d?.types ?? []) : null;
    if (id) useTags.getState().addTag(id);
  };
  return (
    <>
      <MobileTop current="tags">
        <button className={`m-icon ${searching ? "on" : ""}`} aria-label="Search" onClick={() => (searching && setQ(""), setSearching(!searching))}>
          <MagnifyingGlass />
        </button>
        <button className="m-icon" aria-label="New tag" onClick={() => void add()}>
          <Plus />
        </button>
      </MobileTop>
      {searching && (
        <BarSearch>
          <input className="input" autoFocus type="search" autoCorrect="off" autoCapitalize="off" spellCheck={false} placeholder="Search tags" value={q} onChange={(e) => setQ(e.target.value)} />
        </BarSearch>
      )}
      <div className="m-collection-body">
        {!d && <p className="m-empty dim">Loading the tags…</p>}
        {d && !folders.length && <p className="m-empty dim">{needle ? "No tag is called that." : "No tags yet: make one with the plus above."}</p>}
        {folders.map((f) => (
          <section key={f.type} className="m-tag-folder">
            <div className="label">{f.type}</div>
            <div className="m-tag-chips">
              {f.tags.map((t) => (
                <button key={t.id} className="btn sm" onClick={() => onOpen(t.id)}>
                  {t.name} <span className="mono faint small">{t.count}</span>
                </button>
              ))}
              {!f.tags.length && <span className="dim small">Nothing in it yet.</span>}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

function TagPage({ id, onMoved }: { id: string; onMoved: (id: string | null) => void }) {
  const d = useTags((s) => s.data);
  const all = useStore((s) => s.allItems);
  const allAlbums = useStore((s) => s.albums);
  const items = useMemo(() => all.filter((i) => d?.tags[i.key]?.includes(id)), [all, d, id]);
  const albums = useMemo(() => eachOnce(allAlbums).filter((al) => d?.tags[albumKeyOf(al.key)]?.includes(id)), [allAlbums, d, id]);
  const name = nameOf(id);
  const [reviewing, setReviewing] = useState<SwipeCard[] | null>(null);
  const [asking, setAsking] = useState(false);
  // What a yes brought with it besides the tag (a subtag's parents), to take back with it.
  const brought = useRef(new Map<string, string>());
  // Not for a tag that says where things are kept: a yes there would move them, which is done on the computer.
  const reviewable = !!d && !d.places?.includes(typeOf(id));
  const review = async () => {
    setAsking(true);
    const suggested = await tagSuggestions(id)
      .catch(() => [])
      .finally(() => setAsking(false));
    if (!suggested.length) return useStore.getState().toast(`Nothing to suggest for ${name} yet: suggestions come from the tag index, made on your computer`, "warn");
    brought.current.clear();
    setReviewing(
      suggested.map((x) => ({
        id: x.key,
        item: x.item,
        caption: (
          <>
            <b>
              {name}
              {x.album ? `, the whole album “${x.album}”?` : "?"}
            </b>
            <span className="dim small">{Math.round(x.score * 100)}% likely</span>
          </>
        ),
      })),
    );
  };
  /** A yes: the tag (with the parents a subtag brings); what it brought that wasn't there is remembered, to go again if the yes is taken back. */
  const yes = (key: string) => {
    const t = useTags.getState();
    const had = t.data?.tags[key] ?? [];
    const top = t.data ? [...ancestorsOf(t.data, id).reverse(), id].find((x) => !had.includes(x)) : undefined;
    if (top) brought.current.set(key, top);
    t.setTag([key], id, true);
  };
  const rename = async () => {
    const to = await askText({ title: "Rename tag", message: <>New name for <b>{name}</b>:</>, initial: name, confirm: "Rename" });
    if (!to) return;
    await renameTagTo(id, to);
    const moved = `${typeOf(id)}/${to.trim().replace(/\//g, " ")}`;
    if (useTags.getState().data?.types.includes(typeOf(id))) onMoved(moved);
  };
  const remove = async () => {
    if (!(await ask({ title: "Delete tag", message: <>Take <b>{name}</b> off everything that carries it? The pictures stay.</>, confirm: "Delete", danger: true }))) return;
    useTags.getState().removeTag(id);
    onMoved(null);
  };
  return (
    <>
      <MobileTop current="tags" />
      <div className="m-page-head">
        <button className="m-icon" aria-label="All tags" onClick={() => onMoved(null)}>
          <ArrowLeft />
        </button>
        <div className="m-page-name">
          <b className="ellipsis">{name}</b>
          <span className="mono faint small">
            {typeOf(id)} · {items.length + albums.length}
          </span>
        </div>
        <button className="m-icon" aria-label="Rename" onClick={() => void rename()}>
          <PencilSimple />
        </button>
        <button className="m-icon danger" aria-label="Delete" onClick={() => void remove()}>
          <Trash />
        </button>
      </div>
      <TileGrid
        items={items}
        memory={`m-tag-${id}`}
        head={
          (reviewable || albums.length > 0) && (
            <>
              {reviewable && (
                <button className="btn m-review" disabled={asking} onClick={() => void review()}>
                  <Cards /> {asking ? "Looking for suggestions…" : "Review suggestions"}
                </button>
              )}
              {albums.length > 0 && (
                <div className="m-album-row">
                  {albums.map((al) => (
                    <AlbumCard key={al.key} album={al} onMenu={ignoreMenu} />
                  ))}
                </div>
              )}
            </>
          )
        }
      />
      {reviewing && (
        <SwipeDeck
          title={name}
          cards={reviewing}
          onAnswer={(key, said) => (said ? yes(key) : useTags.getState().deny(id, [key]))}
          // A yes taken back: the tag goes with what it brought (taking the topmost off takes what is under it).
          onUndo={(key, said) => (said ? useTags.getState().setTag([key], brought.current.get(key) ?? id, false) : useTags.getState().undeny(id, [key]))}
          onClose={() => setReviewing(null)}
        />
      )}
    </>
  );
}

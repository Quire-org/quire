import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { ArrowLeft, DotsThree, MagnifyingGlass, Plus, SlidersHorizontal } from "@phosphor-icons/react";
import { albumArtistKey, countsOf, listOf, worksOf, useArtists, type ArtistList, type LocalArtist } from "../artistsStore";
import { ArtistIcon } from "../components/ArtistIcon";
import { ask, askText } from "../components/Confirm";
import { ContextMenu } from "../components/ContextMenu";
import { Modal } from "../components/Modal";
import { useShell } from "../lib/platform";
import { AlbumCard } from "../screens/Albums";
import { ArtistCard, LISTS, MergeWith, firstList } from "../screens/Artists";
import { eachOnce, useStore } from "../store";
import { TileGrid } from "./TileGrid";
import { BarSearch } from "./ThumbBar";
import { MobileTop } from "./TopBar";

type Order = "pictures" | "name" | "newest";

const ignoreMenu = (e: MouseEvent) => e.preventDefault();

/** The library's artists: found, added, renamed, merged, removed, and each one's pictures and albums. What more they are linked to is on the computer. */
export function MobileArtists() {
  const a = useArtists();
  const root = useStore((s) => s.root);
  useEffect(() => {
    void a.load();
    void useStore.getState().loadAll();
    // For each library: a.load is the store's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);
  // Again when the list is let go of (something brought in or moved while this shows).
  const albumsLoaded = useStore((s) => s.albumsLoaded);
  useEffect(() => {
    if (!albumsLoaded) void useStore.getState().loadAlbums();
  }, [albumsLoaded, root]);
  // Whether each is followed on their platforms, for the lists: those not asked about yet are.
  const loaded = !!a.doc;
  useEffect(() => {
    if (loaded) void useArtists.getState().askAbout(Object.keys(useArtists.getState().doc?.artists ?? {}));
  }, [loaded, root]);
  const open = a.open && a.doc?.artists[a.open] ? a.doc.artists[a.open] : null;
  return <div className="m-collection">{open ? <ArtistPage artist={open} /> : <Roster />}</div>;
}

/** The list chosen last, kept for coming back. */
let lastList: ArtistList | null = null;

function Roster() {
  const doc = useArtists((s) => s.doc);
  const create = useArtists((s) => s.create);
  const setOpen = useArtists((s) => s.setOpen);
  const [q, setQ] = useState("");
  const [searching, setSearching] = useState(false);
  const [order, setOrder] = useState<Order>("pictures");
  const [ordering, setOrdering] = useState(false);
  const counts = useMemo(() => countsOf(doc), [doc]);
  const albumCounts = useMemo(() => countsOf(doc, true), [doc]);
  const works = useMemo(() => worksOf(doc), [doc]);
  const [chosen, setChosen] = useState(lastList);
  const which = chosen ?? firstList(Object.values(doc?.artists ?? {}));
  const lists = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const shown = Object.values(doc?.artists ?? {}).filter((x) => !needle || x.name.toLowerCase().includes(needle) || x.links.some((l) => l.account.toLowerCase().includes(needle)));
    shown.sort((x, y) => (order === "name" ? x.name.localeCompare(y.name) : order === "newest" ? y.added - x.added : (works[y.id] ?? 0) - (works[x.id] ?? 0) || x.name.localeCompare(y.name)));
    return { yours: shown.filter((x) => listOf(x) === "yours"), imported: shown.filter((x) => listOf(x) === "imported") };
  }, [doc, q, order, works]);
  const list = lists[which];
  const add = async () => {
    const name = await askText({ title: "New artist", message: "Their name:", initial: "", confirm: "Add" });
    const id = name ? create(name) : null;
    if (id) setOpen(id);
  };
  const phone = useShell() === "phone";
  const orderChips = (["pictures", "name", "newest"] as Order[]).map((o) => (
    <button key={o} className={`btn sm ${order === o ? "active" : ""}`} onClick={() => setOrder(o)}>
      {o === "pictures" ? "most works" : o}
    </button>
  ));
  return (
    <>
      <MobileTop current="artists">
        <button className={`m-icon ${searching ? "on" : ""}`} aria-label="Search" onClick={() => (searching && setQ(""), setSearching(!searching))}>
          <MagnifyingGlass />
        </button>
        {phone && (
          <button className="m-icon" aria-label="Order" onClick={() => setOrdering(true)}>
            <SlidersHorizontal />
          </button>
        )}
        <button className="m-icon" aria-label="New artist" onClick={() => void add()}>
          <Plus />
        </button>
      </MobileTop>
      {searching && (
        <BarSearch>
          <input className="input" autoFocus type="search" autoCorrect="off" autoCapitalize="off" spellCheck={false} placeholder="Search name or account" value={q} onChange={(e) => setQ(e.target.value)} />
        </BarSearch>
      )}
      {!phone && (
        <div className="m-filters-row chips">
          {orderChips}
          <span className="grow" />
          <span className="mono faint small">{list.length}</span>
        </div>
      )}
      {ordering && (
        <Modal title={`Order · ${list.length}`} onClose={() => setOrdering(false)}>
          <div className="chips">{orderChips}</div>
        </Modal>
      )}
      <div className="m-collection-body">
        {!doc && <p className="m-empty dim">Loading the artists…</p>}
        <div className="chips m-artist-lists" role="tablist">
          {LISTS.map((l) => (
            <button key={l.id} role="tab" aria-selected={which === l.id} className={`btn sm ${which === l.id ? "active" : ""}`} onClick={() => ((lastList = l.id), setChosen(l.id))}>
              {l.label} <span className="mono faint">{lists[l.id].length}</span>
            </button>
          ))}
        </div>
        {doc && !list.length && <p className="m-empty dim">{q ? "No artist here is called that." : LISTS.find((l) => l.id === which)!.empty}</p>}
        <div className="artists-grid">
          {list.map((x) => (
            <ArtistCard key={x.id} artist={x} count={counts[x.id] ?? 0} albums={albumCounts[x.id] ?? 0} toCheck={0} onOpen={() => setOpen(x.id)} />
          ))}
        </div>
      </div>
    </>
  );
}

function ArtistPage({ artist }: { artist: LocalArtist }) {
  const a = useArtists();
  const all = useStore((s) => s.allItems);
  const allAlbums = useStore((s) => s.albums);
  const items = useMemo(() => all.filter((i) => a.doc?.items[i.key]?.includes(artist.id)), [all, a.doc, artist.id]);
  const albums = useMemo(() => eachOnce(allAlbums).filter((al) => a.doc?.items[albumArtistKey(al.key)]?.includes(artist.id)), [allAlbums, a.doc, artist.id]);
  const other = LISTS.find((l) => l.id !== listOf(artist))!;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [merging, setMerging] = useState(false);
  const rename = async () => {
    const name = await askText({ title: "Rename artist", message: <>New name for <b>{artist.name}</b>:</>, initial: artist.name, confirm: "Rename" });
    if (name) a.rename(artist.id, name);
  };
  const remove = async () => {
    if (await ask({ title: "Remove artist", message: <>Remove <b>{artist.name}</b>? Their pictures stay in the library, and later imports won't bring them back.</>, confirm: "Remove", danger: true })) a.remove(artist.id);
  };
  return (
    <>
      <MobileTop current="artists" />
      <div className="m-page-head">
        <button className="m-icon" aria-label="All artists" onClick={() => a.setOpen(null)}>
          <ArrowLeft />
        </button>
        <ArtistIcon artist={artist} size={40} />
        <div className="m-page-name">
          <b className="ellipsis">{artist.name}</b>
          <span className="mono faint small">
            {items.length} picture{items.length === 1 ? "" : "s"}
            {albums.length ? ` · ${albums.length} album${albums.length === 1 ? "" : "s"}` : ""}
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
          { label: other.to, onClick: () => (a.setList(artist.id, other.id), useStore.getState().toast(`${artist.name} is in ${other.label} now`, "ok")) },
          { label: "Merge with…", onClick: () => setMerging(true) },
          { separator: true },
          { label: "Remove…", danger: true, onClick: () => void remove() },
        ]}
        onClose={() => setMenu(null)}
      />
      {merging && <MergeWith artist={artist} onClose={() => setMerging(false)} />}
      <TileGrid
        items={items}
        memory={`m-artist-${artist.id}`}
        head={
          albums.length > 0 && (
            <div className="m-album-row">
              {albums.map((al) => (
                <AlbumCard key={al.key} album={al} onMenu={ignoreMenu} />
              ))}
            </div>
          )
        }
      />
    </>
  );
}

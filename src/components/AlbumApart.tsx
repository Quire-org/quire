import { useEffect } from "react";
import { Modal } from "./Modal";
import { albumPages, noteFilesMoved, useStore } from "../store";
import { albumArtistKey, useArtists } from "../artistsStore";
import { albumKeyOf, keptKey, typeOf, useTags } from "../tagsStore";
import { api } from "../lib/api";
import { fileInto } from "../lib/fileInto";
import { bucketOf, filedFolder } from "../lib/filing";
import { isTypingTarget } from "../lib/hotkeys";
import { steppedJob, stoppedLine } from "../lib/jobs";
import type { Album, Target } from "../lib/types";

/**
 * An album taken apart: its pages into a target as single pictures (filed by the day in a bucket),
 * with the album's tags and artist on each. The folder left empty goes. One Undo step makes it an
 * album again; what was kept for the album itself (its rating, its cover) waits for that.
 */
export async function takeApart(album: Album, target: Target): Promise<void> {
  const { root, library, toast } = useStore.getState();
  if (!root || !library) return;
  // The artist and tags first: as the pages move, the album's are no longer theirs.
  const [pages] = await Promise.all([albumPages(root, album), useTags.getState().load(), useArtists.getState().load()]);
  if (!pages.length || useStore.getState().root !== root) return;
  const data = useTags.getState().data;
  const places = new Set(data?.places ?? []);
  const tags = (data?.tags[keptKey(albumKeyOf(album.key))] ?? []).filter((id) => !places.has(typeOf(id)));
  const artist = useArtists.getState().doc?.items[keptKey(albumArtistKey(album.key))]?.[0];
  const { job, gate } = steppedJob({ title: `${album.name} into ${target.name}, as single pictures`, source: "Albums", total: pages.length });
  let done = 0;
  const filed = !!bucketOf(target, library.targets);
  try {
    const { moved, keys } = await fileInto(root, pages, filed ? filedFolder(target.path, new Date()) : target.path, filed, gate, (it) => job.update({ done: ++done, items: [{ key: it.key, name: it.name }] }));
    if (useStore.getState().root !== root) return;
    if (!keys.length) return void toast(`Stopped: ${album.name} stays an album`, "warn");
    // Pictures of their own now, in the lists already read too.
    const out = new Set(keys);
    useStore.setState((s) => ({ allItems: s.allItems.map((i) => (out.has(i.key) ? { ...i, albumKey: undefined } : i)) }));
    for (const t of tags) useTags.getState().setTag(keys, t, true);
    if (artist) {
      const has = useArtists.getState().doc?.items ?? {};
      const open = keys.filter((k) => !has[k]?.length);
      if (open.length) useArtists.getState().assign(open, artist);
    }
    noteFilesMoved(`${album.name} taken apart`, moved.map(([from, to]) => ({ from, to, dir: false })));
    if (keys.length === pages.length) await api.fsRemoveEmpty(root, album.path).catch(() => {});
    toast(keys.length < pages.length ? stoppedLine(keys.length, pages.length, `moved into ${target.name}`) : `${album.name}: ${keys.length} single picture${keys.length === 1 ? "" : "s"} in ${target.name}`, keys.length < pages.length ? "warn" : "ok");
  } catch (e) {
    toast(String(e), "error");
  } finally {
    job.finish();
    if (useStore.getState().root === root) {
      useStore.setState({ allStale: true, albumsLoaded: false });
      void useStore.getState().loadAlbums(true);
    }
  }
}

/** Where an album's pages go as single pictures: a target, by its key or a click. */
export function AlbumApart({ album, onClose }: { album: Album; onClose: () => void }) {
  const targets = useStore((s) => s.library?.targets) ?? [];
  const go = (t: Target) => {
    onClose();
    void takeApart(album, t);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      const t = targets.find((x) => x.hotkey && x.hotkey.toLowerCase() === e.key.toLowerCase());
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      go(t);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return (
    <Modal title={`${album.name} as single pictures`} onClose={onClose}>
      <p className="dim small">
        {album.count === 1 ? "Its one page moves" : `Its ${album.count} pages move`} out of the album, with the album&apos;s tags and artist. Undo makes it an album again.
      </p>
      <div className="targets">
        <span className="label">Into</span>
        {!targets.length && <span className="dim">No target folders yet: add one in Settings.</span>}
        {targets.map((t) => (
          <button key={t.id} className="btn primary target-btn" onClick={() => go(t)} title={bucketOf(t, targets) ? `${t.path}, filed by the day` : t.path}>
            {t.hotkey && <kbd className="kbd">{t.hotkey}</kbd>}
            {t.name}
          </button>
        ))}
      </div>
    </Modal>
  );
}

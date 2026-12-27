import { albumsComing, useStore } from "../store";

/**
 * An album's last page, with forward pressed on it: the viewer stops there rather than going round
 * to page 1, and says so, with what forward does now (`forward`: the key or gesture, in words).
 */
export function AlbumEnd({ forward }: { forward: string }) {
  const shown = useStore((s) => !!s.albumEnd && s.albumEnd === s.queue[s.index]?.key);
  const more = useStore((s) => s.index + 1 < s.queue.length);
  if (!shown) return null;
  return (
    <div className="album-end" role="status">
      {more || albumsComing() ? `End · ${forward} for the next album` : "End of the album"}
    </div>
  );
}

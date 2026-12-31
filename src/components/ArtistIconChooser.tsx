import { useEffect, useState } from "react";
import { ArrowLeft, Check, CircleNotch } from "@phosphor-icons/react";
import { Modal } from "./Modal";
import { FramingStage, FramingZoom, useFraming } from "./Framing";
import { api, canThumb, mediaUrl, thumbUrl } from "../lib/api";
import { useArtists, type LocalArtist } from "../artistsStore";
import { useStore } from "../store";
import type { MediaItem } from "../lib/types";

/** The icon kept, square (shown round), in pixels. */
const OUT = 512;

/**
 * An artist's icon cut from their art: one of their pictures (or an album's cover) picked, then a
 * circle placed on it, dragged and zoomed (wheel, slider, or + and −), with how it will look beside.
 */
export function ArtistIconChooser({ artist, pictures, onClose }: { artist: LocalArtist; pictures: MediaItem[]; onClose: () => void }) {
  const [picked, setPicked] = useState<MediaItem | null>(null);
  const root = useStore((s) => s.root);
  const art = pictures.filter((it) => it.kind === "image" || it.kind === "raw");
  return (
    <Modal title={`An icon for ${artist.name}`} onClose={onClose} wide>
      {picked ? (
        <CircleCrop artist={artist} item={picked} onBack={() => setPicked(null)} onDone={onClose} />
      ) : (
        <div className="icon-pick">
          <p className="small dim">Pick one of their pictures, then place the circle on it.</p>
          {art.length ? (
            <div className="icon-pick-grid">
              {art.slice(0, 300).map((it) => (
                <button key={it.key} className="icon-pick-tile" onClick={() => setPicked(it)} title={it.name}>
                  <img src={root && canThumb(it) ? thumbUrl(root, it, 120) : mediaUrl(it)} alt="" loading="lazy" draggable={false} />
                </button>
              ))}
            </div>
          ) : (
            <div className="dim small">None of their pictures are in the library yet: give them some, then cut an icon from one.</div>
          )}
          {artist.avatarChosen && (
            <div className="row">
              <button className="btn sm ghost" onClick={() => (void useArtists.getState().setIcon(artist.id, null), onClose())}>
                {artist.links.length ? `Their ${artist.links[0].platform} icon again` : "No icon"}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function CircleCrop({ artist, item, onBack, onDone }: { artist: LocalArtist; item: MediaItem; onBack: () => void; onDone: () => void }) {
  const [pic, setPic] = useState<{ url: string; bmp: ImageBitmap } | null>(null);
  const [saving, setSaving] = useState(false);

  // The whole picture, read once: shown, and drawn from when the icon is kept.
  useEffect(() => {
    const root = useStore.getState().root;
    if (!root) return;
    let alive = true;
    let url = "";
    let held: ImageBitmap | null = null;
    void api
      .readMediaImage(root, item.primary)
      .then(async (bytes) => {
        const blob = new Blob([bytes]);
        const bmp = await createImageBitmap(blob);
        if (!alive) return bmp.close();
        held = bmp;
        url = URL.createObjectURL(blob);
        setPic({ url, bmp });
      })
      .catch((e) => useStore.getState().toast(`That picture couldn't be read: ${String(e)}`, "error"));
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
      // A decoded picture is held by the browser until closed.
      held?.close();
    };
  }, [item.primary]);

  const framing = useFraming({
    size: pic && { w: pic.bmp.width, h: pic.bmp.height },
    // Filling the circle, its middle across and its upper part down (where a face mostly is).
    start: ({ w, h }) => ({ side: Math.min(w, h), x: Math.max(0, w - h) / 2, y: Math.max(0, h - w) * 0.25 }),
    onEnter: () => void keep(),
  });

  const keep = async () => {
    const s = framing.square;
    if (!pic || !s || saving) return;
    setSaving(true);
    try {
      const c = document.createElement("canvas");
      c.width = c.height = OUT;
      const ctx = c.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(pic.bmp, s.x, s.y, s.side, s.side, 0, 0, OUT, OUT);
      const blob = await new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("the icon couldn't be made"))), "image/jpeg", 0.9));
      await useArtists.getState().setIcon(artist.id, blob);
      onDone();
    } catch (e) {
      useStore.getState().toast(String(e), "error");
      setSaving(false);
    }
  };

  return (
    <div className="icon-crop">
      <FramingStage framing={framing} round>
        {(style) => (pic ? <img src={pic.url} alt="" draggable={false} style={style} /> : <CircleNotch className="spin" />)}
      </FramingStage>
      <div className="icon-crop-side">
        <div className="icon-crop-previews">
          {[96, 40, 22].map((size) => (
            <span key={size} className="icon-crop-preview" style={{ width: size, height: size }}>
              {pic && <img src={pic.url} alt="" draggable={false} style={framing.shown(size)} />}
            </span>
          ))}
        </div>
        <FramingZoom framing={framing} />
        <p className="small dim">Drag to move the picture under the circle; the wheel, the slider or + and − zoom.</p>
        <span className="grow" />
        <div className="row">
          <button className="btn sm ghost" onClick={onBack}>
            <ArrowLeft /> Another picture
          </button>
          <span className="grow" />
          <button className="btn sm primary" disabled={!framing.square || saving} onClick={() => void keep()}>
            {saving ? <CircleNotch className="spin" /> : <Check />} Use as icon <kbd className="kbd">⏎</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

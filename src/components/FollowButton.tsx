import { useEffect, useRef, useState } from "react";
import { CaretDown, Check, CircleNotch, Plus } from "@phosphor-icons/react";
import { Popover } from "./Popover";
import { finder, useFinders } from "../plugins/find";
import { useStore } from "../store";
import { useArtists } from "../artistsStore";
import { useMayGoOnline } from "../lib/online";

/** Known by the library's artists too, whose lists go by it. */
const note = (pluginId: string, artistId: string, followed: boolean) => {
  const platform = useFinders.getState().finders[pluginId]?.platform;
  if (platform) useArtists.getState().noteFollowed(platform, artistId, followed);
};

/**
 * Follow an artist on their platform, or stop: Follow follows publicly, its menu privately (only you
 * see it); Following, pointed at, says Unfollow. Shown only where the platform's plugin can follow.
 * Without `followed` known, the platform is asked once. `site`: on that one of a platform's several
 * sites (else the one shown).
 */
export function FollowButton({ pluginId, artistId, name, followed, onChange, site }: { pluginId: string; artistId: string; name: string; followed?: boolean; onChange?: (followed: boolean) => void; site?: string }) {
  const can = useFinders((s) => !!s.finders[pluginId]?.follows);
  // Asking the platform goes online, so it waits for Connect, and asks again once that is given.
  const may = useMayGoOnline(pluginId);
  const [now, setNow] = useState<boolean | null>(followed ?? null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    // Another artist or platform: what was known of the last is dropped.
    setMenu(false);
    if (followed !== undefined) return (note(pluginId, artistId, followed), setNow(followed));
    setNow(null);
    if (!can || !may) return;
    let live = true;
    finder.artist(pluginId, { id: artistId, ...(site ? { site } : {}) }).then(
      (a) => live && (note(pluginId, artistId, a.followed), setNow(a.followed)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [pluginId, artistId, followed, can, may, site]);
  // The artist an answer was asked for: it is dropped when the button has moved on to another.
  const who = useRef("");
  who.current = `${pluginId}\n${site ?? ""}\n${artistId}`;
  if (!can || now === null) return null;

  const set = async (follow: boolean, only = false) => {
    const asked = who.current;
    setMenu(false);
    setBusy(true);
    try {
      const is = await finder.follow(pluginId, { id: artistId, follow, private: only, ...(site ? { site } : {}) });
      note(pluginId, artistId, is);
      if (who.current === asked) setNow(is);
      onChange?.(is);
      useStore.getState().toast(is ? `Following ${name}${only ? " privately" : ""}` : `Not following ${name} any more`, "ok");
    } catch (e) {
      useStore.getState().toast(String(e).replace(/^Error: /, ""), "error");
    } finally {
      setBusy(false);
    }
  };

  if (now)
    return (
      <button className="btn sm follow-btn following" disabled={busy} onClick={() => void set(false)} title={`Stop following ${name}`}>
        {busy ? <CircleNotch className="spin" /> : <Check />}
        <span className="follow-is">Following</span>
        <span className="follow-stop">Unfollow</span>
      </button>
    );
  return (
    <span className="btn-group follow-btn">
      <button className="btn sm primary" disabled={busy} onClick={() => void set(true)} title={`Follow ${name}`}>
        {busy ? <CircleNotch className="spin" /> : <Plus />} Follow
      </button>
      <Popover
        open={menu}
        onClose={() => setMenu(false)}
        width={220}
        trigger={
          <button className="btn sm primary caret" disabled={busy} onClick={() => setMenu(!menu)} title="Follow privately">
            <CaretDown />
          </button>
        }
      >
        <div className="pop-list">
          <button className="btn sm ghost" onClick={() => void set(true, true)}>
            Follow privately
          </button>
        </div>
        <div className="small dim">Only you see that you follow them.</div>
      </Popover>
    </span>
  );
}

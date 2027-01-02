import { useEffect, useState } from "react";
import { Check } from "@phosphor-icons/react";
import { finder, useFinders } from "../plugins/find";
import { noteFollowed } from "../lib/followNote";
import { useMayGoOnline } from "../lib/online";

/**
 * "Following", by the name of an artist followed on their platform; nothing by one who isn't.
 * `followed`: as the platform said with the work; left out, it is asked about them.
 */
export function FollowedMark({ pluginId, artistId, name, followed }: { pluginId: string; artistId: string; name: string; followed?: boolean }) {
  const can = useFinders((s) => !!s.finders[pluginId]?.follows);
  const may = useMayGoOnline(pluginId);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    setAsked(false);
    if (followed !== undefined) return noteFollowed(pluginId, artistId, followed);
    if (!can || !may) return;
    let live = true;
    finder.artist(pluginId, { id: artistId }).then(
      (a) => live && (noteFollowed(pluginId, artistId, a.followed), setAsked(a.followed)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [pluginId, artistId, followed, can, may]);
  if (!(followed ?? asked)) return null;
  return (
    <span className="find-followed small" title={`You follow ${name}`}>
      <Check /> Following
    </span>
  );
}

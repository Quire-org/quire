import { useFinders } from "../plugins/find";
import { useArtists } from "../artistsStore";

/** Whether an artist is followed on a plugin's platform, known by the library's artists too, whose lists go by it. `said`: the reader followed them, or stopped, just now. */
export function noteFollowed(pluginId: string, artistId: string, followed: boolean, said = false) {
  const platform = useFinders.getState().finders[pluginId]?.platform;
  if (platform) useArtists.getState().noteFollowed(platform, artistId, followed, said);
}

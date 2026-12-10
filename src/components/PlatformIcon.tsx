import { lazy, Suspense } from "react";
import { MagnifyingGlass } from "@phosphor-icons/react";

// The part that reads Find's store loads when an icon is given by address, so the phone's first load goes without it.
const Fetched = lazy(() => import("./PlatformIconFetched"));

/**
 * A platform's (or one of its sites') own icon: one its plugin brings along as it is, else the one
 * kept with the library, else fetched through the plugin (and kept, so it shows while Quire
 * waits to go online); Find's mark until it has come, or when it has none.
 */
export function PlatformIcon({ pluginId, url, size = 16 }: { pluginId: string; url: string | null; size?: number }) {
  if (url?.startsWith("data:image/")) return <img className="platform-icon" src={url} alt="" width={size} height={size} draggable={false} />;
  const mark = <MagnifyingGlass size={size} />;
  // With no address there is nothing to fetch: Find's mark, as before.
  if (!url) return mark;
  return (
    <Suspense fallback={mark}>
      <Fetched pluginId={pluginId} url={url} size={size} />
    </Suspense>
  );
}

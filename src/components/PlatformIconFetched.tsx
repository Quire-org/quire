import { useEffect } from "react";
import { MagnifyingGlass } from "@phosphor-icons/react";
import { keepFetchedIcon, useFind, useFindImage } from "../findStore";

/** A platform icon given by address: the one kept with the library, else fetched through its plugin and kept. */
export default function PlatformIconFetched({ pluginId, url, size }: { pluginId: string; url: string | null; size: number }) {
  const kept = useFind((f) => (url ? f.icons[url] : undefined));
  const img = useFindImage(pluginId, kept ? null : url);
  useEffect(() => {
    if (url && img.src && !kept) keepFetchedIcon(url, img.src);
  }, [url, img.src, kept]);
  const src = kept ?? img.src;
  return src ? <img className="platform-icon" src={src} alt="" width={size} height={size} draggable={false} /> : <MagnifyingGlass size={size} />;
}

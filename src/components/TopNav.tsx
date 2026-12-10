import { lazy, Suspense } from "react";
import { Books, Tag as TagIcon, CaretLeft, CaretRight, Copy, FolderOpen, SquaresFour, SlidersHorizontal, BookOpen, UsersThree, MagnifyingGlass, PaintBrush } from "@phosphor-icons/react";
import { useStore, type Screen } from "../store";
import { QuireMark } from "./QuireMark";
import { MobileTop } from "../mobile/TopBar";
import { IS_MOBILE } from "../lib/platform";

export const LABEL: Record<string, string> = { viewer: "Sort", browse: "Browse", albums: "Albums", dupes: "Duplicates", files: "Files", tags: "Tags", people: "People", artists: "Artists", find: "Find", activity: "Activity", scrapbook: "Scrapbook" };

/** The screens in three groups: the bar shows the open group as a menu, and that group's screens beside it. */
export const GROUPS: { name: string; screens: Screen[] }[] = [
  { name: "Library", screens: ["viewer", "browse", "files", "dupes"] },
  { name: "Collections", screens: ["albums", "tags", "people", "artists", "scrapbook"] },
  { name: "Find", screens: ["find"] },
];
/** Each screen as the bar shows it: its name, key and icon, and how to get there. */
export const SCREENS: Partial<Record<Screen, ScreenInfo>> = {
  viewer: { label: "Sort", key: "Esc", icon: <SlidersHorizontal />, go: () => useStore.getState().openSortQueue() },
  browse: { label: "Browse", key: "B", icon: <SquaresFour />, go: () => useStore.getState().openBrowse() },
  files: { label: "Files", key: "E", icon: <FolderOpen />, go: () => useStore.getState().openFiles() },
  dupes: { label: "Duplicates", key: "D", icon: <Copy />, go: () => useStore.getState().openDupes() },
  albums: { label: "Albums", key: "A", icon: <Books />, go: () => useStore.getState().openAlbums() },
  tags: { label: "Tags", key: "L", icon: <TagIcon />, go: () => useStore.getState().openTags() },
  people: { label: "People", key: "P", icon: <UsersThree />, go: () => useStore.getState().openPeople() },
  artists: { label: "Artists", key: "W", icon: <PaintBrush />, go: () => useStore.getState().openArtists() },
  scrapbook: { label: "Scrapbook", key: "K", icon: <BookOpen />, go: () => useStore.getState().openScrapbook() },
  find: { label: "Find", icon: <MagnifyingGlass />, go: () => useStore.getState().openFind() },
};

/** The head of every list screen: the navigation bar on a computer, on a phone or tablet its own. */
export function TopNav(props: { current: Screen; children?: React.ReactNode; bar?: React.ReactNode }) {
  return IS_MOBILE ? (
    <MobileTop {...props} />
  ) : (
    <Suspense fallback={<div className="topnav" />}>
      <DesktopNav {...props} />
    </Suspense>
  );
}

// The computer's bar reads Find's store, which the phone's first load goes without: it loads when the bar is first drawn.
const DesktopNav = lazy(() => import("./TopNavDesktop"));

export type ScreenInfo = { label: string; key?: string; icon: React.ReactNode; go: () => void };

/** The name in the bar: it goes to the library's Home (⇧H). */
export function BrandHome({ current }: { current: Screen }) {
  const root = useStore((x) => x.root);
  const here = current === "home";
  return (
    <button className={`brand brand-home ${here ? "on" : ""}`} aria-current={here ? "page" : undefined} disabled={!root} onClick={() => useStore.getState().openHome()} aria-label="Quire" title="Home (⇧H)">
      <QuireMark className="brand-mark" />
      UIRE
    </button>
  );
}

/** Small tab on the sidebar's edge that collapses or restores it. */
export function SideToggle() {
  const collapsed = useStore((st) => st.sideCollapsed);
  const toggle = useStore((st) => st.toggleSide);
  return (
    <button className={`side-toggle ${collapsed ? "collapsed" : ""}`} onClick={toggle} title={collapsed ? "Show the sidebar" : "Hide the sidebar (H hides the top bar too)"}>
      {collapsed ? <CaretRight /> : <CaretLeft />}
    </button>
  );
}

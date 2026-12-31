import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ask } from "../components/Confirm";
import { clearStats, useStatsDoc } from "../lib/stats";
import { useStore } from "../store";
import { api } from "../lib/api";
import { notForAlbums, notForTarget, pickLibraryFolder } from "../components/FolderBrowser";
import { AsPage } from "../components/Modal";
import { OptionRow } from "../components/OptionRow";
import { themes } from "../themes";
import { ModePicker, ThemeSwatch } from "../components/ThemeSwatch";
import { Select } from "../components/Select";
import { useHome } from "../home/store";
import type { HomeDoc } from "../home/board";
import { RESERVED_KEYS, dialogOpen, isEnter, isTypingTarget } from "../lib/hotkeys";
import { bucketOf } from "../lib/filing";
import { CAN_FEEL, haptic, useHaptics } from "../lib/haptics";
import { CUES, cue, useSounds } from "../lib/sounds";
import { formatBytes, tailPath } from "../lib/format";
import { ArrowCircleUp, ArrowsClockwise, CaretLeft, Plugs, SpeakerHigh, BookOpen, CloudArrowUp, Cpu, Eye, FolderMinus, FolderOpen, FolderPlus, Folders, HardDrive, LockKey, MagnifyingGlass, PuzzlePiece, Smiley, Tray, Trash as TrashIcon, X } from "@phosphor-icons/react";
import { kindFromTags, usePeople } from "../peopleStore";
import { useTags } from "../tagsStore";
import { useOnline } from "../lib/online";
import { followApp } from "../lib/librarySettings";
import { useFinders } from "../plugins/find";
import type { TrashInfo } from "../lib/types";
import { Trash } from "./Trash";
import { Drive } from "./Drive";
import { Backup } from "./Backup";
import { VaultDialog } from "./VaultDialog";
import { FIX_PLACES, type Fix } from "../scrapbook/model";
import { PluginsDialog } from "./PluginsDialog";
import { LocalModels } from "./LocalModels";
import { Updates } from "./Updates";
import { useUpdateCount } from "../lib/updates";
import { IS_MOBILE, useShell } from "../lib/platform";
import { MobileVault } from "../mobile/Vault";

type Page = "folders" | "import" | "trash" | "viewing" | "faces" | "plugins" | "online" | "models" | "backup" | "drive" | "vault" | "updates";
type Flag = "trashOpen" | "pluginsOpen" | "modelsOpen" | "backupOpen" | "driveOpen" | "vaultOpen" | "updatesOpen";

/** Pages that were dialogs of their own: still opened by their flag (from anywhere in the app), shown here. */
const FLAGS: [Page, Flag][] = [
  ["trash", "trashOpen"],
  ["plugins", "pluginsOpen"],
  ["models", "modelsOpen"],
  ["backup", "backupOpen"],
  ["drive", "driveOpen"],
  ["vault", "vaultOpen"],
  ["updates", "updatesOpen"],
];
const NONE = Object.fromEntries(FLAGS.map(([, f]) => [f, false])) as Record<Flag, false>;

/** The pages, in their groups, with the words that find each one. */
const GROUPS: { label: string; pages: { id: Page; label: string; icon: ReactNode; words: string }[] }[] = [
  {
    label: "Library",
    pages: [
      { id: "folders", label: "Folders", icon: <Folders />, words: "target folders hotkeys album folders sort" },
      { id: "import", label: "Bringing in", icon: <Tray />, words: "import organise card phone buckets duplicates" },
      { id: "trash", label: "Trash", icon: <TrashIcon />, words: "deleted restore empty" },
    ],
  },
  { label: "Viewing", pages: [{ id: "viewing", label: "Look and reading", icon: <Eye />, words: "theme image fit fill crop page turns albums animation series together burst bursts choose cull opens on home sort where you were start sound sounds audio volume click menu viewing statistics log history clear" }] },
  { label: "People", pages: [{ id: "faces", label: "Faces", icon: <Smiley />, words: "people face scan leave out folders photos drawings characters buckets" }] },
  {
    label: "Add-ons",
    pages: [
      { id: "plugins", label: "Plugins", icon: <PuzzlePiece />, words: "install extensions github" },
      { id: "online", label: "Going online", icon: <Plugs />, words: "internet network offline mobile data wifi connect ask find platforms" },
      { id: "models", label: "Local models", icon: <Cpu />, words: "download models engine tagger" },
    ],
  },
  {
    label: "Safety",
    pages: [
      { id: "backup", label: "Backup", icon: <CloudArrowUp />, words: "copy drive" },
      { id: "drive", label: "Drive health", icon: <HardDrive />, words: "disk smart check" },
      { id: "vault", label: "Vault", icon: <LockKey />, words: "encrypt passphrase lock idle away minutes boards" },
    ],
  },
  { label: "App", pages: [{ id: "updates", label: "Updates", icon: <ArrowCircleUp />, words: "update version new release download restart check plugins extensions github" }] },
];

/**
 * A recovery code shown once (see `vaultCode`) and not yet ticked as saved: Settings stays on it, and
 * says why. True when it does.
 */
function codeWaits(): boolean {
  const st = useStore.getState();
  if (!st.vaultCode || st.vaultCode.root !== st.root) return false;
  st.toast("Save the new recovery code first, and tick that you have: it is shown only this once.", "warn");
  return true;
}

/** The pages a phone or tablet has. */
const MOBILE_PAGES: Page[] = ["viewing", "trash", "vault", "plugins", "online"];
/** The pages there are with no library open (from the start card): the app's own settings, and what is this computer's anyway. */
const NO_LIBRARY: Page[] = ["viewing", "plugins", "updates"];
const only = (pages: Page[]) => (groups: typeof GROUPS) => groups.map((g) => ({ ...g, pages: g.pages.filter((p) => pages.includes(p.id)) })).filter((g) => g.pages.length);
const PAGES = IS_MOBILE ? only(MOBILE_PAGES)(GROUPS) : GROUPS;
const PAGES_NO_LIBRARY = only(NO_LIBRARY)(PAGES);

/**
 * Settings: a screen of its own, the topics listed on the left (found by typing), one page each on
 * the right. Trash, Plugins, Local models, Backup, Drive health, Vault and Updates are pages here too, opened
 * from anywhere in the app by their own flag. Esc closes it. With no library open it has the pages
 * that need none, and what is changed there is the app's own (see lib/librarySettings).
 */
export function Settings() {
  const s = useStore();
  const pages = s.library ? PAGES : PAGES_NO_LIBRARY;
  // A page opened by its flag that this screen has none of (no library open): its first stands instead.
  const flaggedPage = FLAGS.find(([, f]) => s[f])?.[0];
  const flagged = flaggedPage && pages.some((g) => g.pages.some((p) => p.id === flaggedPage)) ? flaggedPage : undefined;
  const follows = !!s.library?.settings?.follow;
  const [chosen, setOwn] = useState<Page>(IS_MOBILE || !s.library ? "viewing" : "folders");
  // A library closing or opening under it: a page it no longer has gives way to its first.
  const own = pages.some((g) => g.pages.some((p) => p.id === chosen)) ? chosen : pages[0].pages[0].id;
  const page = flagged ?? own;
  // A phone's list of pages is a screen of its own, the one Settings opens on (unless it was opened
  // at a page: Drive health from elsewhere, say); a page goes back to it.
  const [navOpen, setNavOpen] = useState(IS_MOBILE && !flagged);
  const [q, setQ] = useState("");
  const updateCount = useUpdateCount();
  const close = () => codeWaits() || s.set({ settingsOpen: false, ...NONE });
  const go = (p: Page) => {
    if (codeWaits()) return;
    const flag = FLAGS.find(([x]) => x === p)?.[1];
    s.set({ settingsOpen: true, ...NONE, ...(flag ? { [flag]: true } : {}) });
    if (!flag) setOwn(p);
    setNavOpen(false);
  };

  // Open as Settings whichever way it was opened, so the screens behind leave their keys alone.
  useEffect(() => {
    if (!useStore.getState().settingsOpen) useStore.getState().set({ settingsOpen: true });
  });

  const screen = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Esc in a text field ends the typing; a dialog or menu over Settings has its own Esc.
      if (e.key !== "Escape" || isTypingTarget(e.target) || dialogOpen(screen.current)) return;
      e.preventDefault();
      if (codeWaits()) return;
      useStore.getState().set({ settingsOpen: false, ...NONE });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const needle = q.trim().toLowerCase();
  const groups = pages.map((g) => ({ ...g, pages: g.pages.filter((p) => !needle || `${g.label} ${p.label} ${p.words}`.toLowerCase().includes(needle)) })).filter((g) => g.pages.length);
  const title = pages.flatMap((g) => g.pages).find((p) => p.id === page)?.label ?? "";
  // A phone's list is a screen of its own, with no page open beside it to mark.
  const listOnly = useShell() === "phone" && navOpen;

  return (
    // On a phone or tablet it lies over the screen it was opened from, whose keys must leave it alone
    // (Esc here closes Settings, not the picture behind it).
    <div ref={screen} className={`settings-screen ${navOpen ? "nav-open" : ""}`} role="dialog" aria-label="Settings" data-layer={IS_MOBILE ? "" : undefined}>
      {IS_MOBILE && (
        <button className="m-icon settings-menu" aria-label="All settings" onClick={() => codeWaits() || setNavOpen(true)}>
          <CaretLeft />
        </button>
      )}
      <aside className="settings-nav">
        <h2 className="settings-nav-head">
          Settings
          {IS_MOBILE && (
            <button className="m-icon settings-nav-close" aria-label="Close settings" onClick={close}>
              <X />
            </button>
          )}
        </h2>
        <label className="settings-find">
          <MagnifyingGlass />
          <input
            className="input"
            placeholder="Find a setting"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isEnter(e) && groups[0]) go(groups[0].pages[0].id);
              if (e.key === "Escape") q ? setQ("") : close();
            }}
          />
        </label>
        <nav className="settings-list">
          {groups.map((g) => (
            <div key={g.label} className="settings-group">
              <div className="label">{g.label}</div>
              {g.pages.map((p) => (
                <button key={p.id} className={`btn sm ${page === p.id && !listOnly ? "active" : "ghost"}`} onClick={() => go(p.id)}>
                  {p.icon} {p.label}
                  {p.id === "updates" && updateCount > 0 && <span className="update-dot" aria-label={`${updateCount} waiting`} />}
                </button>
              ))}
            </div>
          ))}
          {!groups.length && <div className="dim small">No setting is called that.</div>}
        </nav>
        {s.root ? (
          <div className="settings-folder">
            <span className="faint mono small ellipsis" title={s.root}>
              {tailPath(s.root, 2)}
            </span>
            <label className="check side-row" title="On: this library uses the app's settings (the ones on the start card), and what you change here changes them. Its own are put aside, and come back when this is turned off.">
              <input type="checkbox" checked={follows} onChange={(e) => followApp(e.target.checked)} /> Use the app's settings
            </label>
            <span className="dim small">{follows ? "What you change here changes the app's own, except viewing statistics and where the library opens: those stay the library's." : "What you set here stays with this library. The rest is the app's."}</span>
            <div className="row">
              <button className="btn sm" onClick={() => void s.rescan()} title="Read the folder again">
                <ArrowsClockwise /> Rescan
              </button>
              <button className="btn sm ghost" onClick={() => codeWaits() || s.closeRoot()}>
                Close folder
              </button>
            </div>
          </div>
        ) : (
          <div className="settings-folder">
            <span className="dim small">No library is open. These are the app's own settings: a library uses them for whatever was never set in it. The rest of Settings comes with a library.</span>
          </div>
        )}
      </aside>
      <button className="btn sm ghost settings-close" onClick={close} title="Close (Esc)">
        <X /> <kbd className="kbd">Esc</kbd>
      </button>
      <main className="settings-page">
        <h1>{title}</h1>
        <AsPage.Provider value={true}>
          {page === "folders" && <FoldersPage />}
          {page === "import" && <ImportPage />}
          {page === "trash" && <TrashPage />}
          {page === "viewing" && <ViewingPage />}
          {page === "faces" && (
            <>
              <FacesPage />
              <hr className="rule" />
              <FolderKinds />
            </>
          )}
          {page === "plugins" && <PluginsDialog />}
          {page === "online" && <OnlinePage />}
          {page === "models" && <LocalModels />}
          {page === "backup" && <Backup />}
          {page === "drive" && <Drive />}
          {page === "vault" && (IS_MOBILE ? <MobileVault /> : <VaultDialog />)}
          {page === "updates" && <Updates />}
        </AsPage.Provider>
      </main>
    </div>
  );
}

function FoldersPage() {
  const s = useStore();
  const targets = s.library?.targets ?? [];
  const add = async () => {
    const dir = await pickLibraryFolder({ title: "Choose a target folder", start: s.lastTargetParent ?? s.root, outside: true, why: notForTarget(s.library, s.root ?? "") });
    if (dir) s.addTarget(dir);
  };
  const addAlbumRoot = async () => {
    const dir = await pickLibraryFolder({ title: "Choose a folder whose subfolders are albums", outside: true, why: notForAlbums(s.library, s.root ?? "") });
    if (dir) s.addAlbumRoot(dir);
  };
  const setHotkey = (id: string, raw: string) => {
    const k = raw.trim().toLowerCase().slice(-1);
    if (k && RESERVED_KEYS.has(k)) {
      s.toast(`"${k}" is reserved by the viewer`, "warn");
      return;
    }
    if (k && targets.some((t) => t.id !== id && t.hotkey === k)) {
      s.toast(`"${k}" is already used`, "warn");
      return;
    }
    s.updateTarget(id, { hotkey: k });
  };
  return (
    <>
      <section>
        <div className="sec-head">
          <h3>Target folders</h3>
          <button className="btn primary sm" onClick={() => void add()}>
            <FolderPlus /> Add folder
          </button>
        </div>
        {targets.length === 0 && <p className="dim">Add the folders you want to sort into. Each gets a hotkey.</p>}
        <div className="target-list">
          {targets.map((t) => (
            <div key={t.id} className="target-row">
              <input className="input hot" value={t.hotkey} maxLength={1} onChange={(e) => setHotkey(t.id, e.target.value)} title="Hotkey" />
              <input className="input name" value={t.name} onChange={(e) => s.updateTarget(t.id, { name: e.target.value })} title="Display name" />
              <span className="mono faint path" title={t.path}>
                {tailPath(t.path, 3)}
              </span>
              {RESERVED_KEYS.has(t.hotkey.toLowerCase()) ? (
                <span className="small warn-text" title="The viewer's own key wins, so this one moves nothing">
                  {t.hotkey.toUpperCase()} is the viewer's: choose another key
                </span>
              ) : (
                <span className="small faint" title={bucketOf(t, targets) ? "Filed by the year and day it goes in, in this folder or a folder of yours in it (⇧ and its key)" : undefined}>
                  {bucketOf(t, targets) ? "by the day" : ""}
                </span>
              )}
              <button className="btn sm danger" onClick={() => s.removeTarget(t.id)} title="Remove (files stay where they are)">
                Remove
              </button>
            </div>
          ))}
        </div>
      </section>
      <hr className="rule" />
      <section>
        <div className="sec-head">
          <h3>Album folders</h3>
          <button className="btn sm" onClick={() => void addAlbumRoot()}>
            + Add album folder
          </button>
        </div>
        <p className="dim small">Each subfolder of an album folder is an album: kept out of the grid and the queue, rated and moved as a whole.</p>
        <div className="target-list">
          {(s.library?.albumRoots ?? []).map((r) => (
            <div key={r} className="side-row">
              <span className="mono faint small ellipsis grow" title={r}>
                {r}
              </span>
              <button className="btn sm danger" onClick={() => s.removeAlbumRoot(r)}>
                Remove
              </button>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

/** A page with only a choice or two: big cards in the middle of the page's room. */
function Cards({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="settings-cards-page">
      <div className="settings-cards">{children}</div>
      {note && <p className="faint small">{note}</p>}
    </div>
  );
}

function Card({ icon, title, text, primary, onClick }: { icon: ReactNode; title: string; text: string; primary?: boolean; onClick: () => void }) {
  return (
    <button className={`settings-card ${primary ? "primary" : ""}`} onClick={onClick}>
      <span className="settings-card-icon">{icon}</span>
      <b>{title}</b>
      <span className="dim small">{text}</span>
    </button>
  );
}

function ImportPage() {
  const s = useStore();
  return (
    <Cards note="Import is in Files too.">
      <Card primary icon={<Tray />} title="Import…" text="From a card, a phone or any folder: into a bucket (an event, or the day's folder) or as an album. Exact duplicates are checked first." onClick={() => s.set({ settingsOpen: false, importOpen: {} })} />
      <Card icon={<FolderOpen />} title="Organise what's here…" text="Your folders as they are now, into buckets: each kept whole, or imported picture by picture." onClick={() => s.set({ settingsOpen: false, organiseOpen: true })} />
    </Cards>
  );
}

function TrashPage() {
  const s = useStore();
  const [trash, setTrash] = useState<TrashInfo | null>(null);
  useEffect(() => {
    if (s.root && s.library) api.trashInfo(s.root, s.library).then(setTrash).catch(() => {});
  }, [s.root, s.library]);
  return (
    <>
      <p className="dim">
        Deleted items go to <span className="mono">{s.library?.trashDir}</span> inside the opened folder.
        {trash && (
          <>
            {" "}
            Now <span className="mono">{trash.files}</span> files, <span className="mono">{formatBytes(trash.bytes)}</span>.
          </>
        )}
      </p>
      <Trash />
    </>
  );
}

/** Asking before going online (lib/online.ts): the library's or the app's own (lib/librarySettings), as the other settings are. */
function OnlinePage() {
  const o = useOnline();
  const finders = useFinders((f) => f.finders);
  const names = o.connected.platforms.map((id) => finders[id]?.name ?? id);
  const status = !o.settings.ask ? "Extensions go online whenever they need to." : o.connected.all ? "Connected: every platform." : names.length ? `Connected: ${names.join(", ")}.` : "Not connected: nothing goes online until you press Connect.";
  return (
    <>
      <p className="dim">{status}</p>
      <section className="settings-options">
        <OptionRow
          title="Ask before going online"
          info="On, nothing an extension fetches goes out until you press Connect (a library can ask first, but cannot stop the app's own asking): Find's searches, works and pictures, artists' pages on their platforms, the basket's pictures, saved searches checked for what is new, and extensions' own requests in the background. Where those would show, a Connect button stands instead. For mobile data or a public Wi-Fi."
          toggle={{ on: o.settings.ask, label: o.settings.ask ? "Asks" : "Off", onChange: (on) => o.set({ ask: on }) }}
        />
        {o.settings.ask && (
          <>
            <OptionRow
              title="Each platform on its own"
              info="On, Connect lets one platform go online and the others keep waiting. Off, one Connect is for all of them."
              toggle={{ on: o.settings.each, label: o.settings.each ? "Each" : "All at once", onChange: (on) => o.set({ each: on }) }}
            />
            <OptionRow
              title="Stay connected"
              info="Off, a connection lasts until the app closes, and the next start asks again. On, it lasts until you press Disconnect, across starts."
              toggle={{ on: o.settings.keep, label: o.settings.keep ? "Until Disconnect" : "Until the app closes", onChange: (on) => o.set({ keep: on }) }}
            />
            <OptionRow title="Disconnect now" info="Ends the connection: what goes online waits for Connect again." action={{ label: "Disconnect", onClick: o.disconnect, disabled: !o.connected.all && !o.connected.platforms.length }} />
          </>
        )}
      </section>
    </>
  );
}

function ViewingPage() {
  const s = useStore();
  const stats = s.library?.settings?.stats !== false;
  const haptics = useHaptics();
  // How much has been written to the log (its summary keeps count).
  const size = useStatsDoc()?.doc.bytes ?? null;
  const forget = async () => {
    if (!(await ask({ title: "Clear the viewing statistics", message: "Remove everything logged about what you looked at? It can't be brought back.", confirm: "Clear", danger: true }))) return;
    await clearStats().then(
      () => s.toast("The viewing statistics are cleared", "ok"),
      (e) => s.toast(`They couldn't be cleared: ${String(e)}`, "error"),
    );
  };
  const opensOn = useHome((h) => h.doc?.opensOn);
  return (
    <>
      <section>
        <h3>Theme</h3>
        <div className="theme-list">
          {themes.map((t) => (
            <ThemeSwatch key={t.id} theme={t} mode={s.mode} active={s.theme === t.id} onPick={s.setTheme} />
          ))}
        </div>
        <div className="theme-mode">
          <span className="dim">Each theme has a light and a dark side.</span>
          <ModePicker mode={s.themeMode} onPick={s.setThemeMode} />
        </div>
      </section>
      <hr className="rule" />
      <section className="settings-options">
        {s.library && opensOn && (
          <OptionRow
            title="The library opens on"
            info="Where you land when this library opens: its Home, Sort, or the list screen you last left (Browse, Albums, People and the like). Kept with the library, like its Home."
            control={
              <Select
                compact
                value={opensOn}
                onChange={(v) => useHome.getState().setOpensOn(v as HomeDoc["opensOn"])}
                options={[
                  { value: "home", label: "Home" },
                  { value: "sort", label: "Sort" },
                  { value: "last", label: "Where you were" },
                ]}
              />
            }
          />
        )}
        <OptionRow title="Pictures fill the screen" info="Off, the whole picture shows. On, it covers the screen and may be cropped at its edges. X switches it in the viewer." toggle={{ on: s.fitMode === "fill", label: s.fitMode === "fill" ? "Fill" : "Fit", onChange: () => s.toggleFit() }} />
        <OptionRow
          title="Page turns in albums"
          info={
            <>
              <BookOpen /> An album's pages turn as the theme's sticker book turns its own: a paper leaf, or a swipe in Night City. Forward goes the album's reading way, and turns asked for quickly go quicker.
            </>
          }
          toggle={{ on: s.pageTurns, label: s.pageTurns ? "On" : "Off", onChange: (on) => s.setPageTurns(on) }}
        />
        <SoundRows />
        {CAN_FEEL && (
          <OptionRow
            title="Haptics"
            info="Touches felt under the finger: a tick for a choice made or a page turned, a tap for a switch, more weight for a long press, a picture filed or one put in the trash. Nothing is felt with System Haptics off in the iPhone's own Settings, under Sounds & Haptics."
            toggle={{ on: haptics.on, label: haptics.on ? "On" : "Off", onChange: (on) => (haptics.set(on), on && haptic("medium")) }}
          />
        )}
        <OptionRow
          title="Keep series together"
          info="A series is a few pictures alike that you keep all of: a burst, glasses on and off, an artist's variations. Together, it is one tile in Browse, comes up whole in Sort and the viewer, and one target key files all of it. Apart, each picture comes on its own. Sort suggests series as you go, and Duplicates can keep a group as one."
          toggle={{ on: s.seriesTogether, label: s.seriesTogether ? "Together" : "Apart", onChange: (on) => s.setSeriesTogether(on) }}
        />
        <OptionRow
          title="Bursts"
          info="Shots taken a moment apart by one camera, to choose from: Sort brings up the whole burst, you keep the ones you want and the rest go to the trash (⌘Z brings them back). A burst is told by the time each shot was taken (and an iPhone's own burst mark), so pictures whose files don't say when they were taken are never one. This sets the longest pause between two shots of a burst."
          control={
            <Select
              compact
              value={String(s.burstGap)}
              onChange={(v) => s.setBurstGap(Number(v))}
              options={[
                { value: "0", label: "Off" },
                { value: "1", label: "1 second" },
                { value: "2", label: "2 seconds" },
                { value: "3", label: "3 seconds" },
                { value: "5", label: "5 seconds" },
              ]}
            />
          }
        />
        {s.library && (
          <>
            <OptionRow
              title="Viewing statistics"
              info="What you look at, noted with the library (inside its vault when it has one) and never sent anywhere: which pictures came up in Browse, which you opened and from where, how long each was looked at (only while the window is in front and someone is there), a video's place and how much of it played, how far each album was read. Info shows it for a picture or an album, and the Home's statistic block counts from it."
              toggle={{ on: stats, label: stats ? "Kept" : "Off", onChange: (on) => s.keepSettings({ stats: on }) }}
            />
            <OptionRow
              title="Clear the viewing statistics"
              info="Everything noted so far, gone for good: the log (its size is shown here) and what it adds up to. When each picture was last viewed (Recently viewed, Surprise me) is kept: that is apart from it. So are the answers you gave comparing pictures."
              control={
                <span className="row">
                  {size !== null && <span className="mono small dim">{formatBytes(size)}</span>}
                  <button className="btn sm" disabled={size === 0} onClick={() => void forget()}>
                    Clear
                  </button>
                </span>
              }
            />
          </>
        )}
        <OptionRow
          title="Pictures on boards"
          info="A picture of the library put on a Scrapbook board. A copy stays on the board whatever becomes of the picture, so you can keep only the board; pointing at the picture takes no room, follows it when it moves, and leaves a gap if it goes."
          toggle={{ on: s.boardPictures === "copy", label: s.boardPictures === "copy" ? "Keep a copy" : "Point at it", onChange: (on) => s.setBoardPictures(on ? "copy" : "link") }}
        />
        <OptionRow
          title="Held up on boards"
          info="How a new photo or note on a Scrapbook board is held up: pinned or taped, and where. Each one can be changed on its own afterwards."
          control={
            <Select
              compact
              value={s.boardFix ? `${s.boardFix.kind}:${s.boardFix.where}` : "none"}
              options={[{ value: "none", label: "Neither" }, ...(["pin", "tape"] as const).flatMap((kind) => FIX_PLACES.map((p) => ({ value: `${kind}:${p.id}`, label: `${kind === "pin" ? "Pinned" : "Taped"} · ${p.name.toLowerCase()}` })))]}
              onChange={(v) => s.setBoardFix(v === "none" ? null : { kind: v.split(":")[0] as Fix["kind"], where: v.split(":")[1] as Fix["where"] })}
            />
          }
        />
      </section>
    </>
  );
}

/** The app's sounds: menus' and sorting's, each on by itself, and how loud. */
function SoundRows() {
  const sounds = useSounds();
  const anyOn = sounds.menus || sounds.sorting;
  return (
    <>
      <OptionRow
        title="Menu sounds"
        info="A button pressed, a menu, list or dialog opening and closing, a switch flipped, something going wrong: quiet and low, a touch rather than a sound to notice. Each theme has its own: Night City muted synth, Midnight slow sweeps and a low chime, Cozy drops of water, Sunset rounded tones, Manga paper, Gallery and Ghost almost nothing. The sounds are Kenney's Interface Sounds (CC0), played lower and softened."
        toggle={{ on: sounds.menus, label: sounds.menus ? "On" : "Off", onChange: (on) => sounds.set({ menus: on }) }}
      />
      <OptionRow
        title="Sorting sounds"
        info="A rating given, a picture moved into a folder, one put in the trash, in the theme's sound."
        toggle={{ on: sounds.sorting, label: sounds.sorting ? "On" : "Off", onChange: (on) => sounds.set({ sorting: on }) }}
      />
      {anyOn && (
        <OptionRow
          title="Sound volume"
          control={
            <span className="row sound-volume">
              <input type="range" min={0} max={1} step={0.05} value={sounds.volume} onChange={(e) => sounds.set({ volume: Number(e.target.value) })} onPointerUp={() => cue(sounds.menus ? "select" : "rate", true)} aria-label="Sound volume" />
              <button type="button" className="btn sm ghost" data-own-sound onClick={() => CUES.forEach((c, i) => setTimeout(() => cue(c, true), i * 420))} title="Every sound of this theme, one after another">
                <SpeakerHigh /> Hear them
              </button>
            </span>
          }
        />
      )}
    </>
  );
}

function FacesPage() {
  const s = useStore();
  return (
    <Cards note="Faces are looked for in the whole library, once the tag index has nothing to do, with the face finders in Local models.">
      <Card
        icon={<FolderMinus />}
        title="Leave out folders…"
        text="Folders the face scan doesn't look in: strangers at a paid shoot, say."
        onClick={() => {
          s.set({ settingsOpen: false });
          usePeople.setState({ leaveOutOpen: true, open: null });
          s.openPeople();
        }}
      />
      <Card icon={<Cpu />} title="Face finders…" text="The models that find and tell faces apart, in Local models." onClick={() => s.set({ modelsOpen: true })} />
    </Cards>
  );
}

/**
 * Buckets and folders that say what their pictures are, for the face finders: photos (the Face
 * finder) or drawings (the Character finder), whatever the tag index takes them for. Changing one
 * looks again at the pictures that then go otherwise.
 */
function FolderKinds() {
  const doc = usePeople((p) => p.doc);
  const targets = useStore((s) => s.library?.targets);
  const all = useStore((s) => s.allItems);
  const tags = useTags((t) => t.data);
  useEffect(() => void usePeople.getState().load(), []);
  const kinds = doc?.kinds ?? {};
  // Buckets in the library first, then every folder in it.
  const buckets = (targets ?? []).filter((t) => t.bucket && !t.path.startsWith("/"));
  const folders = useMemo(() => {
    const dirs = new Set<string>();
    for (const i of all) {
      const parts = i.dir.split("/").filter(Boolean);
      for (let n = 1; n <= parts.length; n++) dirs.add(parts.slice(0, n).join("/"));
    }
    return [...dirs].sort();
  }, [all]);
  const nameOf = (f: string) => buckets.find((b) => b.path === f)?.name;
  const set = (next: Record<string, "photo" | "drawn">) => void usePeople.getState().setKinds(next);
  // A folder added says what the tag index takes most of its pictures for (photos, when it can't tell).
  const add = (f: string) => {
    let drawn = 0;
    let photo = 0;
    for (const i of all) {
      if (!i.key.startsWith(`${f}/`)) continue;
      const k = kindFromTags(tags, i.key);
      if (k === "drawn") drawn++;
      else if (k === "photo") photo++;
    }
    set({ ...kinds, [f]: drawn > photo ? "drawn" : "photo" });
  };
  const said = Object.keys(kinds).sort();
  return (
    <section className="folder-kinds">
      <div className="sec-head">
        <h3>Photos or drawings</h3>
        <Select
          compact
          searchable
          value=""
          onChange={(f) => f && add(f)}
          options={[
            { value: "", label: "Add a bucket or folder…" },
            ...buckets.filter((b) => !kinds[b.path]).map((b) => ({ value: b.path, label: `${b.name} · bucket` })),
            ...folders.filter((f) => !kinds[f] && !buckets.some((b) => b.path === f)).map((f) => ({ value: f, label: f, indent: f.split("/").length - 1 })),
          ]}
        />
      </div>
      <p className="dim small">
        Which face finder looks at a picture follows what the tag index takes it for: the Face finder for photos, the Character finder for drawings. Here a bucket or folder can say it for all its pictures instead (the deepest one that says wins). Info's Faces shows what a picture was taken for.
      </p>
      {said.length > 0 && (
        <div className="target-list">
          {said.map((f) => (
            <div key={f} className="side-row">
              <span className="ellipsis grow" title={f}>
                {nameOf(f) ? (
                  <>
                    {nameOf(f)} <span className="faint small">bucket</span>
                  </>
                ) : (
                  <span className="mono small">{f}</span>
                )}
              </span>
              <span className="btn-group">
                {(["photo", "drawn"] as const).map((k) => (
                  <button key={k} className={`btn sm ${kinds[f] === k ? "active" : "ghost"}`} onClick={() => kinds[f] !== k && set({ ...kinds, [f]: k })} title={k === "photo" ? "All its pictures are photos: the Face finder looks at them" : "All its pictures are drawings: the Character finder looks at them"}>
                    {k === "photo" ? "Photos" : "Drawings"}
                  </button>
                ))}
              </span>
              <button
                className="btn sm ghost"
                onClick={() => {
                  const { [f]: _gone, ...rest } = kinds;
                  set(rest);
                }}
                title="Let the tag index decide for its pictures again"
              >
                <X />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

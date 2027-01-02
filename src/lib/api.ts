import { invoke, convertFileSrc, Channel } from "@tauri-apps/api/core";
import { backendJob, childPause, startJob } from "./jobs";
import { isPdfPage } from "./pdf";
import type { Incoming } from "./filing";
import { open } from "@tauri-apps/plugin-dialog";
import { IS_MOBILE } from "./platform";
import { formatBytes } from "./format";
import type { DownloadProgress, EngineCatalog, FetchResponse, Inspected, Manifest, PluginInfo, UpdateCheck, StoreInfo } from "../plugins/types";
import type { AppBuild, AppUpdate, VaultAdopted, IndexModels, IndexProgress, IndexedItem, MediaInfo, TagData, TagIndexView, TagName, Album, AlbumRename, BackupOutcome, BackupPlan, BackupProgress, Benchmark, DirEntryInfo, DriveInfo, EditOp, EditResult, EditTools, Hardware, History, ImageHashResult, CaptureInfo, VaultEvent, VaultProgress, VaultProof, VaultStatus, Library, MediaItem, MoveResult, TrashInfo, VerifyProgress, VerifyResult, WipePlan, WipeProgress, WipeResult, AlbumGuess, FaceView, FacesSorted, VersionInfo, VersionLink } from "./types";

const nameOf = (rel: string) => rel.split("/").pop() ?? rel;
/** A vault job's progress, for Activity: by bytes, with the file it is on. */
const vaultJob = (p: VaultProgress) => ({ done: p.bytes, total: p.totalBytes, detail: `${p.done} of ${p.total} files`, items: p.current ? [{ key: p.current, name: nameOf(p.current) }] : [] });

/** A file-by-file backend command (vault, import) as an Activity job: progress in, Pause and Stop out. */
function vaultCommand(cmd: string, args: Record<string, unknown>, init: Parameters<typeof backendJob>[0], onProgress?: (p: VaultProgress) => void): Promise<number> {
  const { job, id } = backendJob(init);
  const ch = new Channel<VaultProgress>();
  ch.onmessage = (p) => {
    onProgress?.(p);
    job.update(vaultJob(p));
  };
  return invoke<number>(cmd, { ...args, job: id, onProgress: ch }).finally(job.finish);
}

/** A backend command over many files as an Activity job counting files (Pause and Stop out). */
const formatMB = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;

/** Who is signed in to GitHub. */
export interface GitHubStatus {
  login: string | null;
}

export interface GitHubRepo {
  fullName: string;
  private: boolean;
  description: string | null;
  htmlUrl: string;
}

/** A GitHub sign-in begun: the code to approve, and where. */
export interface GitHubCode {
  userCode: string;
  verificationUri: string;
  deviceCode: string;
  interval: number;
  expiresIn: number;
}

/** A pick for find_download: its files, or an animation's frames. */
export interface FindDownload {
  key: string;
  files: { url: string; name: string }[];
  animation?: { zip: string; name: string; frames: { file: string; delay: number }[] };
}

/** A plugin coming from GitHub, in Activity (`show`; one from a folder is used where it is, at once). */
function pluginDownload(title: string, show: boolean, run: (job: string | null) => Promise<Manifest>): Promise<Manifest> {
  if (!show) return run(null);
  const { job, id } = backendJob({ title, source: "Plugins", total: { unknown: "GitHub doesn't say how large a plugin is" }, pause: { cannot: "A download can't pause: stop it, and start it again later." } });
  return run(id).finally(job.finish);
}

/** A command that takes a while, as a job in Activity: Stop reaches it by the id it is given (one that ignores the id just runs through). */
function fileJob<T>(title: string, source: string, cmd: string, args: Record<string, unknown>): Promise<T> {
  const { job, id } = backendJob({ title, source, total: { unknown: "The backend says when it is done, not how far it has got" } });
  return invoke<T>(cmd, { ...args, job: id }).finally(job.finish);
}
const items = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

function filesCommand<T>(cmd: string, args: Record<string, unknown>, init: Parameters<typeof backendJob>[0]): Promise<T> {
  const { job, id } = backendJob(init);
  const ch = new Channel<VaultProgress>();
  ch.onmessage = (p) => job.update(init.bytes ? vaultJob(p) : { done: p.done, total: p.total, items: p.current ? [{ key: p.current, name: nameOf(p.current) }] : [] });
  return invoke<T>(cmd, { ...args, job: id, onProgress: ch }).finally(job.finish);
}

/** The Vault jobs that hold the vault's other commands off (the backend refuses them "in Activity" while one runs). */
export const VAULT_ENCRYPT_TITLE = "Encrypting the library";
export const VAULT_REMOVE_TITLE = "Taking the vault apart";

export const api = {
  /** Replace the Dock / taskbar icon of the running app with this PNG. */
  /** Backend jobs running now, for a page that lost track of them (a reload). */
  jobList: () => invoke<{ id: string; title: string; source: string; paused: boolean }[]>("job_list"),
  setAppIcon: (png: Uint8Array) => invoke<void>("set_app_icon", png),
  loadLibrary: (root: string) => invoke<Library>("load_library", { root }),
  saveLibrary: (root: string, library: Library) =>
    invoke<void>("save_library", { root, library }),
  scanUnsorted: (root: string, library: Library) =>
    invoke<MediaItem[]>("scan_unsorted", { root, library }),
  scanDir: (root: string, dir: string) =>
    invoke<MediaItem[]>("scan_dir", { root, dir }),
  scanAll: (root: string, library: Library, includeAlbums = false) =>
    invoke<MediaItem[]>("scan_all", { root, library, includeAlbums }),
  /**
   * The folders (keys, as items have them) the last `scanAll` of this root couldn't read whole: a
   * folder it was refused, one that failed or was cut short. What is kept for files there isn't
   * missing, only not looked at. Asked right after `scanAll`; [] when everything was read.
   */
  scanUnread: (root: string) => invoke<string[]>("scan_unread", { root }),
  /** Every PDF the library walk meets, wherever it lies (an album's or not); an older backend has no such command. */
  scanPdfs: (root: string, library: Library) => invoke<{ key: string; size: number; modified: number; primary: string }[]>("scan_pdfs", { root, library }),
  scanAlbums: (root: string, library: Library) => invoke<Album[]>("scan_albums", { root, library }),
  /** A folder moved, as an Activity job (Stop leaves it where it was: the command ends "stopped"). */
  moveDir: (root: string, dir: string, dest: string, source = "Files") => fileJob<string>("Moving a folder", source, "move_dir", { root, dir, dest }),
  albumRenamePlan: (root: string, library: Library) => invoke<AlbumRename[]>("album_rename_plan", { root, library }),
  albumRenameApply: (plan: AlbumRename[]) => invoke<AlbumRename[]>("album_rename_apply", { root: currentRoot(), plan }),
  // vault
  vaultStatus: (root: string) => invoke<VaultStatus>("vault_status", { root }),
  vaultCreate: (root: string, passphrase: string) => invoke<string>("vault_create", { root, passphrase }),
  /** Each unlock answers with the wrong tries made on this device since the vault's last unlock, to be said. */
  vaultUnlock: (root: string, passphrase: string) => invoke<number>("vault_unlock", { root, passphrase }),
  vaultUnlockRecovery: (root: string, code: string) => invoke<number>("vault_unlock_recovery", { root, code }),
  vaultLock: () => invoke<void>("vault_lock"),
  /** The open vault shut to all but what runs, until it is unlocked again (src/idle.ts). */
  vaultIdle: () => invoke<void>("vault_idle"),
  vaultUnlockQuick: (root: string) => invoke<number>("vault_unlock_quick", { root }),
  vaultRemember: () => invoke<void>("vault_remember"),
  vaultForget: (root: string) => invoke<void>("vault_forget", { root }),
  /** A new passphrase, once `proof` shows the open vault is the person's (Touch ID / Face ID asks then). */
  vaultChangePassphrase: (proof: VaultProof, newPass: string) => invoke<void>("vault_change_passphrase", { proof, new: newPass }),
  /** A new recovery code (shown once), the same way; the old one stops working. */
  vaultNewRecoveryCode: (proof: VaultProof) => invoke<string>("vault_new_recovery_code", { proof }),
  /** The open vault's log of unlocks, new passphrases and new codes, newest first. */
  vaultUnlocks: () => invoke<VaultEvent[]>("vault_unlocks"),
  // Long jobs show in Activity (lib/jobs.ts): wherever they are started from.
  /** What an earlier version left in the clear beside the vault, taken in (see libdocs.rs). */
  vaultAdopt: (root: string) => invoke<VaultAdopted>("vault_adopt", { root }),
  /** Whether the vault's files are still all in one folder, as earlier versions kept them. */
  vaultUnsharded: (root: string) => invoke<boolean>("vault_unsharded", { root }),
  /** Those files moved into their folders, as a job in Activity counting files. */
  vaultShard: (root: string) => {
    const { job, id } = backendJob({ title: "Moving the vault's files into folders", source: "Vault", total: 0 });
    const ch = new Channel<VaultProgress>();
    ch.onmessage = (p) => job.update({ done: p.done, total: p.total });
    return invoke<number>("vault_shard", { root, job: id, onProgress: ch }).finally(job.finish);
  },
  /** The encrypted files with no fingerprint in the index yet given one, in batches (a job in Activity); `missing`: ones no longer on the drive. */
  vaultMark: (unmarked: number) => {
    const { job, id } = backendJob({ title: `Noting ${unmarked.toLocaleString("en-GB")} encrypted file${unmarked === 1 ? "" : "s"}`, source: "Vault", total: unmarked });
    const ch = new Channel<VaultProgress>();
    ch.onmessage = (p) => job.update({ done: p.done, total: p.total });
    return invoke<{ marked: number; missing: number }>("vault_mark", { job: id, onProgress: ch }).finally(job.finish);
  },
  /** Why a file kept in the open vault can't be shown (missing, swapped or damaged on the drive), in a sentence; null when nothing is wrong with it, or it isn't in the vault. */
  vaultProblem: (root: string, path: string) => invoke<string | null>("vault_problem", { root, path }),
  vaultEncryptAll: (root: string, onProgress: (p: VaultProgress) => void) =>
    vaultCommand("vault_encrypt_all", { root }, { title: VAULT_ENCRYPT_TITLE, source: "Vault", total: 0, bytes: true }, onProgress),
  vaultExport: (root: string, paths: string[], dest: string) =>
    vaultCommand("vault_export", { root, paths, dest }, { title: `Decrypting ${paths.length} file${paths.length === 1 ? "" : "s"} out`, source: "Vault", total: 0, bytes: true }),
  vaultRemove: (root: string, onProgress: (p: VaultProgress) => void) =>
    vaultCommand("vault_remove", { root }, { title: VAULT_REMOVE_TITLE, source: "Vault", total: 0, bytes: true }, onProgress),
  // edits
  editTools: () => invoke<EditTools>("edit_tools"),
  /** `job`: the Activity job's backend id, so its Pause and Stop reach ffmpeg. */
  editApply: (root: string, library: Library, item: MediaItem, op: EditOp, replace: boolean, onProgress: (p: number) => void, job?: string) => {
    // Rust expects the pipeline's crop/trim as arrays and nulls as absent options; both serialise as-is.
    const ch = new Channel<number>();
    ch.onmessage = onProgress;
    return invoke<EditResult>("edit_apply", { root, library, item, op, replace, job: job ?? null, onProgress: ch });
  },
  // plugins
  pluginList: () => invoke<PluginInfo[]>("plugin_list"),
  pluginInspect: (source: string) => invoke<Inspected>("plugin_inspect", { source }),
  /** What was looked at (`found`) is what is installed. `dropData`: in place of a plugin from somewhere else, without what that one kept. */
  pluginInstall: (source: string, found: Inspected, dropData = false) =>
    pluginDownload(`Installing ${found.manifest.name}`, found.kind === "github", (job) =>
      invoke<Manifest>("plugin_install", { source, granted: found.manifest.permissions, id: found.manifest.id, commit: found.commit ?? null, dropData, job }),
    ),
  pluginSetState: (id: string, patch: { enabled?: boolean; allowVault?: boolean; granted?: string[] }) => invoke<void>("plugin_set_state", { id, enabled: patch.enabled ?? null, allowVault: patch.allowVault ?? null, granted: patch.granted ?? null }),
  /** The sites the reader allowed a plugin, for the library open (kept with it): what is kept, checked. */
  pluginSitesSet: (id: string, sites: string[]) => invoke<string[]>("plugin_sites_set", { id, sites }),
  /** A page of a site fetched by its browser session (a hidden window that passed its check): its status and text. */
  pluginBrowse: (id: string, url: string, cookies: string | null) => invoke<{ status: number; body: string }>("plugin_browse", { id, url, cookies }),
  /** A site's browser check passed in a window of the app's own: its cookies and the browser it saw, or null. */
  pluginCheck: (id: string, url: string, name: string) => invoke<{ cookies: string; userAgent: string } | null>("plugin_check", { id, url, name }),
  pluginUninstall: (id: string, keepData: boolean) => invoke<void>("plugin_uninstall", { id, keepData }),
  /** A plugin removed with its data: what it kept with this library goes too. */
  pluginLibraryForget: (id: string, root: string) => invoke<void>("plugin_library_forget", { id, root }),
  pluginCheckUpdates: () => invoke<UpdateCheck[]>("plugin_check_updates"),
  // the app's own updates (see lib/updates.ts)
  appBuild: () => invoke<AppBuild>("app_build"),
  appUpdateCheck: () => invoke<AppUpdate | null>("app_update_check"),
  /** The version found, downloaded as a job in Activity. It can't pause; Stop lets it go. */
  appUpdateDownload: (version: string) => {
    const id = `update-${Date.now()}`;
    const job = startJob({
      title: `Downloading Quire ${version}`,
      source: "Updates",
      total: 0,
      bytes: true,
      pause: { cannot: "A download can't pause: stop it, and download it again later." },
      stop: () => void invoke("job_stop", { id }).catch(() => {}),
    });
    const ch = new Channel<{ done: number; total: number | null }>();
    ch.onmessage = (p) => job.update(p.total ? { done: p.done, total: p.total } : { done: p.done });
    return invoke<void>("app_update_download", { job: id, onProgress: ch }).finally(job.finish);
  },
  /** The downloaded version put in place; the app restarts into it. */
  appUpdateInstall: () => invoke<void>("app_update_install"),
  /** This copy of the app holds the library open (another copy can't open it meanwhile). */
  libraryClaim: (root: string) => invoke<void>("library_claim", { root }),
  /** A library's files from when the app was Media Sorter get Quire's names; `kept`: old ones left, Quire having its own. */
  libraryAdoptNames: (root: string) => invoke<{ renamed: number; kept: string[] }>("library_adopt_names", { root }),
  /** The flush after "app-quitting" is done: the app exits at once instead of waiting out the backend's grace. */
  quitNow: () => invoke<void>("quit_now"),
  libraryRelease: () => invoke<void>("library_release"),
  /** Update to the commit that was shown, granting only the new permissions that were shown with it. */
  /** An update the reader looked at, in Activity under `title` (left out when it is a step of a job that is there already). */
  pluginUpdate: (id: string, commit: string, accept: string[], title?: string) =>
    pluginDownload(title ?? id, !!title, (job) => invoke<Manifest>("plugin_update", { id, commit, accept, job })),
  pluginStorageGet: (id: string) => invoke<Record<string, unknown>>("plugin_storage_get", { id }),
  pluginStorageSet: (id: string, key: string, value: unknown) => invoke<void>("plugin_storage_set", { id, key, value }),
  pluginSettingsGet: (id: string) => invoke<Record<string, unknown>>("plugin_settings_get", { id }),
  pluginSettingsSet: (id: string, values: Record<string, unknown>) => invoke<void>("plugin_settings_set", { id, values }),
  pluginFetch: (id: string, request: { url: string; method: string; headers: Record<string, string>; body: string | null; bodyBase64?: string | null }) => invoke<FetchResponse>("plugin_fetch", { id, request }),
  /** A plugin's value kept with the library (in its vault when it has one). */
  pluginLibraryGet: (id: string, root: string, key: string) => invoke<unknown>("plugin_library_get", { id, root, key }),
  pluginLibrarySet: (id: string, root: string, key: string, value: unknown) => invoke<void>("plugin_library_set", { id, root, key, value }),
  /** A platform's sign-in page in its own window; the address it ended on (one of `until`), or null when closed. */
  /** The sign-in window: where it ended, and the cookies asked for (addresses on the plugin's hosts), or null when closed. */
  pluginLogin: (id: string, url: string, until: string[], title: string, cookies: string[], load: boolean) => invoke<{ url: string; cookies: Record<string, string> } | null>("plugin_login", { id, url, until, title, cookies, load }),
  pluginLoginClose: (id: string) => invoke<void>("plugin_login_close", { id }),
  /** An image for Find, fetched with the headers its platform wants. */
  findImage: (id: string, url: string, headers: Record<string, string>) => invoke<ArrayBuffer>("find_image", { id, url, headers }),
  /** An animation's frames to play in Find, packed in one piece (see `unpackFrames`), as an Activity job that also ends when `gone` says. */
  findFrames: (id: string, url: string, files: string[], headers: Record<string, string>, title: string, gone?: AbortSignal) => {
    const { job, id: jobId } = backendJob({ title: `Loading ${title}`, source: "Find", total: { unknown: "The platform doesn't always say how large it is" } });
    const ch = new Channel<number>();
    ch.onmessage = (bytes) => job.update({ detail: formatMB(bytes) });
    const stop = () => void invoke("job_stop", { id: jobId }).catch(() => {});
    gone?.addEventListener("abort", stop);
    return invoke<ArrayBuffer>("find_frames", { id, url, files, headers, job: jobId, onProgress: ch }).finally(() => {
      gone?.removeEventListener("abort", stop);
      job.finish();
    });
  },
  /** Picks downloaded for Import, as an Activity job: per pick, its files (in this computer's cache) or what went wrong. */
  findDownload: (id: string, platform: string, works: FindDownload[], headers: Record<string, string>) => {
    const files = works.reduce((n, w) => n + w.files.length + (w.animation ? 1 : 0), 0);
    const { job, id: jobId } = backendJob({ title: `Downloading ${works.length} from ${platform}`, source: "Find", total: files });
    const ch = new Channel<{ done: number; total: number; bytes: number; current: string }>();
    ch.onmessage = (p) => job.update({ done: p.done, total: p.total, detail: formatMB(p.bytes), items: p.current ? [{ key: `find:${p.current}`, name: p.current }] : [] });
    return invoke<{ key: string; files: string[]; error: string | null }[]>("find_download", { id, works, headers, job: jobId, onProgress: ch }).finally(job.finish);
  },
  /** Find's downloads gone from this computer's cache. */
  findClear: () => invoke<void>("find_clear"),
  /** A platform's image hashed like the library's pictures, to look for it there. */
  findImageHash: (id: string, url: string, headers: Record<string, string>) => invoke<ImageHashResult>("find_image_hash", { id, url, headers }),
  /** The faces found so far in the library, and which pictures were looked at (`[size, modified]` then). */
  /** `noCharacters`: pictures looked at without the character finder (it is optional), looked at again once it is downloaded. */
  facesLoad: (root: string) => invoke<{ faces: FaceView[]; scanned: Record<string, [number, number]>; noCharacters: string[] }>("faces_load", { root }),
  /** Faces looked for in pictures, as an Activity job: how many were found. */
  facesScan: (root: string, items: { key: string; path: string; size: number; modified: number; kind: "photo" | "drawn" | null; raw: boolean; video?: boolean }[], onProgress?: (p: { done: number; total: number; faces: number }) => void) => {
    const { job, id } = backendJob({ title: `Looking for faces in ${items.length.toLocaleString("en-GB")} picture${items.length === 1 ? "" : "s"}`, source: "People", total: items.length });
    const ch = new Channel<{ done: number; total: number; current: string; faces: number }>();
    ch.onmessage = (p) => {
      onProgress?.(p);
      job.update({ done: p.done, total: p.total, detail: `${p.faces.toLocaleString("en-GB")} face${p.faces === 1 ? "" : "s"} so far`, items: p.current ? [{ key: p.current, name: nameOf(p.current) }] : [] });
    };
    return invoke<number>("faces_scan", { root, items, job: id, onProgress: ch }).finally(job.finish);
  },
  /** Faces looked for in the part of a picture the reader marked (fractions: left, top, right, bottom), kept beside its others; in a drawing the part is the face when none is found. The faces found. */
  facesMark: (root: string, item: MediaItem, kind: "photo" | "drawn" | null, area: [number, number, number, number]) => invoke<FaceView[]>("faces_mark", { root, key: item.key, path: item.primary, raw: item.kind === "raw", kind, area }),
  /** Faces matched to the people named (`named`: characters the tagger names in a face's picture, `ruledOut`: ones it surely doesn't) and the rest grouped. */
  facesSort: (root: string, labels: { assigned: [number, string, boolean][]; no: number[]; not: [number, string][]; named?: [number, string[]][]; ruledOut?: [number, string[]][] }) => invoke<FacesSorted>("faces_sort", { root, labels }),
  /** Who each of these faces (put aside) looks most like, where it looks like anyone. */
  facesLike: (root: string, labels: { assigned: [number, string, boolean][]; no: number[]; not: [number, string][] }, faces: number[]) => invoke<FacesSorted["matches"]>("faces_like", { root, labels, faces }),
  facesRename: (root: string, pairs: [string, string][]) => invoke<void>("faces_rename", { root, pairs }),
  facesForget: (root: string, prefix: string) => invoke<void>("faces_forget", { root, prefix }),
  /** Faces that are another one found twice: they go (lib/faceTwins `doubled`). */
  facesDrop: (root: string, faces: number[]) => invoke<void>("faces_drop", { root, faces }),
  /** People: who they are and which faces are whose, kept with the library. */
  peopleLoad: (root: string) => invoke<unknown>("people_load", { root }),
  peopleSave: (root: string, data: unknown) => invoke<void>("people_save", { root, data }),
  /** The library's artists, kept with it. */
  artistsLoad: (root: string) => invoke<unknown>("artists_load", { root }),
  artistsSave: (root: string, data: unknown) => invoke<void>("artists_save", { root, data }),
  /** An artist's icon from their platform, kept with the library as `name` (read back with scrapbookBlob). */
  artistAvatarSave: (id: string, root: string, name: string, url: string, headers: Record<string, string>) => invoke<void>("artist_avatar_save", { id, root, name, url, headers }),
  /** Find's state kept with the library (the basket). */
  /** The Home's board, kept with the library. */
  homeLoad: (root: string, device?: string) => invoke<unknown>("home_load", { root, device }),
  /** The library's folder, opened by the system's picker (iOS only). It takes the place of the open library's folder and the one remembered. */
  iosPickLibrary: () => invoke<string | null>("ios_pick_library"),
  /** The folder picked last time, where it is now; none when its drive isn't plugged in (iOS only). */
  iosRestoreFolder: () => invoke<string | null>("ios_restore_folder"),
  /** What is still held for the drive sent to it, and the drive let go of (iOS only). */
  iosCloseFolder: () => invoke<void>("ios_close_folder"),
  /** The screen kept from dimming and locking, or left to again (iOS only). */
  iosKeepAwake: (on: boolean) => invoke<void>("ios_keep_awake", { on }),
  /** The app has written what it had to as it left the screen: the vault may lock now (it does by itself a moment later). */
  iosFlushed: () => invoke<void>("ios_flushed"),
  /** The page has drawn what it shows on coming back (the lock, with a vault): the cover over the app comes off (iOS only). */
  iosUncover: () => invoke<void>("ios_uncover"),
  /** Other apps' audio taken for a video with sound, or given back with word that they can go on (iOS only). */
  iosHoldOtherAudio: (hold: boolean) => invoke<void>("ios_hold_other_audio", { hold }),
  iosHaptic: (kind: string) => invoke<void>("ios_haptic", { kind }),
  githubStatus: () => invoke<GitHubStatus>("github_status"),
  /** Every repository the sign-in reaches, private ones too. */
  githubMyRepos: () => invoke<GitHubRepo[]>("github_my_repos"),
  /** GitHub's search by name: public repositories, and private ones the sign-in reaches. */
  githubSearchRepos: (words: string) => invoke<GitHubRepo[]>("github_search_repos", { words }),
  githubSignIn: () => invoke<GitHubCode>("github_sign_in"),
  githubSignInCheck: (deviceCode: string) => invoke<"waiting" | "slower" | "done">("github_sign_in_check", { deviceCode }),
  githubSignOut: () => invoke<void>("github_sign_out"),
  /** What each screen was left showing in this library (see lib/views.ts). */
  viewsLoad: (root: string) => invoke<unknown>("views_load", { root }),
  viewsSave: (root: string, data: unknown) => invoke<void>("views_save", { root, data }),
  homeSave: (root: string, data: unknown, device?: string) => invoke<void>("home_save", { root, data, device }),
  findStateLoad: (root: string) => invoke<unknown>("find_state_load", { root }),
  findStateSave: (root: string, data: unknown) => invoke<void>("find_state_save", { root, data }),
  pluginLog: (id: string, level: string, message: string) => invoke<void>("plugin_log", { id, level, message }),
  /** A plugin's own pipeline (its WebAssembly module) on a picture: the picture it gives back (PNG), if any, and what it answers. */
  pluginEngineRun: (id: string, root: string, path: string, options: unknown, job: string) =>
    invoke<{ pngBase64: string | null; width: number; height: number; result: unknown; seconds: number }>("plugin_engine_run", { id, root, path, options, job }),
  /** Stops a plugin's pipeline run (its `job`): waiting for the engine's turn, or in the engine, which is then ended in the middle of it and of nobody else's work. */
  pluginEngineStop: (job: string) => invoke<void>("job_stop", { id: job }),
  engineModels: () => invoke<EngineCatalog>("engine_models"),
  /** This computer's memory and chip, to weigh language models against. */
  hardware: () => invoke<Hardware>("hardware"),
  engineChoose: (llm: string) => invoke<void>("engine_choose", { llm }),
  engineStoreGet: () => invoke<StoreInfo>("engine_store_get"),
  mediaInfo: (root: string, path: string) => invoke<MediaInfo>("media_info", { root, path }),
  // tags
  loadTags: (root: string) => invoke<TagData | null>("load_tags", { root }),
  saveTags: (root: string, data: Omit<TagData, "auto" | "indexed">) => invoke<void>("save_tags", { root, data }),
  /** The tag index (backend): the tagger's words and what is indexed; the embeddings stay there. */
  tagsIndexLoad: (root: string) => invoke<TagIndexView>("tags_index_load", { root }),
  /** The index made with newer models knows everything: it takes over (false: there was none). */
  /** Tags these items (all pictures, or all albums) may carry: learned from your yeses and noes (and young tags' names), best first. */
  tagsPredict: (root: string, keys: string[]) => invoke<{ tag: string; p: number; examples: boolean }[]>("tags_predict", { root, keys }),
  /** What might carry a tag, with how sure, best first: at least `min`, `skip` left out. */
  tagsCandidates: (root: string, tag: string, albums: boolean, skip: string[], min: number, limit: number) =>
    invoke<{ key: string; p: number; examples: boolean }[]>("tags_candidates", { root, tag, albums, skip, min, limit }),
  /** Search by words, in the index's own model (crops and frames counting). */
  tagsSearch: (root: string, text: string, albums: boolean, limit: number) => invoke<[string, number][]>("tags_search", { root, text, albums, limit }),
  /** Files whose size or time changed but not their content: what was indexed of them still holds. */
  tagsIndexRestamp: (root: string, stamps: [string, number, number][]) => invoke<void>("tags_index_restamp", { root, stamps }),
  tagsIndexRename: (root: string, pairs: [string, string][]) => invoke<void>("tags_index_rename", { root, pairs }),
  /**
   * The items most like any of the queries (candidates: these keys, else everything indexed), best
   * first. `parts`: an item's crops and frames count too; a `{ parts: key }` query asks by that item's
   * frames (a video's, not their mean).
   */
  tagsRank: (root: string, req: { queries: ({ keys: string[] } | { vector: number[] } | { parts: string })[]; candidates: string[] | null; groups: Record<string, string[]>; skip: string[]; min: number; limit: number; parts?: boolean }) =>
    invoke<[string, number][]>("tags_rank", { root, ...req }),
  /** Each item's likeness to each vector (null: not indexed). */
  tagsScores: (root: string, keys: string[], vectors: number[][], groups: Record<string, string[]>) => invoke<(number[] | null)[]>("tags_scores", { root, keys, vectors, groups }),
  /** Index items with these models (into the index being remade, when they are newer than the one in use). */
  tagsIndex: (root: string, items: MediaItem[], embed: boolean, tag: boolean, models: IndexModels, onProgress: (p: IndexProgress) => void, onItem: (r: IndexedItem) => void) => {
    const progress = new Channel<IndexProgress>();
    progress.onmessage = onProgress;
    const item = new Channel<IndexedItem>();
    item.onmessage = onItem;
    return invoke<number>("tags_index", { root, items, embed, tag, ...models, onProgress: progress, onItem: item });
  },
  tagsCancel: () => invoke<void>("tags_cancel"),
  /** Files or folders that moved: version links look for them where they are now. */
  versionsFollow: (root: string, pairs: [string, string][]) => invoke<void>("versions_follow", { root, pairs }),
  /** Files gone for good: the tag index forgets them (their vectors and the tagger's words). */
  tagsIndexForget: (root: string, keys: string[]) => invoke<void>("tags_index_forget", { root, keys }),
  tagsPause: (on: boolean) => invoke<void>("tags_pause", { on }),
  tagsEmbedText: (root: string, text: string) => invoke<number[]>("tags_embed_text", { root, text }),
  tagsTagNames: (tagger: string) => invoke<TagName[]>("tags_tag_names", { tagger }),
  /** Folders outside the album folders that look like albums (numbered pages of one type). */
  albumsSuggest: (root: string, library: Library) => {
    // One look through the folders: it can't count or pause, and Stop stops waiting for it.
    let quit = (_: Error) => {};
    const stopped = new Promise<never>((_, reject) => (quit = reject));
    const job = startJob({
      title: "Looking for album folders",
      source: "Albums",
      total: { unknown: "One look through the folders; it can't count ahead." },
      pause: { cannot: "One look through the folders; it can't pause halfway." },
      stop: () => quit(new Error("Stopped looking for album folders")),
    });
    return Promise.race([invoke<AlbumGuess[]>("albums_suggest", { root, library }), stopped]).finally(job.finish);
  },
  /** Small JPEG frames of a video at these seconds, as data URLs ("" where one failed). */
  videoThumbs: (root: string, path: string, times: number[], width: number) => invoke<string[]>("video_thumbs", { root, path, times, width }),
  /** One video from two that overlap, written next to the base; the new file's path. */
  engineStoreSet: (path: string | null) => {
    const halfway = "Moving the folder can't stop halfway: the models would be split between two places.";
    const job = startJob({ title: "Moving the model folder", source: "Local models", total: { unknown: "One move of the whole folder." }, pause: { cannot: halfway }, stop: { cannot: halfway } });
    return invoke<void>("engine_store_set", { path }).finally(job.finish);
  },
  engineDownload: (model: string, onProgress: (p: DownloadProgress) => void) => {
    // Stop is the download's own, which also deletes what it left half-written.
    const { job, id } = backendJob({ title: `Downloading ${model}`, source: "Local models", total: 0, bytes: true, stop: () => void invoke("engine_cancel_download"), ...childPause() });
    const ch = new Channel<DownloadProgress>();
    ch.onmessage = (p) => {
      onProgress(p);
      job.update({ done: p.completed, total: p.total, detail: p.name });
    };
    return invoke<void>("engine_download", { id: model, job: id, onProgress: ch }).finally(job.finish);
  },
  engineCancelDownload: () => invoke<void>("engine_cancel_download"),
  engineRemove: (id: string) => invoke<void>("engine_remove", { id }),
  readMediaImage: (root: string, path: string) => invoke<ArrayBuffer>("read_media_image", { root, path }),
  // Scrapbook: covers' layouts and custom stickers, and their pictures (in the folder, or encrypted in its vault).
  scrapbookLoad: (root: string) => invoke<unknown>("scrapbook_load", { root }),
  scrapbookSave: (root: string, data: unknown) => invoke<void>("scrapbook_save", { root, data }),
  /** A cover saved as a picture where the user picks: PNG or JPEG by the name chosen. Null if cancelled. */
  scrapbookExport: (name: string, pngBase64: string, jpegBase64: string) => invoke<string | null>("scrapbook_export", { name, pngBase64, jpegBase64 }),
  scrapbookBlob: (root: string, name: string) => invoke<ArrayBuffer>("scrapbook_blob", { root, name }),
  scrapbookBlobPut: (root: string, name: string, dataBase64: string) => invoke<void>("scrapbook_blob_put", { root, name, dataBase64 }),
  scrapbookBlobDelete: (root: string, name: string) => invoke<void>("scrapbook_blob_delete", { root, name }),
  /** Where the subjects of a picture are: a grey PNG (white: subject), scaled to fit maxSide. */
  scrapbookCutout: (root: string, path: string, maxSide: number, crop?: [number, number, number, number]) => invoke<{ width: number; height: number; mask_base64: string; seconds: number }>("scrapbook_cutout", { root, path, maxSide, crop: crop ?? null }),
  /** A new file in `dir`; made `from` a picture by a plugin (`by`), it is linked to it as a version. */
  writeMediaFile: (root: string, dir: string, name: string, dataBase64: string, made?: { from: string; by: string; note: string | null }) =>
    invoke<string>("write_media_file", { root, dir, name, dataBase64, from: made?.from ?? null, by: made?.by ?? null, note: made?.note ?? null }),
  replaceMediaFile: (root: string, library: Library, item: MediaItem, name: string, dataBase64: string, by: string, note: string | null) => invoke<EditResult>("replace_media_file", { root, library, item, name, dataBase64, by, note }),
  // versions: what each edited picture was made from, and the originals kept for Revert
  versionsLoad: (root: string) => invoke<{ links: Record<string, VersionLink> } | null>("versions_load", { root }),
  versionInfo: (root: string, path: string) => invoke<VersionInfo>("version_info", { root, path }),
  versionRevert: (root: string, library: Library, item: MediaItem) => invoke<{ item: MediaItem; moves: [string, string][] }>("version_revert", { root, library, item }),
  keptOriginals: (root: string) => invoke<{ originals: number; bytes: number }>("kept_originals", { root }),
  keptOriginalsForget: (root: string) => invoke<number>("kept_originals_forget", { root }),
  // files tab
  listDir: (root: string, dir: string) => invoke<DirEntryInfo[]>("list_dir", { root, dir }),
  fsMkdir: (root: string, dir: string, name: string) => invoke<string>("fs_mkdir", { root, dir, name }),
  /** Files and folders moved (a job in Activity, under `source`): where each went. */
  fsMove: (root: string, paths: string[], dest: string, source = "Files") => filesCommand<string[]>("fs_move", { root, paths, dest }, { title: `Moving ${items(paths.length)}`, source, total: paths.length }),
  fsRename: (root: string, path: string, newName: string) => invoke<string>("fs_rename", { root, path, newName }),
  /** Files and folders deleted for good (a job in Activity, counting the files inside the folders): how many files went. */
  /** A folder nothing is left in, removed; one that holds anything stays. */
  fsRemoveEmpty: (root: string, path: string) => invoke<void>("fs_remove_empty", { root, path }),
  fsDelete: (root: string, paths: string[], source = "Files") => filesCommand<number>("fs_delete", { root, paths }, { title: `Deleting ${items(paths.length)} for good`, source, total: 0 }),
  /** Every picture and video an import would bring in from these files and folders (the trash left out). */
  importScan: (root: string, sources: string[], trash: string) => invoke<Incoming[]>("import_scan", { root, sources, trash }),
  /** Fingerprints of files, in the library or outside it, to find exact copies (none: unreadable). */
  importFingerprints: (root: string, paths: string[]) => filesCommand<(string | null)[]>("import_fingerprints", { root, paths }, { title: "Looking for duplicates", source: "Import", total: paths.length }),
  /** Files into the library, each into its folder: copied from elsewhere, moved from inside. Where each went (none: not reached). */
  importFiles: (root: string, items: { src: string; dest: string }[]) =>
    filesCommand<(string | null)[]>("import_files", { root, items }, { title: `Importing ${items.length} file${items.length === 1 ? "" : "s"}`, source: "Import", total: 0, bytes: true }),
  driveInfo: (root: string) => invoke<DriveInfo>("drive_info", { root }),
  /** What the drive is (bus, removable, file system, device) without the slow health reads. */
  driveKind: (root: string) => invoke<Pick<DriveInfo, "bus" | "removable" | "fileSystem" | "device">>("drive_kind", { root }),
  readBenchmark: (root: string, maxBytes = 128 * 1024 * 1024) => invoke<Benchmark>("read_benchmark", { root, maxBytes }),
  /** Every file read through, as an Activity job (paused and stopped there, or with `stop`). */
  verifyReadability: (root: string, onProgress: (p: VerifyProgress) => void) => {
    const { job, id } = backendJob({ title: `Reading every file on ${nameOf(root) || root}`, source: "Drive health", total: 0, bytes: true });
    const ch = new Channel<VerifyProgress>();
    ch.onmessage = (p) => {
      onProgress(p);
      job.update({ done: p.bytes, total: p.totalBytes, detail: `${p.files} of ${p.totalFiles} files${p.errors ? ` · ${p.errors} unreadable` : ""}`, items: p.current ? [{ key: p.current, name: p.current }] : [] });
    };
    return { done: invoke<VerifyResult>("verify_readability", { root, job: id, onProgress: ch }).finally(job.finish), stop: () => void invoke("job_stop", { id }).catch(() => {}) };
  },
  wipePlan: (root: string) => invoke<WipePlan>("wipe_plan", { root }),
  /**
   * The library's drive wiped (whole, formatted under `name`; or all but its vault), as an Activity
   * job: paused and stopped there between steps. The library must be closed and its vault locked.
   */
  wipeDrive: (root: string, whole: boolean, name: string) => {
    const drive = nameOf(root) || root;
    const { job, id } = backendJob({ title: whole ? `Wiping ${drive}` : `Wiping ${drive} but its vault`, source: "Drive health", total: 100, percent: true });
    // One bar for the steps: deleting and formatting are quick beside writing over the free space.
    const span: Record<WipeProgress["phase"], [number, number, string]> = {
      delete: [0, 4, "Deleting what isn't the vault"],
      names: [4, 5, "Writing over the old names"],
      format: [whole ? 0 : 5, whole ? 3 : 5, "Formatting"],
      fill: [5, 99, "Writing random bytes over the free space"],
      clean: [99, 100, "Tidying up"],
    };
    const ch = new Channel<WipeProgress>();
    let filled = false;
    ch.onmessage = (p) => {
      filled ||= p.phase === "fill";
      // The format after the fill is the end of it, not the start again.
      const [from, to, words] = p.phase === "format" && filled ? [99, 100, "Formatting"] : span[p.phase];
      const part = p.total ? Math.min(1, p.done / p.total) : 0;
      job.update({ done: Math.round(from + (to - from) * part), detail: p.phase === "fill" && p.total ? `${words}: ${formatBytes(p.done)} of ${formatBytes(p.total)}` : words });
    };
    return invoke<WipeResult>("wipe_drive", { root, whole, name, job: id, onProgress: ch }).finally(job.finish);
  },
  /** One of the drive maker's apps that driveInfo found. */
  driveOpenApp: (path: string) => invoke<void>("drive_open_app", { path }),
  backupPlan: (root: string, dest: string, library: Library, skipTrash: boolean) => invoke<BackupPlan>("backup_plan", { root, dest, library, skipTrash }),
  backupRun: (root: string, dest: string, plan: BackupPlan, mirror: boolean, verify: boolean, onProgress: (p: BackupProgress) => void) => {
    const { job, id } = backendJob({ title: "Backing up", source: "Backup", total: 0, bytes: true });
    const ch = new Channel<BackupProgress>();
    ch.onmessage = (p) => {
      onProgress(p);
      job.update({ done: p.doneBytes, total: p.totalBytes, detail: `${p.stage} · ${p.doneFiles} of ${p.totalFiles} files${p.errors ? ` · ${p.errors} errors` : ""}`, items: p.current ? [{ key: p.current, name: nameOf(p.current) }] : [] });
    };
    return invoke<BackupOutcome>("backup_run", { root, dest, plan, mirror, verify, job: id, onProgress: ch }).finally(job.finish);
  },
  cancelBackup: () => invoke<void>("cancel_backup"),
  /** A PDF album's pages, as pictures of it. */
  pdfPages: (root: string, path: string) => invoke<MediaItem[]>("pdf_pages", { root, path }),
  /** How surely the tagger takes a PDF for a comic (0–1), from its first pages. */
  pdfComic: (root: string, path: string, embedder: string, tagger: string) => invoke<number>("pdf_comic", { root, path, embedder, tagger }),
  imageHash: (path: string, isRaw: boolean) =>
    invoke<ImageHashResult>("image_hash", { root: currentRoot(), path, isRaw }),
  fileFingerprint: (path: string) => invoke<string>("file_fingerprint", { root: currentRoot(), path }),
  /** When a picture was taken and by which camera (null when its file doesn't say): what tells a burst. */
  captureInfo: (path: string) => invoke<CaptureInfo | null>("capture_info", { root: currentRoot(), path }),
  /** Whether two files are the same byte for byte (read whole): what an "exact copy" is checked by before one is trashed. */
  filesIdentical: (a: string, b: string) => invoke<boolean>("files_identical", { root: currentRoot(), a, b }),
  /** What was where at the last full look at the library (lib/snapshot), or null. */
  snapshotLoad: (root: string) => invoke<unknown>("snapshot_load", { root }),
  snapshotSave: (root: string, snapshot: unknown) => invoke<void>("snapshot_save", { root, snapshot }),
  loadCache: (root: string) => invoke<unknown>("load_cache", { root }),
  loadHistory: (root: string) => invoke<History | null>("load_history", { root }),
  saveHistory: (root: string, history: History) => invoke<void>("save_history", { root, history }),
  /** Viewing statistics (lib/stats): the summary as saved, whether its log is ahead of it, and the months there are logs of. */
  statsStart: (root: string) => invoke<{ text: string | null; open: boolean; months: string[] } | null>("stats_start", { root }),
  /** A batch of events added to its month's log (`first`: the first since the summary was saved). */
  statsAppend: (root: string, month: string, batch: string, first: boolean) => invoke<void>("stats_append", { root, month, batch, first }),
  /** A month's batches from the `from`th on (`mend`: a write cut short at its end cut off first). */
  statsTail: (root: string, month: string, from: number, mend: boolean) => invoke<string[] | null>("stats_tail", { root, month, from, mend }),
  statsSave: (root: string, text: string) => invoke<void>("stats_save", { root, text }),
  statsClear: (root: string) => invoke<void>("stats_clear", { root }),
  saveCache: (root: string, cache: unknown) => invoke<void>("save_cache", { root, cache }),
  moveItem: (root: string, item: MediaItem, dest: string) =>
    invoke<MoveResult>("move_item", { root, item, dest }),
  trashItem: (root: string, library: Library, item: MediaItem) =>
    invoke<MoveResult>("trash_item", { root, library, item }),
  restoreFiles: (moves: [string, string][]) =>
    invoke<void>("restore_files", { root: currentRoot(), moves }),
  trashInfo: (root: string, library: Library) =>
    invoke<TrashInfo>("trash_info", { root, library }),
  /** The trash emptied for good, as a job in Activity: how many files were deleted. */
  emptyTrash: (root: string, library: Library) => filesCommand<number>("empty_trash", { root, library }, { title: "Emptying the trash", source: "Trash", total: 0 }),
  scanTrash: (root: string, library: Library) =>
    invoke<MediaItem[]>("scan_trash", { root, library }),
  rawPreview: (path: string) => invoke<ArrayBuffer>("raw_preview", { root: currentRoot(), path }),
  /** The folder to open at launch: one given on the command line, else `last` when its drive is there. */
  initialRoot: (last?: string | null) => invoke<string | null>("initial_root", { last: last ?? null }),
  devPassphrase: () => invoke<string | null>("dev_passphrase"),
};

/** The folder currently open; commands that resolve paths need it. */
let rootForCommands = "";
export const setCurrentRoot = (r: string | null) => {
  rootForCommands = r ?? "";
};
const currentRoot = () => rootForCommands;

/** URL the webview can load a plain file from: the app's own protocol, which answers only its own window and only for the library's places (protocols.rs). */
export const fileSrc = (path: string) => convertFileSrc(path, "media");
/** URL for one of Find's downloads waiting for Import: read through the key it was sealed with (staged.rs). */
export const stagedSrc = (path: string) => convertFileSrc(path, "staged");

/**
 * URL for an item: through the vault protocol when encrypted, the media protocol otherwise; a PDF's page drawn about as wide as the screen.
 * Its modified time goes with it (`v`, which both protocols leave aside: they read the path only), so a file saved over itself
 * (a video trimmed, a picture rotated) isn't shown from the webview's cache.
 */
export const mediaUrl = (item: { primary: string; vaultId?: string; modified?: number }) =>
  isPdfPage(item)
    ? `${convertFileSrc(item.primary, "thumb")}?w=${Math.min(3200, Math.round(window.screen.width * (window.devicePixelRatio || 1)))}&v=${item.modified ?? 0}&root=${encodeURIComponent(currentRoot())}`
    : `${item.vaultId ? convertFileSrc(item.vaultId, "vault") : fileSrc(item.primary)}?v=${item.modified ?? 0}`;

/** Widths the backend makes thumbnails at (thumbs.rs); asking for one of these shares its copy. */
const THUMB_WIDTHS = [192, 320, 480, 720, 1024, 1600, 2048];
/** Formats the backend can't shrink (the webview decodes them), and GIFs, which would stop moving. */
const NO_THUMB = /\.(heic|heif|avif|gif)$/i;

/** Whether an item has a backend thumbnail: a picture, or a video in a vault (its picture made once and kept there, encrypted). */
export const canThumb = (item: { kind: string; primary: string; vaultId?: string }) =>
  ((item.kind === "image" || item.kind === "raw") && !NO_THUMB.test(item.primary)) || (item.kind === "video" && !!item.vaultId);

/** A small copy of a picture, about `width` CSS pixels wide (sharp on this screen), made by the backend. */
export function thumbUrl(root: string, item: { primary: string; modified: number }, width: number): string {
  const want = width * (window.devicePixelRatio || 1);
  const w = THUMB_WIDTHS.find((b) => b >= want) ?? THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
  return `${convertFileSrc(item.primary, "thumb")}?w=${w}&v=${item.modified}&root=${encodeURIComponent(root)}`;
}

/** Sides the backend cuts faces out at (thumbs.rs). */
const FACE_SIDES = [64, 128, 256, 384, 512];

/** A face cut out of a picture by the backend: the square `around` times its box, `size` CSS pixels (sharp on this screen). */
export function faceUrl(root: string, item: { primary: string; modified: number }, bbox: number[], size: number, around: number, at?: number): string {
  const want = size * (window.devicePixelRatio || 1);
  const w = FACE_SIDES.find((b) => b >= want) ?? FACE_SIDES[FACE_SIDES.length - 1];
  // A face in a video: cut from the frame at its moment.
  const moment = at != null ? `&at=${at.toFixed(2)}` : "";
  return `${convertFileSrc(item.primary, "thumb")}?face=${bbox.map((v) => v.toFixed(4)).join(",")}&around=${around}&w=${w}${moment}&v=${item.modified}&root=${encodeURIComponent(root)}`;
}

/**
 * A folder chosen in the system's dialog, on a computer. A phone's picker would let go of the library's
 * own folder for the one picked, so there a library is opened with api.iosPickLibrary and nothing else
 * asks for a folder.
 */
export async function pickFolder(title: string, defaultPath?: string) {
  if (IS_MOBILE) throw new Error("Choosing a folder works on a computer only");
  const res = await open({ directory: true, multiple: false, title, defaultPath });
  return typeof res === "string" ? res : null;
}

/** Store a target path relative to the root when it lives inside it. */
export function storedPath(root: string, abs: string): string {
  const r = root.endsWith("/") ? root : root + "/";
  return abs.startsWith(r) ? abs.slice(r.length) : abs;
}

/** Small in-memory cache of RAW preview blob URLs (no disk cache by design). */
const previewCache = new Map<string, string>();
const PREVIEW_CACHE_MAX = 60;

export async function rawPreviewUrl(path: string): Promise<string> {
  const hit = previewCache.get(path);
  if (hit) return hit;
  const buf = await api.rawPreview(path);
  const url = URL.createObjectURL(new Blob([buf], { type: "image/jpeg" }));
  previewCache.set(path, url);
  if (previewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value as string;
    URL.revokeObjectURL(previewCache.get(oldest)!);
    previewCache.delete(oldest);
  }
  return url;
}

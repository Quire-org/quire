mod albumcmds;
mod albums;
mod animation;
mod assets;
mod backup;
mod capture;
mod claim;
mod disk;
mod documents;
#[cfg(windows)]
mod dpapi;
mod downloads;
mod drive;
mod dupes;
mod edit;
mod editing;
mod engine;
mod enginecmds;
mod faces;
mod files;
mod formerly;
mod fsx;
mod github;
mod idle;
mod importing;
#[cfg(target_os = "ios")]
mod ios;
mod jobctl;
mod jobs;
mod libdocs;
mod library;
mod listing;
mod media;
mod mediainfo;
mod ops;
mod pdf;
mod plugincmds;
mod plugins;
mod pluginweb;
mod preview;
mod protocols;
mod quick;
mod scan;
mod serve;
mod staged;
mod tagging;
#[cfg(test)]
mod tests;
mod thumbs;
mod unlocks;
mod update;
mod vault;
mod vaultcmds;
mod versions;
mod video;
mod wipe;

use claim::Claim;
use downloads::find_staging;
use fsx::Ctx;
use plugincmds::{plugin_base, registry, PluginsState};
use protocols::{content_type, file_answer, own_cors, own_pages_only, own_webview, own_window_asked, refused, thumb_for, vault_answer, vault_object};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tagging::{flush_tag_index, IndexState};
use tauri::{Manager, State};
use vault::Vault;

/// The one unlocked vault (if any). Commands that may change it take the write
/// lock; serving vault media to the webview only reads, so those run side by side.
type VaultLock = RwLock<Option<Vault>>;

/// The vault state the app manages: shared, so a command can take a handle on it to a blocking
/// thread (`share`) while the state itself stays with the app.
#[derive(Default)]
pub struct VaultState(Arc<VaultLock>);

impl std::ops::Deref for VaultState {
    type Target = VaultLock;
    fn deref(&self) -> &VaultLock {
        &self.0
    }
}

impl VaultState {
    /// A handle on the vault for a blocking thread (see `blocking`): the helpers below take either
    /// this or the managed state itself.
    fn share(&self) -> Arc<VaultLock> {
        self.0.clone()
    }
}

type VS<'a> = State<'a, VaultState>;

/// The app, for what a command says in the window without having been given it (a vault index that
/// couldn't be saved).
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

fn with_ctx<T>(vs: &VaultLock, root: &Path, f: impl FnOnce(&mut Ctx) -> T) -> T {
    // A folder with no open vault is plain files: no lock, so commands run in parallel
    // instead of queueing behind whatever scan or save holds it.
    let vaulted = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|v| v.root == root);
    if !vaulted {
        return f(&mut Ctx::new(root, None));
    }
    let mut guard = vs.write().unwrap_or_else(|p| p.into_inner());
    let out = f(&mut Ctx::new(root, guard.as_mut()));
    // Renames made by the command go to the vault's index in one write: tried again once if it fails,
    // and still unsaved (so the next command writes it) if that fails too.
    if let Some(v) = guard.as_mut()
        && let Err(e) = v.flush().or_else(|_| v.flush())
    {
        eprintln!("the vault's index couldn't be saved (it will be tried again): {e}");
        if let Some(app) = APP.get() {
            let _ = tauri::Emitter::emit(app, "vault-unsaved", e);
        }
    }
    out
}

/// For commands that only read: inside a vault they share it with other readers (scans,
/// hashing, pictures) instead of taking turns.
fn with_ctx_read<T>(vs: &VaultLock, root: &Path, f: impl FnOnce(&Ctx) -> T) -> T {
    let guard = vs.read().unwrap_or_else(|p| p.into_inner());
    f(&Ctx::reading(root, guard.as_ref()))
}

/// The app's data folder, known once the app has started.
static DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub(crate) fn data_dir() -> Option<&'static Path> {
    DATA_DIR.get().map(PathBuf::as_path)
}

/// Windows: the app's folder under Local AppData, which stays on this computer (the data folder is
/// under Roaming, which may follow the user to others).
#[cfg(windows)]
static LOCAL_DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(windows)]
pub(crate) fn local_data_dir() -> Option<&'static Path> {
    LOCAL_DATA_DIR.get().map(PathBuf::as_path)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/* ---------------- misc ---------------- */

/// Development aid: a passphrase from QUIRE_PASSPHRASE unlocks the launch folder's vault without the
/// prompt. Development builds only: in the app people use, a vault opens with what is typed.
#[tauri::command]
fn dev_passphrase() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var("QUIRE_PASSPHRASE").ok().filter(|p| !p.is_empty())
}

/// The folder to open at launch: one given on the command line or in QUIRE_ROOT, else the
/// library open last time (`last`), when it is there (its drive plugged in).
#[tauri::command]
async fn initial_root(last: Option<String>) -> Result<Option<String>, String> {
    let given = std::env::args().nth(1).filter(|a| !a.starts_with('-')).or_else(|| std::env::var("QUIRE_ROOT").ok());
    blocking(move || Ok(given.or(last).filter(|p| Path::new(p).is_dir()))).await
}

/* ---------------- app icon ---------------- */

/// Replace the icon of the running app with a PNG rendered by the frontend in the
/// theme's colours. macOS: the Dock icon (Finder keeps the bundled one). Elsewhere:
/// every window's icon, which is what the taskbar shows.
#[tauri::command]
fn set_app_icon(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("expected raw PNG bytes".into());
    };
    let png = png.clone();
    #[cfg(target_os = "macos")]
    {
        app.run_on_main_thread(move || {
            use objc2::{AllocAnyThread, MainThreadMarker};
            use objc2_app_kit::{NSApplication, NSImage};
            use objc2_foundation::NSData;
            let Some(mtm) = MainThreadMarker::new() else { return };
            let data = NSData::with_bytes(&png);
            if let Some(img) = NSImage::initWithData(NSImage::alloc(), &data) {
                // SAFETY: called on the main thread with a valid NSImage.
                unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&img)) };
            }
        })
        .map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = (app, png);
        Ok(())
    }
    #[cfg(all(desktop, not(target_os = "macos")))]
    {
        let rgba = image::load_from_memory(&png).map_err(|e| e.to_string())?.to_rgba8();
        let (w, h) = rgba.dimensions();
        let icon = tauri::image::Image::new(rgba.as_raw(), w, h);
        for win in app.webview_windows().values() {
            win.set_icon(icon.clone()).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// The app is on its way out: the next request to quit goes through.
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// How long the frontend gets to write what it holds as the app quits, at most.
const QUIT_WAITS: std::time::Duration = std::time::Duration::from_secs(2);

/// The frontend has written what it held after `app-quitting`: the app goes now.
#[tauri::command]
fn quit_now(app: tauri::AppHandle) {
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the window opens, which reads its saved settings as it does.
    #[cfg(target_os = "macos")]
    formerly::adopt_webview_data();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(quire_ios_bridge::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(VaultState::default())
        .manage(Claim::default())
        .manage(update::UpdateState::default())
        .manage(engine::EngineState::default())
        .manage(IndexState::default())
        // The app's own pages, where plugins' frames run, without WebRTC (see `no_peer_connections`);
        // and a vault that is idle is locked to a page loaded since (see `idle`).
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started && own_webview(webview.label()) {
                plugins::no_peer_connections(webview);
                if webview.label() == "main" {
                    idle::page_loads();
                }
            }
        })
        .setup(|app| {
            let _ = APP.set(app.handle().clone());
            // A bundled app ships pdfium among its resources.
            if let Ok(dir) = app.path().resource_dir() {
                pdf::bundled_in(dir);
            }
            formerly::adopt_app_folders(app);
            // Find's downloads waiting for Import are gone with the app, as is the key they were
            // sealed with: any left (it quit or crashed while they waited) go now.
            if let Ok(dir) = find_staging(app.handle()) {
                staged::set_dir(dir);
            }
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = DATA_DIR.set(dir);
            }
            #[cfg(windows)]
            if let Ok(dir) = app.path().app_local_data_dir() {
                let _ = LOCAL_DATA_DIR.set(dir);
            }
            let base = plugin_base(app);
            plugins::Registry::new(base.clone()).tidy();
            app.manage(PluginsState(base));
            #[cfg(target_os = "ios")]
            ios::watch(app.handle());
            Ok(())
        })
        // msplugin://localhost/<id>/<file>: plugin files, plus the frame shell and SDK.
        .register_asynchronous_uri_scheme_protocol("msplugin", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let path = request.uri().path().to_string();
            std::thread::spawn(move || {
                let resp = match registry(&app).ok().and_then(|reg| plugins::serve(&reg, &path)) {
                    // The plugin's frame policy on everything of its (see `plugins::frame_csp`).
                    Some(served) => tauri::http::Response::builder().status(200).header("Content-Type", served.content_type).header("Cache-Control", "no-store").header("Content-Security-Policy", served.csp).body(served.body).unwrap(),
                    None => tauri::http::Response::builder().status(404).body(b"not found".to_vec()).unwrap(),
                };
                if std::env::var_os("QUIRE_DEBUG").is_some() {
                    eprintln!("[msplugin://] {path} -> {}", resp.status());
                }
                responder.respond(resp);
            });
        })
        // vault://localhost/<id>  (http://vault.localhost/<id> on Windows): decrypts on demand with Range support.
        // thumb://localhost/<path>?w=<width>&root=<root>: a small copy of a picture for the grids.
        .register_asynchronous_uri_scheme_protocol("thumb", |ctx, request, responder| {
            if !own_webview(ctx.webview_label()) || !own_window_asked(request.headers()) || idle::shut_out(ctx.webview_label()) {
                return responder.respond(refused());
            }
            let app = ctx.app_handle().clone();
            let uri = request.uri().clone();
            let cors = own_cors(request.headers());
            tauri::async_runtime::spawn_blocking(move || {
                let (status, mime, body) = match thumb_for(&app, &uri) {
                    Ok(t) => (200, t.mime, t.bytes.clone()),
                    Err((status, msg)) => (status, "text/plain", msg.into_bytes()),
                };
                let mut reply = tauri::http::Response::builder()
                    .status(status)
                    .header("Content-Type", mime)
                    // The URL names the file's version (v=), so a copy stays good.
                    .header("Cache-Control", if cfg!(mobile) { "no-store" } else { "private, max-age=86400" });
                if let Some(origin) = cors {
                    reply = reply.header("Access-Control-Allow-Origin", origin);
                }
                responder.respond(reply.body(body).unwrap());
            });
        })
        // media://localhost/<path> (http://media.localhost/<path> on Windows): a picture or video as it is
        // on the drive, in ranges (a video seeks), from the places the library lets in (assets.rs).
        .register_asynchronous_uri_scheme_protocol("media", |ctx, request, responder| {
            if !own_webview(ctx.webview_label()) || !own_window_asked(request.headers()) || idle::shut_out(ctx.webview_label()) {
                return responder.respond(refused());
            }
            let path = PathBuf::from(percent_encoding::percent_decode_str(request.uri().path().trim_start_matches('/')).decode_utf8_lossy().into_owned());
            let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(String::from);
            let head = request.method() == tauri::http::Method::HEAD;
            let cors = own_cors(request.headers());
            tauri::async_runtime::spawn_blocking(move || responder.respond(file_answer(&path, range.as_deref(), head, cors.as_deref())));
        })
        // A download waiting for Import, shown in its review: read through its key (see staged.rs).
        .register_asynchronous_uri_scheme_protocol("staged", |ctx, request, responder| {
            if !own_webview(ctx.webview_label()) || !own_window_asked(request.headers()) || idle::shut_out(ctx.webview_label()) {
                return responder.respond(refused());
            }
            let path = PathBuf::from(percent_encoding::percent_decode_str(request.uri().path().trim_start_matches('/')).decode_utf8_lossy().into_owned());
            let cors = own_cors(request.headers());
            tauri::async_runtime::spawn_blocking(move || {
                let (status, mime, body) = match staged::read_all(&path) {
                    Ok(b) => (200, content_type(&path.to_string_lossy()), b),
                    Err(e) => (404, "text/plain", e.into_bytes()),
                };
                let mut reply = tauri::http::Response::builder().status(status).header("Content-Type", mime).header("Cache-Control", "no-store");
                if let Some(origin) = cors {
                    reply = reply.header("Access-Control-Allow-Origin", origin);
                }
                responder.respond(reply.body(body).unwrap());
            });
        })
        .register_asynchronous_uri_scheme_protocol("vault", |ctx, request, responder| {
            if !own_webview(ctx.webview_label()) || !own_window_asked(request.headers()) || idle::shut_out(ctx.webview_label()) {
                return responder.respond(refused());
            }
            let app = ctx.app_handle().clone();
            let debug = std::env::var_os("QUIRE_DEBUG").is_some();
            if debug {
                eprintln!("[vault://] {} {} range={:?}", request.method(), request.uri(), request.headers().get("range"));
            }
            let id = request.uri().path().trim_start_matches('/').to_string();
            let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(String::from);
            let cors = own_cors(request.headers());
            // On the shared pool, not a new thread per request; readers share the vault.
            tauri::async_runtime::spawn_blocking(move || {
                let found = vault_object(app.state::<VaultState>().0.read().unwrap_or_else(|p| p.into_inner()).as_ref(), &id);
                let reply = vault_answer(found, range.as_deref(), cors.as_deref());
                if debug {
                    eprintln!("[vault://] -> {} ({} bytes) {:?}", reply.status(), reply.body().len(), reply.headers());
                }
                responder.respond(reply);
            });
        })
        .invoke_handler(own_pages_only(tauri::generate_handler![
            documents::load_library,
            documents::save_library,
            documents::load_history,
            documents::save_history,
            documents::stats_start,
            documents::stats_append,
            documents::stats_tail,
            documents::stats_save,
            documents::stats_clear,
            documents::load_cache,
            documents::save_cache,
            scan::scan_unsorted,
            scan::scan_all,
            scan::scan_dir,
            scan::scan_trash,
            scan::trash_info,
            scan::empty_trash,
            files::move_item,
            files::trash_item,
            files::restore_files,
            files::move_dir,
            albumcmds::scan_albums,
            albumcmds::album_rename_plan,
            albumcmds::album_rename_apply,
            mediainfo::image_hash,
            mediainfo::capture_info,
            mediainfo::file_fingerprint,
            mediainfo::raw_preview,
            disk::drive_info,
            disk::read_benchmark,
            disk::verify_readability,
            disk::wipe_plan,
            disk::wipe_drive,
            disk::drive_open_app,
            albumcmds::pdf_pages,
            albumcmds::pdf_comic,
            disk::backup_plan,
            disk::backup_run,
            disk::cancel_backup,
            vaultcmds::vault_status,
            vaultcmds::vault_create,
            vaultcmds::vault_unlock,
            vaultcmds::vault_unlock_recovery,
            vaultcmds::vault_unlock_quick,
            vaultcmds::vault_remember,
            vaultcmds::vault_forget,
            vaultcmds::vault_lock,
            vaultcmds::vault_idle,
            vaultcmds::vault_change_passphrase,
            vaultcmds::vault_new_recovery_code,
            vaultcmds::vault_unlocks,
            vaultcmds::vault_encrypt_all,
            vaultcmds::vault_unsharded,
            vaultcmds::vault_adopt,
            vaultcmds::vault_shard,
            vaultcmds::vault_mark,
            vaultcmds::vault_problem,
            vaultcmds::vault_export,
            vaultcmds::vault_remove,
            editing::edit_tools,
            editing::edit_apply,
            plugincmds::plugin_list,
            plugincmds::plugin_inspect,
            plugincmds::plugin_install,
            plugincmds::plugin_set_state,
            plugincmds::plugin_uninstall,
            plugincmds::plugin_check_updates,
            claim::library_claim,
            claim::library_adopt_names,
            claim::library_release,
            update::app_build,
            update::app_update_check,
            update::app_update_download,
            update::app_update_install,
            plugincmds::plugin_update,
            plugincmds::plugin_storage_get,
            plugincmds::plugin_storage_set,
            plugincmds::plugin_settings_get,
            plugincmds::plugin_settings_set,
            plugincmds::plugin_fetch,
            plugincmds::plugin_library_get,
            plugincmds::plugin_library_set,
            pluginweb::plugin_login,
            #[cfg(not(target_os = "ios"))]
            pluginweb::plugin_check,
            #[cfg(not(target_os = "ios"))]
            pluginweb::plugin_browse,
            #[cfg(target_os = "ios")]
            ios::plugin_check,
            #[cfg(target_os = "ios")]
            ios::plugin_browse,
            plugincmds::plugin_sites_set,
            pluginweb::plugin_login_close,
            downloads::find_image,
            downloads::find_frames,
            downloads::find_image_hash,
            documents::find_state_load,
            documents::find_state_save,
            documents::artists_load,
            documents::artists_save,
            faces::faces_load,
            faces::faces_scan,
            faces::faces_mark,
            faces::faces_sort,
            faces::faces_like,
            faces::faces_rename,
            faces::faces_forget,
            faces::faces_drop,
            documents::people_load,
            documents::people_save,
            documents::home_load,
            documents::home_save,
            plugincmds::github_status,
            plugincmds::github_sign_in,
            plugincmds::github_sign_in_check,
            plugincmds::github_sign_out,
            plugincmds::github_my_repos,
            plugincmds::github_search_repos,
            #[cfg(target_os = "ios")]
            ios::ios_pick_library,
            #[cfg(target_os = "ios")]
            ios::ios_restore_folder,
            #[cfg(target_os = "ios")]
            ios::ios_close_folder,
            #[cfg(target_os = "ios")]
            ios::ios_keep_awake,
            #[cfg(target_os = "ios")]
            ios::ios_hold_other_audio,
            #[cfg(target_os = "ios")]
            ios::ios_haptic,
            #[cfg(target_os = "ios")]
            ios::ios_flushed,
            #[cfg(target_os = "ios")]
            ios::ios_uncover,
            downloads::artist_avatar_save,
            downloads::find_download,
            downloads::find_clear,
            enginecmds::plugin_engine_run,
            enginecmds::engine_models,
            enginecmds::hardware,
            enginecmds::engine_store_get,
            enginecmds::engine_store_set,
            mediainfo::media_info,
            tagging::load_tags,
            tagging::save_tags,
            tagging::tags_index,
            tagging::tags_cancel,
            tagging::tags_pause,
            tagging::tags_embed_text,
            tagging::tags_tag_names,
            albumcmds::albums_suggest,
            video::video_combine,
            video::video_thumbs,
            enginecmds::engine_choose,
            enginecmds::engine_download,
            enginecmds::engine_cancel_download,
            enginecmds::engine_remove,
            plugincmds::plugin_log,
            mediainfo::read_media_image,
            editing::write_media_file,
            editing::replace_media_file,
            editing::versions_load,
            editing::version_info,
            editing::version_revert,
            editing::kept_originals,
            editing::kept_originals_forget,
            files::list_dir,
            files::fs_mkdir,
            files::fs_move,
            files::fs_rename,
            files::fs_remove_empty,
            files::fs_delete,
            initial_root,
            dev_passphrase,
            set_app_icon,
            tagging::tags_index_load,
            tagging::tags_index_rename,
            tagging::tags_index_forget,
            documents::views_load,
            documents::views_save,
            plugincmds::plugin_library_forget,
            tagging::versions_follow,
            tagging::tags_predict,
            tagging::tags_candidates,
            tagging::tags_search,
            tagging::tags_index_restamp,
            documents::scrapbook_load,
            documents::scrapbook_save,
            documents::scrapbook_blob,
            documents::scrapbook_blob_put,
            documents::scrapbook_blob_delete,
            documents::scrapbook_export,
            documents::snapshot_load,
            documents::snapshot_save,
            importing::import_scan,
            importing::import_fingerprints,
            importing::import_files,
            documents::scrapbook_cutout,
            tagging::tags_rank,
            tagging::tags_scores,
            jobs::job_pause,
            jobs::job_stop,
            jobs::job_list,
            scan::scan_unread,
            mediainfo::files_identical,
            disk::drive_kind,
            scan::scan_pdfs,
            quit_now
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Quitting with the window open: the frontend first writes what it holds still (edits
            // waiting to be saved, the viewing log) and says so (`quit_now`); gone in 2 s regardless.
            if let tauri::RunEvent::ExitRequested { code, api, .. } = &event
                && *code != Some(tauri::RESTART_EXIT_CODE)
                && !QUITTING.swap(true, std::sync::atomic::Ordering::SeqCst)
                && let Some(window) = app.get_webview_window("main")
            {
                use tauri::Emitter;
                api.prevent_exit();
                let _ = window.emit("app-quitting", ());
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(QUIT_WAITS);
                    app.exit(0);
                });
            }
            // What indexing found since its last save is written before the app goes, and no engine
            // process outlives it.
            if let tauri::RunEvent::Exit = event {
                engine::shut_down(&app.state::<engine::EngineState>());
                let vs = app.state::<VaultState>();
                let _ = flush_tag_index(&vs, true);
                if let Some(v) = vs.0.write().unwrap_or_else(|p| p.into_inner()).as_mut() {
                    let _ = v.flush();
                }
            }
        });
}


//! The library file and the library's documents (its history, scan cache, snapshot, views, Home,
//! People, artists, Find's state), the viewing statistics and the Scrapbook: read and written in the
//! clear or in an open vault, never saved over one that didn't read.

use crate::fsx::Ctx;
use crate::library::{self, Library};
use crate::{blocking, engine, media, preview, with_ctx, with_ctx_read, VS, VaultLock};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::Manager;

/* ---------------- library / metadata ---------------- */

// Every command below that reads or writes the library's files does so on a blocking thread
// (`blocking`), never on the threads that answer the window's other calls: a scan of a large folder, a
// file hashed or a state document written would otherwise hold those up.

#[tauri::command]
pub(crate) async fn load_library(vs: VS<'_>, root: String) -> Result<Library, String> {
    let vs = vs.share();
    blocking(move || read_library(&vs, Path::new(&root))).await
}

#[tauri::command]
pub(crate) async fn save_library(vs: VS<'_>, root: String, library: Library) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || write_library(&vs, Path::new(&root), &library)).await
}

/// The newest shape of the library file and of the documents read by `load_json` that this build
/// knows (each says its own as `version`): one a newer Quire made is not read as an older shape and
/// saved back as this one, losing what the newer one added.
const KNOWN_VERSION: u64 = 1;

fn not_newer(what: &str, version: Option<u64>) -> Result<(), String> {
    match version {
        Some(v) if v > KNOWN_VERSION => Err(format!("the {what} file was made by a newer Quire: not opened, not saved over. Update Quire to open it.")),
        _ => Ok(()),
    }
}

/// The library file (in the vault when it is open). One that won't read, or that a newer Quire made, is
/// never saved over until it reads (see `unreadable`); beside a locked vault nothing is read for it.
pub(crate) fn read_library(vs: &VaultLock, root: &Path) -> Result<Library, String> {
    let read = with_ctx_read(vs, root, |ctx| {
        if ctx.vault.is_some() {
            match ctx.load_meta("library")? {
                Some(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
                None => Ok(Library::default()),
            }
        } else {
            ctx.not_beside_a_locked_vault()?;
            Library::load(root)
        }
    })
    .and_then(|library: Library| not_newer("library", Some(library.version.into())).map(|_| library));
    let key = (root.to_string_lossy().into_owned(), "library".to_string());
    if let Ok(library) = &read {
        library::remember_places(root, &library.places());
        unreadable().remove(&key);
    } else {
        unreadable().insert(key);
    }
    read
}

pub(crate) fn write_library(vs: &VaultLock, root: &Path, library: &Library) -> Result<(), String> {
    // The places the window works in from now on, saved or not.
    library::remember_places(root, &library.places());
    if unreadable().contains(&(root.to_string_lossy().into_owned(), "library".to_string())) {
        return Err(not_saved_over("library"));
    }
    with_ctx(vs, root, |ctx| {
        if ctx.vault.is_some() {
            ctx.save_meta("library", &serde_json::to_string(library).map_err(|e| e.to_string())?)
        } else {
            ctx.not_beside_a_locked_vault()?;
            ctx.session_ok()?;
            library.save(root)
        }
    })
}

/// A state document: `Null` when there is none yet. One that is there but won't read (cut short by
/// a crash, a drive pulled mid-write) is an error, never `Null`: the app would save an empty one
/// over it and lose what was in it. It is set aside as `.broken` so the app starts again and the
/// reader still has it.
pub(crate) fn load_json(vs: &VaultLock, root: &str, name: &str) -> Result<serde_json::Value, String> {
    let text = match with_ctx_read(vs, Path::new(root), |ctx| ctx.load_meta(name)) {
        Ok(t) => {
            unreadable().remove(&(root.to_string(), name.to_string()));
            t
        }
        // Not read at all (the drive not answering, the vault not opening it): what is there stays
        // as it is, and no save goes over it until it reads (see `save_json`).
        Err(e) => {
            unreadable().insert((root.to_string(), name.to_string()));
            return Err(format!("the {name} file couldn't be read ({e}); it is left as it is"));
        }
    };
    let Some(text) = text else { return Ok(serde_json::Value::Null) };
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(v) => match not_newer(name, v.get("version").and_then(serde_json::Value::as_u64)) {
            Ok(()) => Ok(v),
            // Left as it is, and not saved over: a newer Quire still reads all of it.
            Err(e) => {
                unreadable().insert((root.to_string(), name.to_string()));
                Err(e)
            }
        },
        Err(e) => {
            with_ctx(vs, Path::new(root), |ctx| ctx.set_aside_meta(name));
            Err(format!("the {name} file couldn't be read ({e}); it was set aside as {name}.broken and a new one starts"))
        }
    }
}

/// Documents that couldn't be read when last loaded, by library and name: a screen that started
/// empty instead must not save that over what is there.
fn unreadable() -> std::sync::MutexGuard<'static, std::collections::HashSet<(String, String)>> {
    static U: std::sync::OnceLock<Mutex<std::collections::HashSet<(String, String)>>> = std::sync::OnceLock::new();
    U.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// Why a document that couldn't be read is not saved.
fn not_saved_over(name: &str) -> String {
    format!("the {name} file couldn't be read when the library opened: not saved over it, so nothing in it is lost. Open the library again once its drive answers.")
}

pub(crate) fn save_json(vs: &VaultLock, root: &str, name: &str, v: &serde_json::Value) -> Result<(), String> {
    if unreadable().contains(&(root.to_string(), name.to_string())) {
        return Err(not_saved_over(name));
    }
    with_ctx(vs, Path::new(root), |ctx| ctx.save_meta(name, &serde_json::to_string(v).map_err(|e| e.to_string())?))
}

/// `load_json` and `save_json` for a command: on a blocking thread (a cache or snapshot document runs
/// to megabytes).
async fn load_doc(vs: &VS<'_>, root: String, name: &'static str) -> Result<serde_json::Value, String> {
    let vs = vs.share();
    blocking(move || load_json(&vs, &root, name)).await
}

async fn save_doc(vs: &VS<'_>, root: String, name: &'static str, v: serde_json::Value) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || save_json(&vs, &root, name, &v)).await
}

/* ---------------- Viewing statistics ---------------- */

/// The summary of what was looked at (what the screens read), and the note that its log has more
/// than it does (set when a sitting first adds to the log, gone once the summary has caught up).
pub(crate) const STATS: &str = "stats";

pub(crate) const STATS_OPEN: &str = "stats.open";

/// A month's log of viewing: `stats.<yyyy-mm>`, a library document like the others (in the vault
/// when there is one), each record a batch of events.
pub(crate) fn stats_log(month: &str) -> Result<String, String> {
    let b = month.as_bytes();
    let ok = b.len() == 7 && b[4] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit());
    if ok { Ok(format!("stats.{month}")) } else { Err("not a month".into()) }
}

/// The library's documents by name (JSON, bytes or logs), in its vault when that is open.
pub(crate) fn doc_names(ctx: &Ctx) -> Vec<String> {
    let mut names: Vec<String> = match ctx.vault.as_deref() {
        Some(v) => v.meta_docs().into_iter().map(|(n, _)| n).collect(),
        None => std::fs::read_dir(&ctx.root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let file = e.file_name().to_string_lossy().into_owned();
                let rest = file.strip_prefix(".quire.")?;
                Some(rest.strip_suffix(".json").or_else(|| rest.strip_suffix(".log")).or_else(|| rest.strip_suffix(".bin"))?.to_string())
            })
            .collect(),
    };
    names.sort();
    names.dedup();
    names
}

/// The library's documents named `stats` or `stats.…`: the summary, its note, and every log there is
/// (whatever its name: an earlier version kept one a year).
pub(crate) fn stats_docs(ctx: &Ctx) -> Vec<String> {
    doc_names(ctx).into_iter().filter(|n| n == STATS || n.starts_with("stats.")).collect()
}

/// What the summary's reader needs to start: the summary as it was last saved (none yet: `None`),
/// whether the log has more than it (`open`: the last sitting ended without saving it), and the logs
/// there are (`months`), always: a summary the reader can't use (it doesn't parse, or a later
/// version wrote it) is made again from all of them.
#[derive(Serialize)]
pub(crate) struct StatsStart {
    text: Option<String>,
    open: bool,
    months: Vec<String>,
}

#[tauri::command]
pub(crate) async fn stats_start(vs: VS<'_>, root: String) -> Result<StatsStart, String> {
    let vs = vs.share();
    blocking(move || {
        with_ctx_read(&vs, Path::new(&root), |ctx| {
            let text = ctx.load_meta(STATS)?;
            let open = ctx.load_meta(STATS_OPEN)?.is_some();
            let months = stats_docs(ctx).into_iter().filter_map(|n| n.strip_prefix("stats.").filter(|m| stats_log(m).is_ok()).map(str::to_string)).collect();
            Ok(StatsStart { text, open, months })
        })
    })
    .await
}

/// A batch of events added to the end of its month's log (nothing rewritten). `first`: the first of
/// this sitting, so the note that the log is ahead of the summary is left before it.
#[tauri::command]
pub(crate) async fn stats_append(vs: VS<'_>, root: String, month: String, batch: String, first: bool) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let name = stats_log(&month)?;
        with_ctx(&vs, Path::new(&root), |ctx| {
            if first {
                ctx.save_meta(STATS_OPEN, "{}")?;
            }
            ctx.append_meta_record(&name, batch.as_bytes())
        })
    })
    .await
}

/// A month's batches from the `from`th on, as they were written: what a summary that stopped there
/// lacks. `mend`: a record cut short at the log's end (a write interrupted) is cut off first, so
/// what is added after it can be read.
#[tauri::command]
pub(crate) async fn stats_tail(vs: VS<'_>, root: String, month: String, from: usize, mend: bool) -> Result<Vec<String>, String> {
    let vs = vs.share();
    blocking(move || {
        let name = stats_log(&month)?;
        with_ctx(&vs, Path::new(&root), |ctx| {
            if mend {
                ctx.mend_meta_log(&name)?;
            }
            Ok(ctx.load_meta_records(&name)?.into_iter().skip(from).filter_map(|r| String::from_utf8(r).ok()).collect())
        })
    })
    .await
}

/// The summary saved, caught up with its log: the note that it wasn't goes.
#[tauri::command]
pub(crate) async fn stats_save(vs: VS<'_>, root: String, text: String) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        with_ctx(&vs, Path::new(&root), |ctx| {
            ctx.save_meta(STATS, &text)?;
            ctx.remove_meta(STATS_OPEN)
        })
    })
    .await
}

/// Everything kept about viewing gone: the summary, its note and every log.
#[tauri::command]
pub(crate) async fn stats_clear(vs: VS<'_>, root: String) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || with_ctx(&vs, Path::new(&root), |ctx| stats_docs(ctx).iter().try_for_each(|n| ctx.remove_meta(n)))).await
}

/* ---------------- Scrapbook ---------------- */

/// Scrapbook's file names: made by the app (`cover-<id>.jpg`, `sticker-<id>.png`), never a path.
pub(crate) fn blob_name(name: &str) -> Result<&str, String> {
    let ok = name.len() <= 96 && name.split_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && matches!(ext, "png" | "jpg"));
    if ok { Ok(name) } else { Err(format!("not a scrapbook file name: {name}")) }
}

/// The scrapbooks: each cover's layout (to edit again) and the custom stickers.
#[tauri::command]
pub(crate) async fn scrapbook_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "scrapbook").await
}

#[tauri::command]
pub(crate) async fn scrapbook_save(vs: VS<'_>, root: String, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "scrapbook", data).await
}

/// A rendered cover or a sticker, as bytes.
#[tauri::command]
pub(crate) async fn scrapbook_blob(vs: VS<'_>, root: String, name: String) -> Result<Response, String> {
    let name = blob_name(&name)?.to_string();
    let vs = vs.share();
    blocking(move || with_ctx_read(&vs, Path::new(&root), |ctx| ctx.load_blob(&name))?.map(Response::new).ok_or_else(|| format!("{name} is gone"))).await
}

#[tauri::command]
pub(crate) async fn scrapbook_blob_put(vs: VS<'_>, root: String, name: String, data_base64: String) -> Result<(), String> {
    use base64::Engine;
    let name = blob_name(&name)?.to_string();
    let vs = vs.share();
    blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64.as_bytes()).map_err(|e| format!("bad data: {e}"))?;
        with_ctx(&vs, Path::new(&root), |ctx| ctx.save_blob(&name, &bytes))
    })
    .await
}

/// A cover saved as a picture where the user says (a save dialog, opened here so the page never names
/// a path): PNG or JPEG by the name chosen, both made by the page. The path saved to, or none if
/// the dialog was cancelled.
#[tauri::command]
pub(crate) async fn scrapbook_export(app: tauri::AppHandle, name: String, png_base64: String, jpeg_base64: String) -> Result<Option<String>, String> {
    use base64::Engine;
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().set_file_name(&name).add_filter("PNG", &["png"]).add_filter("JPEG", &["jpg", "jpeg"]).save_file(move |p| {
        let _ = tx.send(p);
    });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.map_err(|e| e.to_string())?;
    let Some(picked) = picked else { return Ok(None) };
    let mut path = picked.into_path().map_err(|e| e.to_string())?;
    let ext = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase());
    let jpeg = matches!(ext.as_deref(), Some("jpg" | "jpeg"));
    if !jpeg && ext.as_deref() != Some("png") {
        path.as_mut_os_string().push(".png");
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(if jpeg { jpeg_base64 } else { png_base64 }.as_bytes()).map_err(|e| format!("bad data: {e}"))?;
    std::fs::write(&path, bytes).map_err(|e| format!("could not write {}: {e}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
pub(crate) async fn scrapbook_blob_delete(vs: VS<'_>, root: String, name: String) -> Result<(), String> {
    let name = blob_name(&name)?.to_string();
    let vs = vs.share();
    blocking(move || with_ctx(&vs, Path::new(&root), |ctx| ctx.remove_blob(&name))).await
}

/// Where the subjects of a picture are, for a sticker: the engine's mask, scaled to fit `max_side`;
/// of only a part of it (`crop`, fractions), to look closer.
#[tauri::command]
pub(crate) async fn scrapbook_cutout(app: tauri::AppHandle, vs: VS<'_>, root: String, path: String, max_side: u32, crop: Option<[f64; 4]>) -> Result<engine::CutOut, String> {
    let vs = vs.share();
    blocking(move || {
        let p = library::in_library(Path::new(&root), Path::new(&path))?;
        let mut bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&p))?;
        if media::classify(&p) == Some(media::MediaKind::Raw) {
            bytes = preview::embedded_jpeg_bytes(&bytes)?;
        }
        let state = app.state::<engine::EngineState>();
        engine::cutout(&app, &state, bytes, max_side.clamp(64, 4096), crop)
    })
    .await
}

#[tauri::command]
pub(crate) async fn load_history(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "history").await
}

#[tauri::command]
pub(crate) async fn save_history(vs: VS<'_>, root: String, history: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "history", history).await
}

/// What was where at the last full look at the library (and what went missing that had something
/// kept), so files moved outside the app are found again: `.quire.snapshot.json`, or in the vault.
#[tauri::command]
pub(crate) async fn snapshot_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "snapshot").await
}

#[tauri::command]
pub(crate) async fn snapshot_save(vs: VS<'_>, root: String, snapshot: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "snapshot", snapshot).await
}

#[tauri::command]
pub(crate) async fn load_cache(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "cache").await
}

#[tauri::command]
pub(crate) async fn save_cache(vs: VS<'_>, root: String, cache: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "cache", cache).await
}

/// Find's own state for a library (the basket: works kept to look at later), with the library.
#[tauri::command]
pub(crate) async fn find_state_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "find").await
}

#[tauri::command]
pub(crate) async fn find_state_save(vs: VS<'_>, root: String, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "find", data).await
}

/// People: who they are, which faces are whose, and which aren't, kept with the library.
#[tauri::command]
pub(crate) async fn people_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "people").await
}

#[tauri::command]
pub(crate) async fn people_save(vs: VS<'_>, root: String, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "people", data).await
}

/// What each screen was left showing in the library (filters, folded types, the duplicate check's
/// scope): kept with it, in its vault when it has one.
#[tauri::command]
pub(crate) async fn views_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "views").await
}

#[tauri::command]
pub(crate) async fn views_save(vs: VS<'_>, root: String, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "views", data).await
}

/// The library's Home: its board of blocks, which folders it shows, what the library opens on.
#[tauri::command]
pub(crate) async fn home_load(vs: VS<'_>, root: String, device: Option<String>) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, home_doc(device.as_deref())).await
}

#[tauri::command]
pub(crate) async fn home_save(vs: VS<'_>, root: String, device: Option<String>, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, home_doc(device.as_deref()), data).await
}

/// The Home of a phone or a tablet is its own, kept with the library beside the computer's.
fn home_doc(device: Option<&str>) -> &'static str {
    match device {
        Some("phone") => "home-phone",
        Some("tablet") => "home-tablet",
        _ => "home",
    }
}

/// The library's artists: who they are, their links to platforms, and the pictures given them.
#[tauri::command]
pub(crate) async fn artists_load(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    load_doc(&vs, root, "artists").await
}

#[tauri::command]
pub(crate) async fn artists_save(vs: VS<'_>, root: String, data: serde_json::Value) -> Result<(), String> {
    save_doc(&vs, root, "artists", data).await
}

#[cfg(test)]
mod home_doc_tests {
    use super::home_doc;

    #[test]
    fn each_device_has_its_own_home_and_nothing_else_names_a_document() {
        assert_eq!(home_doc(None), "home");
        assert_eq!(home_doc(Some("phone")), "home-phone");
        assert_eq!(home_doc(Some("tablet")), "home-tablet");
        assert_eq!(home_doc(Some("../tags")), "home");
    }
}

//! Edits and saved versions: an edit applied (a copy, or over the original with it kept for Revert),
//! a plugin's picture written or put in place of one, and the versions kept and reverted.

use crate::jobs::control;
use crate::library::{self, resolve, LibraryPlaces};
use crate::media::{self, MediaItem};
use crate::vault::Vault;
use crate::{blocking, edit, fsx, ops, versions, with_ctx, with_ctx_read, VS, VaultLock};
use serde::Serialize;
use std::path::{Path, PathBuf};

/* ---------------- edits ---------------- */

#[tauri::command]
pub(crate) async fn edit_tools() -> Result<edit::Tools, String> {
    blocking(|| Ok(edit::tools())).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditResult {
    item: MediaItem,
    /// (old, new) paths of originals moved away when replacing: kept for Revert (see versions.rs).
    trashed: Vec<(String, String)>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn edit_apply(vs: VS<'_>, root: String, library: LibraryPlaces, item: MediaItem, op: edit::Pipeline, replace: bool, job: Option<String>, on_progress: tauri::ipc::Channel<f32>) -> Result<EditResult, String> {
    let vs = vs.share();
    blocking(move || apply_edit(&vs, PathBuf::from(root), library, item, op, replace, job, on_progress)).await
}

#[allow(clippy::too_many_arguments)]
fn apply_edit(vs: &VaultLock, root: PathBuf, library: LibraryPlaces, item: MediaItem, op: edit::Pipeline, replace: bool, job: Option<String>, on_progress: tauri::ipc::Channel<f32>) -> Result<EditResult, String> {
    let (_job, ctl) = control(job.as_deref(), "Editing", "Edit");
    let trash = library::deletable(&root, &library.trash_path(&root))?;
    let tools = edit::tools();
    // The picture and its files: in the library (or a place it keeps outside), nothing hidden.
    let (primary, files) = item_paths(&root, &item.primary, &item.files)?;
    // Read the input sharing the vault, run ffmpeg holding nothing, then a moment alone with
    // the vault (or folder) to put the result in place. Nothing made in the clear beside a locked vault.
    let prepared = with_ctx_read(vs, &root, |ctx| {
        ctx.not_beside_a_locked_vault()?;
        edit::prepare(ctx, &primary, &op)
    })?;
    let produced = prepared.produce(&tools, &op, replace, &ctl, |p| {
        let _ = on_progress.send(p);
    })?;
    let (outcome, new_item) = with_ctx(vs, &root, |ctx| {
        ctx.not_beside_a_locked_vault()?;
        // The original, replaced, is kept for Revert; either way the result says what it was made from.
        let from = ctx.fingerprint(&primary).ok();
        let away = match (&from, replace) {
            (Some(fp), true) => versions::put_away_to(ctx, fp, &trash),
            _ => trash.clone(),
        };
        let o = edit::finish(ctx, &primary, &files, produced, replace, &away)?;
        if let Some(fp) = &from
            && let Err(e) = versions::note_made(ctx, &o.new_primary, fp, &primary, "edit", "edited")
        {
            eprintln!("[versions] {}: {e}", o.new_primary.display());
        }
        let dir = o.new_primary.parent().unwrap_or(&root).to_path_buf();
        let items = ctx.scan(&dir, &[]);
        let it = items.into_iter().find(|i| Path::new(&i.primary) == o.new_primary || i.files.iter().any(|f| Path::new(f) == o.new_primary)).ok_or("edited file not found after import")?;
        Ok::<_, String>((o, it))
    })?;
    let mut new_item = new_item;
    new_item.target_id = item.target_id.clone();
    new_item.album_key = item.album_key.clone();
    Ok(EditResult { item: new_item, trashed: outcome.trashed.iter().map(|(a, b)| (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned())).collect() })
}

/// An item's primary file and all its files, each one a command may move (`library::movable`): in the
/// library or a place it keeps outside, not the library itself, nothing hidden on the way.
fn item_paths(root: &Path, primary: &str, files: &[String]) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let primary = library::movable(root, Path::new(primary))?;
    let files = files.iter().map(|f| library::movable(root, Path::new(f))).collect::<Result<Vec<_>, _>>()?;
    Ok((primary, files))
}

/// A file name a plugin gives: one plain part, not hidden, and no `:` (on Windows, `C:x.png` names
/// another drive's folder and `x.png:s` a hidden stream of the file).
fn plugin_file_name(name: &str) -> Result<String, String> {
    use std::path::Component;
    let name = name.trim();
    let mut parts = Path::new(name).components();
    let one = matches!((parts.next(), parts.next()), (Some(Component::Normal(n)), None) if n == std::ffi::OsStr::new(name));
    if !one || name.contains(['/', '\\', ':']) || name.starts_with('.') {
        return Err("invalid file name".into());
    }
    Ok(name.to_string())
}

/// Save a new file into `dir` (collision-safe). Encrypted when a vault is open. Made `from` a
/// picture (a plugin's result, by plugin `by`): linked to it as a version, called `note`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_media_file(vs: VS<'_>, root: String, dir: String, name: String, data_base64: String, from: Option<String>, by: Option<String>, note: Option<String>) -> Result<String, String> {
    use base64::Engine;
    let root = PathBuf::from(root);
    let name = plugin_file_name(&name)?;
    let vs = vs.share();
    blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64.as_bytes()).map_err(|e| format!("bad data: {e}"))?;
        let (dir, from) = write_places(&root, &dir, from.as_deref())?;
        with_ctx(&vs, &root, |ctx| {
            ctx.not_beside_a_locked_vault()?;
            let mut target = dir.join(&name);
            let mut n = 1;
            while target.exists() || ctx.vault_id(&target).is_some() {
                target = dir.join(ops::with_suffix(Path::new(&name), n));
                n += 1;
            }
            match ctx.vault.as_deref_mut() {
                Some(v) => seal_bytes(v, &bytes, &media::rel_key(&root, &target))?,
                None => {
                    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                    if let Err(e) = std::fs::write(&target, &bytes) {
                        let _ = std::fs::remove_file(&target);
                        return Err(e.to_string());
                    }
                }
            }
            if let Some(from) = from.as_deref()
                && let Err(e) = ctx.fingerprint(from).and_then(|fp| versions::note_made(ctx, &target, &fp, from, by.as_deref().unwrap_or("plugin"), &version_note(note.as_deref())))
            {
                eprintln!("[versions] {}: {e}", target.display());
            }
            Ok(target.to_string_lossy().into_owned())
        })
    })
    .await
}

/// Where `write_media_file` writes (`dir`, inside the opened folder: what a plugin saves stays in the
/// library) and what it was made from (`from`, a picture of the library), `..` taken out.
pub(crate) fn write_places(root: &Path, dir: &str, from: Option<&str>) -> Result<(PathBuf, Option<PathBuf>), String> {
    let dir = library::confined(root, &resolve(root, dir)).map_err(|_| "plugins may only write inside the opened folder".to_string())?;
    let from = from.map(|f| library::in_library(root, Path::new(f))).transpose()?;
    Ok((dir, from))
}

/// Bytes in memory sealed into the open vault as `rel` and named in its index at once: never written in
/// the clear, not even to the system's temp folder. One the index can't name is taken back.
fn seal_bytes(v: &mut Vault, bytes: &[u8], rel: &str) -> Result<(), String> {
    if v.entry_by_rel(rel).is_some() {
        return Err(format!("{rel} is already in the vault"));
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let sealed = v.keys().seal_stream(&mut &bytes[..], now)?;
    let id = sealed.id().to_string();
    v.commit(sealed, rel)?;
    if let Err(e) = v.flush() {
        v.uncommit(&[id]);
        return Err(e);
    }
    Ok(())
}

/// What a plugin calls its versions ("cleaned", say): a short word or two, "edited" when it says nothing.
fn version_note(note: Option<&str>) -> String {
    let n: String = note.unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(24).collect();
    if n.is_empty() { "edited".into() } else { n }
}

/// A plugin's result in place of an item (the reader chose Overwrite): the item's files are kept
/// for Revert (see versions.rs) and the new file takes their place, linked to them as a version.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn replace_media_file(vs: VS<'_>, root: String, library: LibraryPlaces, item: MediaItem, name: String, data_base64: String, by: Option<String>, note: Option<String>) -> Result<EditResult, String> {
    use base64::Engine;
    let root = PathBuf::from(root);
    let trash = library::deletable(&root, &library.trash_path(&root))?;
    let name = plugin_file_name(&name)?;
    let vs = vs.share();
    blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64.as_bytes()).map_err(|e| format!("bad data: {e}"))?;
        // The picture and its files, where the result goes: inside the opened folder.
        let inside = |p: &str| library::confined(&root, Path::new(p)).and_then(|p| library::movable(&root, &p)).map_err(|_| "plugins may only write inside the opened folder".to_string());
        let primary = inside(&item.primary)?;
        let dir = primary.parent().ok_or("no folder")?.to_path_buf();
        let files = item.files.iter().map(|f| inside(f)).collect::<Result<Vec<_>, _>>()?;
        let (trashed, new_item) = with_ctx(&vs, &root, |ctx| {
            ctx.not_beside_a_locked_vault()?;
            let from = ctx.fingerprint(&primary).ok();
            let away = from.as_deref().map(|fp| versions::put_away_to(ctx, fp, &trash)).unwrap_or_else(|| trash.clone());
            // The result is written beside the picture first, under a name of its own; only once it is
            // whole is the original put away and the result given its place. A write that fails (the
            // drive full) leaves the original where it was, and a move that fails brings it back: the
            // picture is never out of sight with nothing in its place. Its name is picked once the
            // original is put away: the original's own place is free then.
            let free_name = |ctx: &fsx::Ctx| {
                let mut target = dir.join(&name);
                let mut n = 1;
                while target.exists() || ctx.vault_id(&target).is_some() {
                    target = dir.join(ops::with_suffix(Path::new(&name), n));
                    n += 1;
                }
                target
            };
            let staged = dir.join(format!(".{}.{}.part", name, std::process::id()));
            let written = match ctx.vault.as_deref_mut() {
                Some(v) => seal_bytes(v, &bytes, &media::rel_key(&root, &staged)),
                None => std::fs::write(&staged, &bytes).map_err(|e| e.to_string()),
            };
            if let Err(e) = written {
                let _ = ctx.remove(&staged);
                return Err(e);
            }
            let moved = match ctx.move_group(&files, &away) {
                Ok(m) => m,
                Err(e) => {
                    let _ = ctx.remove(&staged);
                    return Err(e);
                }
            };
            let target = free_name(ctx);
            if let Err(e) = ctx.move_one(&staged, &target) {
                // The original back where it was; the result goes, as it was never in place.
                for (src, dst) in files.iter().zip(moved.iter()) {
                    let _ = ctx.move_one(dst, src);
                }
                let _ = ctx.remove(&staged);
                return Err(e);
            }
            let trashed: Vec<(PathBuf, PathBuf)> = files.iter().cloned().zip(moved).collect();
            if let Some(fp) = &from
                && let Err(e) = versions::note_made(ctx, &target, fp, &primary, by.as_deref().unwrap_or("plugin"), &version_note(note.as_deref()))
            {
                eprintln!("[versions] {}: {e}", target.display());
            }
            let items = ctx.scan(&dir, &[]);
            let it = items.into_iter().find(|i| Path::new(&i.primary) == target || i.files.iter().any(|f| Path::new(f) == target)).ok_or("the new file was not found after writing it")?;
            Ok::<_, String>((trashed, it))
        })?;
        let mut new_item = new_item;
        new_item.target_id = item.target_id.clone();
        new_item.album_key = item.album_key.clone();
        Ok(EditResult { item: new_item, trashed: trashed.iter().map(|(a, b)| (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned())).collect() })
    })
    .await
}

/* ---------------- versions ---------------- */

/// Every version's link: what each was made from (for the duplicate check and Import).
#[tauri::command]
pub(crate) async fn versions_load(vs: VS<'_>, root: String) -> Result<versions::Versions, String> {
    let vs = vs.share();
    blocking(move || with_ctx_read(&vs, Path::new(&root), versions::load)).await
}

/// What a picture was made from, whether that is kept for Revert, and what was made from it.
#[tauri::command]
pub(crate) async fn version_info(vs: VS<'_>, root: String, path: String) -> Result<versions::Info, String> {
    let vs = vs.share();
    blocking(move || with_ctx_read(&vs, Path::new(&root), |ctx| versions::info(ctx, Path::new(&path)))).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reverted {
    item: MediaItem,
    /// (where it was, where it is now) for every file moved, in the order Undo moves them back.
    moves: Vec<(String, String)>,
}

/// A version replaced by the original kept for it: the version to the trash, the original back.
#[tauri::command]
pub(crate) async fn version_revert(vs: VS<'_>, root: String, library: LibraryPlaces, item: MediaItem) -> Result<Reverted, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let trash = library::deletable(&root, &library.trash_path(&root))?;
        let (primary, files) = item_paths(&root, &item.primary, &item.files)?;
        with_ctx(&vs, &root, |ctx| {
            ctx.not_beside_a_locked_vault()?;
            let r = versions::revert(ctx, &primary, &files, &trash)?;
            let dir = primary.parent().unwrap_or(&root).to_path_buf();
            let it = ctx.scan(&dir, &[]).into_iter().find(|i| i.files.iter().any(|f| r.restored.iter().any(|p| Path::new(f) == p))).ok_or("the original was not found after putting it back")?;
            let moves = r.moves.iter().map(|(a, b)| (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned())).collect();
            Ok(Reverted { item: MediaItem { target_id: item.target_id.clone(), album_key: item.album_key.clone(), ..it }, moves })
        })
    })
    .await
}

/// How many originals are kept for Revert, and their size.
#[tauri::command]
pub(crate) async fn kept_originals(vs: VS<'_>, root: String) -> Result<versions::Kept, String> {
    let vs = vs.share();
    blocking(move || with_ctx_read(&vs, Path::new(&root), |ctx| Ok(versions::kept(ctx)))).await
}

/// Every kept original deleted for good; the versions still say what they were made from.
#[tauri::command]
pub(crate) async fn kept_originals_forget(vs: VS<'_>, root: String) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || with_ctx(&vs, Path::new(&root), versions::forget_kept)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plugins_file_name_is_one_plain_part() {
        assert_eq!(plugin_file_name("  page 1 cleaned.png ").unwrap(), "page 1 cleaned.png");
        for bad in ["", "  ", ".", "..", ".hidden.png", "a/b.png", "a\\b.png", "C:x.png", "x.png:stream", "/x.png", "C:\\x.png"] {
            assert!(plugin_file_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn an_edit_takes_only_the_librarys_own_files() {
        let root = Path::new("/Volumes/Edit Card/Library");
        let paths = |files: &[&str]| item_paths(root, files[0], &files.iter().map(|f| f.to_string()).collect::<Vec<_>>());
        let ok = paths(&["/Volumes/Edit Card/Library/Trip/a.jpg", "/Volumes/Edit Card/Library/Trip/a.cr2"]).unwrap();
        assert_eq!(ok.0, root.join("Trip/a.jpg"));
        for bad in [
            &["/Volumes/Edit Card/Other/a.jpg"][..],
            &["/Volumes/Edit Card/Library/../Other/a.jpg"],
            &["/Volumes/Edit Card/Library/.quire.originals/x/a.jpg"],
            &["/Volumes/Edit Card/Library/Trip/a.jpg", "/Volumes/Edit Card/Library/.vault/index"],
        ] {
            assert!(paths(bad).is_err(), "{bad:?}");
        }
    }
}

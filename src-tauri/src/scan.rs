//! Scanning the library: what waits in Sort, everything for Browse, a folder, the trash and its
//! emptying, PDFs, and the folders a scan couldn't read.

use crate::jobs::{control, in_batches};
use crate::library::{self, resolve, LibraryPlaces};
use crate::media::{self, MediaItem};
use crate::vaultcmds::VaultProgress;
use crate::{blocking, files, listing, ops, pdf, versions, with_ctx, with_ctx_read, VS, VaultLock};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/* ---------------- scanning ---------------- */

#[tauri::command]
pub(crate) async fn scan_unsorted(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<MediaItem>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        if !root.is_dir() {
            return Err(format!("{} is not a directory", root.display()));
        }
        library::learn_places(&root, &library);
        let mut exclude: Vec<PathBuf> = library.targets.iter().map(|t| resolve(&root, &t.path)).collect();
        exclude.push(library.trash_path(&root));
        exclude.extend(library.album_root_paths(&root));
        Ok(with_ctx_read(&vs, &root, |ctx| ctx.scan(&root, &exclude)))
    })
    .await
}

#[tauri::command]
pub(crate) async fn scan_all(vs: VS<'_>, root: String, library: LibraryPlaces, include_albums: bool) -> Result<Vec<MediaItem>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        // Until this scan has finished, nothing of the library counts as seen: one that fails or is
        // cut short part-way leaves it so.
        note_unread(&root, std::slice::from_ref(&root));
        if !root.is_dir() {
            return Err(format!("{} is not a directory", root.display()));
        }
        library::learn_places(&root, &library);
        let trash = library.trash_path(&root);
        let mut exclude = vec![trash.clone()];
        if !include_albums {
            exclude.extend(library.album_root_paths(&root));
        }
        let targets: Vec<(String, PathBuf)> = library.targets.iter().map(|t| (t.id.clone(), resolve(&root, &t.path))).collect();
        let album_roots = library.album_root_paths(&root);
        // The sort targets kept outside the library's folder, and its album folders there when albums
        // are asked for: each walked once (one inside another is walked with it).
        let outside = outside_places(&root, targets.iter().map(|(_, d)| d).chain(album_roots.iter().filter(|_| include_albums)));
        let (mut items, mut unread) = listing::noting(|| {
            with_ctx_read(&vs, &root, |ctx| {
                let mut items = ctx.scan(&root, &exclude);
                for dir in &outside {
                    items.extend(ctx.scan(dir, &exclude));
                }
                items
            })
        });
        // A sort target or album folder kept on a drive that isn't there: nothing under it was seen,
        // which isn't the same as gone.
        unread.extend(targets.iter().map(|(_, dir)| dir).chain(&album_roots).filter(|dir| !dir.starts_with(&root) && !dir.is_dir()).cloned());
        note_unread(&root, &unread);
        for item in &mut items {
            let p = Path::new(&item.primary);
            if include_albums {
                item.album_key = album_roots.iter().find_map(|ar| {
                    let rel = p.strip_prefix(ar).ok()?;
                    let first = rel.components().next()?;
                    Some(media::rel_key(&root, &ar.join(first.as_os_str())))
                });
            }
            item.target_id = targets.iter().filter(|(_, dir)| p.starts_with(dir)).max_by_key(|(_, dir)| dir.components().count()).map(|(id, _)| id.clone());
        }
        Ok(items)
    })
    .await
}

/// Folders outside the library's own that are there to walk, each once: one inside another (or named
/// twice) is left to the walk of the outer one.
fn outside_places<'a>(root: &Path, dirs: impl Iterator<Item = &'a PathBuf>) -> Vec<PathBuf> {
    let dirs: Vec<PathBuf> = dirs.filter(|d| !d.starts_with(root) && d.is_dir()).map(|d| library::lexical(d)).collect();
    let mut out: Vec<PathBuf> = Vec::new();
    for d in &dirs {
        if !dirs.iter().any(|o| o != d && d.starts_with(o)) && !out.contains(d) {
            out.push(d.clone());
        }
    }
    out
}

/// The folders the last full scan of each library (`scan_all`) couldn't read or reach: root → their
/// keys (see `scan_unread`).
static UNREAD: Mutex<std::collections::BTreeMap<PathBuf, Vec<String>>> = Mutex::new(std::collections::BTreeMap::new());

pub(crate) fn note_unread(root: &Path, unread: &[PathBuf]) {
    let mut keys: Vec<String> = unread.iter().map(|d| media::rel_key(root, d)).collect();
    keys.sort();
    keys.dedup();
    UNREAD.lock().unwrap_or_else(|p| p.into_inner()).insert(library::lexical(root), keys);
}

/// The folders the last full scan of `root` couldn't read (a folder it may not open, one that failed
/// while it was read) or reach (a sort target or album folder on a drive that isn't plugged in): as
/// keys from the library's root with `/`, whole paths for those outside it, and "" for the whole
/// library (a scan that failed or was cut short). What was kept for files under them stays as it was:
/// they aren't known to be gone.
#[tauri::command]
pub(crate) fn scan_unread(root: String) -> Vec<String> {
    UNREAD.lock().unwrap_or_else(|p| p.into_inner()).get(&library::lexical(Path::new(&root))).cloned().unwrap_or_default()
}

/// A PDF the library's walk meets (see `scan_pdfs`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PdfFound {
    pub(crate) key: String,
    pub(crate) size: u64,
    /// As items have it: milliseconds since 1970.
    modified: u64,
    primary: String,
}

/// Every PDF in the library, as a full scan walks it (the folder, and the sort targets and album folders
/// it keeps outside it; not the trash, nothing hidden): PDFs are no scan items, so a PDF moved or renamed
/// outside the app is found again from these.
#[tauri::command]
pub(crate) async fn scan_pdfs(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<PdfFound>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        library::learn_places(&root, &library);
        Ok(pdfs_in_library(&vs, &root, &library))
    })
    .await
}

pub(crate) fn pdfs_in_library(vs: &VaultLock, root: &Path, library: &LibraryPlaces) -> Vec<PdfFound> {
    let exclude = [library.trash_path(root)];
    let outside: Vec<PathBuf> = library.targets.iter().map(|t| resolve(root, &t.path)).chain(library.album_root_paths(root)).filter(|d| !d.starts_with(root) && d.is_dir()).collect();
    let files = with_ctx_read(vs, root, |ctx| {
        let mut files = ctx.list_files(root, &exclude);
        for dir in &outside {
            files.extend(ctx.list_files(dir, &exclude));
        }
        files
    });
    let mut seen = std::collections::HashSet::new();
    files
        .into_iter()
        .filter(|f| pdf::is_pdf(&f.path) && seen.insert(f.path.clone()))
        .map(|f| PdfFound { key: media::rel_key(root, &f.path), size: f.size, modified: f.modified, primary: f.path.to_string_lossy().into_owned() })
        .collect()
}

#[tauri::command]
pub(crate) async fn scan_dir(vs: VS<'_>, root: String, dir: String) -> Result<Vec<MediaItem>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let dir = library::in_library(&root, &resolve(&root, &dir))?;
        Ok(with_ctx_read(&vs, &root, |ctx| ctx.scan(&dir, &[])))
    })
    .await
}

#[tauri::command]
pub(crate) async fn scan_trash(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<MediaItem>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let trash = library.trash_path(&root);
        Ok(with_ctx_read(&vs, &root, |ctx| ctx.scan(&trash, &[])))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrashInfo {
    path: String,
    files: usize,
    bytes: u64,
}

#[tauri::command]
pub(crate) async fn trash_info(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<TrashInfo, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let trash = library.trash_path(&root);
        let files = with_ctx_read(&vs, &root, |ctx| ctx.list_files(&trash, &[]));
        Ok(TrashInfo { path: trash.to_string_lossy().into_owned(), files: files.len(), bytes: files.iter().map(|f| f.size).sum() })
    })
    .await
}

/// The trash emptied for good, as an Activity job (`job`: Pause and Stop reach it between files;
/// `on_progress`: how many have gone). Gives back how many files went: when stopped, those deleted
/// so far (the rest stay in the trash).
#[tauri::command]
pub(crate) async fn empty_trash(vs: VS<'_>, root: String, library: LibraryPlaces, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Emptying the trash", "Trash");
        let root = PathBuf::from(root);
        // Only ever a folder inside the library, and not the library itself or a hidden one in it: a
        // trash folder named otherwise (a library file from elsewhere, a slip) would be emptied for good.
        let trash = library::deletable(&root, &library.trash_path(&root))?;
        let (files, links) = with_ctx_read(&vs, &root, |ctx| Ok::<_, String>((ctx.list_files(&trash, &[]), versions::load(ctx)?)))?;
        // Listed now, so nothing trashed while this runs goes with them.
        let rest = ops::rest_of(&trash, &files.iter().map(|f| f.path.clone()).collect::<Vec<_>>());
        // Versions among them take the originals kept for them along.
        let mut gone: Vec<String> = Vec::new();
        let mut say = files::told(on_progress, &root);
        say(0, files.len(), &trash);
        let done = in_batches(&vs, &root, &ctl, &files, |ctx, f| {
            if versions::could_be_version(&links, f.size)
                && let Ok(fp) = ctx.fingerprint(&f.path)
            {
                gone.push(fp);
            }
            ctx.remove(&f.path)
        }, |n| say(n, files.len(), &files[n - 1].path));
        with_ctx(&vs, &root, |ctx| {
            if done == Ok(files.len()) {
                // The folders deleted with them, kept in a vault by a hidden file each.
                ctx.forget_dir(&trash)?;
                // Also what else was there (files that aren't pictures) and the folders left empty.
                ops::purge_rest(&trash, &rest, false);
            }
            // Also when it stopped or failed part-way: for those that did go.
            versions::forget(ctx, gone)
        })?;
        done
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_kept_outside_are_walked_each_once() {
        let base = std::env::temp_dir().join(format!("ms-outside-places-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("lib");
        for d in ["lib/Inside", "Targets/Keep", "Albums", "Comics"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        let dirs = [root.join("Inside"), base.join("Targets/Keep"), base.join("Targets"), base.join("Albums"), base.join("Albums"), base.join("Comics/../Comics"), base.join("Gone")];
        // Inside the library: its own walk. A target inside another: with it. Named twice, or a drive
        // not there: once, or not at all.
        assert_eq!(outside_places(&root, dirs.iter()), vec![base.join("Targets"), base.join("Albums"), base.join("Comics")]);
        let _ = std::fs::remove_dir_all(&base);
    }
}

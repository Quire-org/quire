//! Moving files: Sort's moves, the trash and undo, folders moved whole, and the Files tab's listing,
//! new folders, moves, renames and deletes.

use crate::fsx::{self, Ctx};
use crate::jobs::{control, in_batches};
use crate::library::{self, resolve, LibraryPlaces};
use crate::media::{self, MediaItem};
use crate::{blocking, jobctl, versions, with_ctx, with_ctx_read, VS, VaultLock};
use serde::Serialize;
use std::path::{Path, PathBuf};

/* ---------------- moving ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MoveResult {
    moved: Vec<(String, String)>,
    item: MediaItem,
}

fn rebuild_item(ctx: &Ctx, item: &MediaItem, new_files: &[PathBuf]) -> MediaItem {
    let idx = item.files.iter().position(|f| f == &item.primary).unwrap_or(0);
    let fallback = PathBuf::from(&item.primary);
    let primary = new_files.get(idx).unwrap_or(&fallback);
    let parent = primary.parent().unwrap_or(&ctx.root);
    MediaItem {
        key: media::rel_key(&ctx.root, primary),
        primary: primary.to_string_lossy().into_owned(),
        files: new_files.iter().map(|f| f.to_string_lossy().into_owned()).collect(),
        dir: media::rel_key(&ctx.root, parent),
        vault_id: ctx.vault_id(primary),
        ..item.clone()
    }
}

fn move_item_to(vs: &VaultLock, root: &Path, item: &MediaItem, dest_dir: &Path) -> Result<MoveResult, String> {
    let files = item.files.iter().map(|f| library::movable(root, Path::new(f))).collect::<Result<Vec<_>, _>>()?;
    with_ctx(vs, root, |ctx| {
        let new_files = ctx.move_group(&files, dest_dir)?;
        let moved = files.iter().zip(new_files.iter()).map(|(a, b)| (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned())).collect();
        Ok(MoveResult { moved, item: rebuild_item(ctx, item, &new_files) })
    })
}

#[tauri::command]
pub(crate) async fn move_item(vs: VS<'_>, root: String, item: MediaItem, dest: String) -> Result<MoveResult, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let dest_dir = library::in_library(&root, &resolve(&root, &dest))?;
        move_item_to(&vs, &root, &item, &dest_dir)
    })
    .await
}

#[tauri::command]
pub(crate) async fn trash_item(vs: VS<'_>, root: String, library: LibraryPlaces, item: MediaItem) -> Result<MoveResult, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let trash = library::deletable(&root, &library.trash_path(&root))?;
        move_item_to(&vs, &root, &item, &trash)
    })
    .await
}

/// Undo helper: put files back exactly where they were.
#[tauri::command]
pub(crate) async fn restore_files(vs: VS<'_>, root: String, moves: Vec<(String, String)>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        with_ctx(&vs, &root, |ctx| restore(ctx, &root, &moves))
    })
    .await
}

/// Files put back where they were, all of them or none: one that is back already (an Undo that went
/// half way before) is left; one that can't go back takes those moved before it back again, so a pair
/// is never left half restored.
pub(crate) fn restore(ctx: &mut Ctx, root: &Path, moves: &[(String, String)]) -> Result<(), String> {
    let mut done: Vec<(PathBuf, PathBuf)> = Vec::new();
    let one = |ctx: &mut Ctx, orig: &Path, cur: &Path| -> Result<bool, String> {
        // Undo puts files back where they were in the library (or a sort target it keeps outside),
        // from where they are in it now, never anywhere else.
        let (orig, cur) = (&library::in_library(root, orig)?, &library::movable(root, cur)?);
        let there = |ctx: &Ctx, p: &Path| p.exists() || ctx.vault_id(p).is_some();
        if there(ctx, orig) {
            if !there(ctx, cur) {
                return Ok(false);
            }
            return Err(format!("cannot restore, {} already exists", orig.display()));
        }
        ctx.move_one(cur, orig)?;
        Ok(true)
    };
    for (orig, cur) in moves {
        let (orig, cur) = (PathBuf::from(orig), PathBuf::from(cur));
        match one(ctx, &orig, &cur) {
            Ok(true) => done.push((orig, cur)),
            Ok(false) => {}
            Err(e) => {
                for (orig, cur) in done.iter().rev() {
                    let _ = ctx.move_one(orig, cur);
                }
                return Err(e);
            }
        }
    }
    Ok(())
}

/// A folder moved into `dest`. Onto another drive it is copied file by file, as an Activity job (`job`:
/// Pause and Stop reach it between files); stopped, the copy made so far goes again and the folder
/// stays where it was ("stopped").
#[tauri::command]
pub(crate) async fn move_dir(vs: VS<'_>, root: String, dir: String, dest: String, job: Option<String>) -> Result<String, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Moving a folder", "Files");
        let root = PathBuf::from(root);
        let dir = library::movable(&root, Path::new(&dir))?;
        let dest_dir = library::in_library(&root, &resolve(&root, &dest))?;
        with_ctx(&vs, &root, |ctx| {
            // Nothing of the library made or moved in the clear beside a locked vault.
            ctx.not_beside_a_locked_vault()?;
            ctx.move_dir(&dir, &dest_dir, &ctl).map(|p| p.to_string_lossy().into_owned())
        })
    })
    .await
}

/* ---------------- files tab ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    modified: u64,
    encrypted: bool,
    /// Vault object id when encrypted (for thumbnails through the vault protocol).
    vault_id: Option<String>,
    /// Number of files below a folder (recursive).
    count: usize,
}

#[tauri::command]
pub(crate) async fn list_dir(vs: VS<'_>, root: String, dir: String) -> Result<Vec<DirEntryInfo>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let dir = library::in_library(&root, &resolve(&root, &dir))?;
        Ok(with_ctx_read(&vs, &root, |ctx| {
            // One walk of the tree: each file counts towards the subfolder it is under. (A walk per
            // subfolder and then one more for the direct files read everything twice.)
            let all = ctx.list_files(&dir, &[]);
            let mut totals: std::collections::HashMap<std::ffi::OsString, (_, _, usize)> = std::collections::HashMap::new();
            for f in &all {
                let Ok(rel) = f.path.strip_prefix(&dir) else { continue };
                let mut parts = rel.components();
                let (Some(first), Some(_)) = (parts.next(), parts.next()) else { continue };
                let t = totals.entry(first.as_os_str().to_os_string()).or_insert((0, 0, 0));
                t.0 += f.size;
                t.1 = t.1.max(f.modified);
                t.2 += 1;
            }
            let mut out: Vec<DirEntryInfo> = ctx
                .subdirs(&dir)
                .into_iter()
                .map(|d| {
                    let (size, modified, count) = d.file_name().and_then(|n| totals.get(n)).copied().unwrap_or((0, 0, 0));
                    DirEntryInfo { name: d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), path: d.to_string_lossy().into_owned(), is_dir: true, size, modified, encrypted: false, vault_id: None, count }
                })
                .collect();
            let mut files: Vec<DirEntryInfo> = all
                .into_iter()
                .filter(|f| f.path.parent() == Some(dir.as_path()))
                .map(|f| {
                    let vid = ctx.vault_id(&f.path);
                    DirEntryInfo { name: f.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), path: f.path.to_string_lossy().into_owned(), is_dir: false, size: f.size, modified: f.modified, encrypted: vid.is_some(), vault_id: vid, count: 0 }
                })
                .collect();
            files.sort_by_key(|a| a.name.to_lowercase());
            out.extend(files);
            out
        }))
    })
    .await
}

/// A name a file or folder is given in Files: one part (no `/` or `\`), and not hidden: a name
/// starting with a dot is left out of every listing, so what was named so would seem to vanish.
pub(crate) fn plain_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return Err("invalid name".into());
    }
    if name.starts_with('.') {
        return Err(format!("\"{name}\": a name can't start with a dot (it would be hidden)"));
    }
    Ok(name)
}

#[tauri::command]
pub(crate) async fn fs_mkdir(vs: VS<'_>, root: String, dir: String, name: String) -> Result<String, String> {
    let root = PathBuf::from(root);
    let target = library::confined(&root, &resolve(&root, &dir).join(plain_name(&name)?))?;
    let vs = vs.share();
    blocking(move || {
        with_ctx(&vs, &root, |ctx| {
            ctx.make_dir(&target)?;
            Ok(target.to_string_lossy().into_owned())
        })
    })
    .await
}

/// Move files and folders into `dest` (a logical folder), as an Activity job (`job`: Pause and Stop
/// reach it between them). Returns new paths, in the order given: when stopped, of the first ones
/// (those moved).
#[tauri::command]
pub(crate) async fn fs_move(vs: VS<'_>, root: String, paths: Vec<String>, dest: String, job: Option<String>) -> Result<Vec<String>, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Moving files", "Files");
        move_paths(&vs, &PathBuf::from(root), &paths, &dest, &ctl)
    })
    .await
}

/// `fs_move`'s work: what is moved and where to are in the library (`library::movable`,
/// `library::in_library`), all of them checked before anything moves.
pub(crate) fn move_paths(vs: &VaultLock, root: &Path, paths: &[String], dest: &str, ctl: &jobctl::Control) -> Result<Vec<String>, String> {
    let dest_dir = library::in_library(root, &resolve(root, dest))?;
    let paths = paths.iter().map(|p| library::movable(root, Path::new(p))).collect::<Result<Vec<_>, _>>()?;
    // One failing halfway: what moved before it is told all the same (as `MovedSome`), so the
    // app can follow those files; else their ratings and tags would wait for the next scan.
    let mut out = vec![];
    let moved = in_batches(vs, root, ctl, &paths, |ctx, p| {
        // Nothing of the library made or moved in the clear beside a locked vault.
        ctx.not_beside_a_locked_vault()?;
        if dest_dir.starts_with(p) {
            return Err("cannot move a folder into itself".to_string());
        }
        let is_dir = p.is_dir() || ctx.subdirs(p.parent().unwrap_or(root)).iter().any(|d| d == p);
        let np = if is_dir { ctx.move_dir(p, &dest_dir, ctl)? } else { ctx.move_group(std::slice::from_ref(p), &dest_dir)?.swap_remove(0) };
        out.push(np.to_string_lossy().into_owned());
        Ok(())
    }, |_| {});
    match moved {
        Ok(_) => Ok(out),
        Err(e) if out.is_empty() => Err(e),
        Err(e) => Err(format!("MovedSome:{}:{e}", serde_json::to_string(&out).unwrap_or_default())),
    }
}

#[tauri::command]
pub(crate) async fn fs_rename(vs: VS<'_>, root: String, path: String, new_name: String) -> Result<String, String> {
    let root = PathBuf::from(root);
    let p = library::confined(&root, Path::new(&path)).and_then(|p| library::movable(&root, &p))?;
    let new_name = plain_name(&new_name)?.to_string();
    let vs = vs.share();
    blocking(move || with_ctx(&vs, &root, |ctx| rename_entry(ctx, &root, &p, &new_name)).map(|t| t.to_string_lossy().into_owned())).await
}

/// A file or folder of the library given a new name where it is. A name another entry has already is
/// refused; one that differs only in letter case names the same entry on a drive that doesn't tell
/// case apart (macOS's and Windows' own), and is a rename all the same.
pub(crate) fn rename_entry(ctx: &mut Ctx, root: &Path, p: &Path, new_name: &str) -> Result<PathBuf, String> {
    let target = p.parent().unwrap_or(root).join(new_name);
    let is_dir = p.is_dir() || ctx.subdirs(p.parent().unwrap_or(root)).iter().any(|d| d == p);
    if is_dir {
        ctx.rename_dir(p, &target)?;
    } else {
        if (target.exists() && !fsx::same_entry(p, &target)) || ctx.vault_id(&target).is_some() {
            return Err(format!("{new_name} already exists"));
        }
        ctx.move_one(p, &target)?;
    }
    Ok(target)
}

/// Delete files and folders for good (the Files tab's own trash is the app trash folder), as an Activity
/// job (`job`: Pause and Stop reach it between files). Gives back how many files went: when stopped,
/// those deleted so far.
#[tauri::command]
pub(crate) async fn fs_delete(vs: VS<'_>, root: String, paths: Vec<String>, job: Option<String>) -> Result<usize, String> {
    let root = PathBuf::from(root);
    // Deleting for good: only inside the library, never the library itself or anything hidden in it
    // (its vault, its own files), whatever path was handed over.
    let paths = paths.iter().map(|p| library::deletable(&root, Path::new(p))).collect::<Result<Vec<_>, _>>()?;
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Deleting files", "Files");
        // Every file to go, each path's in a run of its own (`ends`: where each run ends).
        let (files, ends, links) = with_ctx_read(&vs, &root, |ctx| {
            let (mut files, mut ends) = (Vec::new(), Vec::new());
            for p in &paths {
                let is_dir = p.is_dir() || ctx.subdirs(p.parent().unwrap_or(&root)).iter().any(|d| d == p);
                if is_dir {
                    files.extend(ctx.list_files(p, &[]).into_iter().map(|f| f.path));
                } else {
                    files.push(p.clone());
                }
                ends.push(files.len());
            }
            Ok::<_, String>((files, ends, versions::load(ctx)?))
        })?;
        // Versions among them take the originals kept for them along (as emptying the trash does).
        let mut gone: Vec<String> = Vec::new();
        let done = in_batches(&vs, &root, &ctl, &files, |ctx, f| {
            // Its size as stored: an encrypted file's from the vault (the drive has none by its name).
            if let Some((size, _)) = ctx.stat(f)
                && versions::could_be_version(&links, size)
                && let Ok(fp) = ctx.fingerprint(f)
            {
                gone.push(fp);
            }
            ctx.remove(f)
        }, |_| {});
        let reached = *done.as_ref().unwrap_or(&0);
        with_ctx(&vs, &root, |ctx| {
            // Each path all of whose files went goes itself (a folder, and what is left in it).
            for (p, end) in paths.iter().zip(&ends) {
                if *end > reached {
                    break;
                }
                ctx.forget_dir(p)?;
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(p);
                }
            }
            versions::forget(ctx, gone)
        })?;
        done
    })
    .await
}

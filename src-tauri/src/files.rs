//! Moving files: Sort's moves, the trash and undo, folders moved whole, and the Files tab's listing,
//! new folders, moves, renames and deletes.

use crate::fsx::{self, Ctx};
use crate::jobs::{control, in_batches};
use crate::library::{self, resolve, LibraryPlaces};
use crate::media::{self, MediaItem};
use crate::vaultcmds::VaultProgress;
use crate::{blocking, jobctl, ops, versions, with_ctx, with_ctx_read, VS, VaultLock};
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
        move_folder(&vs, &root, &dir, &dest_dir, &ctl).map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

/// A folder moved whole into `dest_dir`, its disk part and its vault part. The vault is held only to
/// name it and to have the vault's part follow: a copy onto another drive (file by file, paused as
/// long as Activity has it paused) holds nothing, so the library's encrypted pictures still show
/// meanwhile.
pub(crate) fn move_folder(vs: &VaultLock, root: &Path, dir: &Path, dest_dir: &Path, ctl: &jobctl::Control) -> Result<PathBuf, String> {
    let (target, copy) = with_ctx(vs, root, |ctx| {
        // Nothing of the library made or moved in the clear beside a locked vault.
        ctx.not_beside_a_locked_vault()?;
        let (target, copy) = ctx.move_dir_start(dir, dest_dir)?;
        if !copy {
            ctx.move_dir_end(dir, &target)?;
        }
        Ok::<_, String>((target, copy))
    })?;
    if copy {
        crate::albums::copy_across(dir, &target, ctl)?;
        with_ctx(vs, root, |ctx| ctx.move_dir_end(dir, &target))?;
    }
    Ok(target)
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

/// How far a job over many files has got, for Activity: `done` of `total`, and the key of the file
/// it is on.
pub(crate) fn told(on_progress: tauri::ipc::Channel<VaultProgress>, root: &Path) -> impl FnMut(usize, usize, &Path) + use<'_> {
    move |done, total, at| {
        let _ = on_progress.send(VaultProgress { done, total, bytes: 0, total_bytes: 0, current: media::rel_key(root, at) });
    }
}

/// Move files and folders into `dest` (a logical folder), as an Activity job (`job`: Pause and Stop
/// reach it between them; `on_progress`: how many have moved). Returns new paths, in the order
/// given: when stopped, of those moved ("" for one not moved before one that did).
#[tauri::command]
pub(crate) async fn fs_move(vs: VS<'_>, root: String, paths: Vec<String>, dest: String, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<Vec<String>, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Moving files", "Files");
        let root = PathBuf::from(root);
        move_paths(&vs, &root, &paths, &dest, &ctl, told(on_progress, &root))
    })
    .await
}

/// What moves as one, by place in `paths`: a folder; a picture's files (a RAW and its JPEG, a live
/// photo's still and its clip, a sidecar: one folder, one name, as `media::build_items` groups them),
/// onto names alike (`a (1).jpg` beside `a (1).cr2`, never one renamed and one not); any other file.
fn moved_together(paths: &[PathBuf], dirs: &[bool]) -> Vec<Vec<usize>> {
    let mut units: Vec<Vec<usize>> = Vec::new();
    let mut pictures: std::collections::HashMap<(PathBuf, String), usize> = std::collections::HashMap::new();
    for (i, p) in paths.iter().enumerate() {
        if let Some(group) = (!dirs[i]).then(|| media::picture_group(p, Path::new(""))).flatten() {
            if let Some(&u) = pictures.get(&group) {
                units[u].push(i);
                continue;
            }
            pictures.insert(group, units.len());
        }
        units.push(vec![i]);
    }
    units
}

/// `fs_move`'s work: what is moved and where to are in the library (`library::movable`,
/// `library::in_library`), all of them checked before anything moves. `told`: how many have moved.
pub(crate) fn move_paths(vs: &VaultLock, root: &Path, paths: &[String], dest: &str, ctl: &jobctl::Control, mut told: impl FnMut(usize, usize, &Path)) -> Result<Vec<String>, String> {
    let dest_dir = library::in_library(root, &resolve(root, dest))?;
    let paths = paths.iter().map(|p| library::movable(root, Path::new(p))).collect::<Result<Vec<_>, _>>()?;
    if paths.iter().any(|p| dest_dir.starts_with(p)) {
        return Err("cannot move a folder into itself".to_string());
    }
    // Which are folders, on the drive or only in the vault.
    let dirs: Vec<bool> = with_ctx_read(vs, root, |ctx| paths.iter().map(|p| p.is_dir() || ctx.subdirs(p.parent().unwrap_or(root)).iter().any(|d| d == p)).collect());
    let units = moved_together(&paths, &dirs);
    // One failing halfway: what moved before it is told all the same (as `MovedSome`), so the
    // app can follow those files; else their ratings and tags would wait for the next scan.
    let mut out = vec![String::new(); paths.len()];
    let (mut done, total) = (0, paths.len());
    let mut at = 0;
    let mut moved = Ok(());
    while at < units.len() && ctl.go_on() {
        let step = if dirs[units[at][0]] {
            // A folder on its own (see `move_folder`: a copy onto another drive holds no vault).
            let i = units[at][0];
            move_folder(vs, root, &paths[i], &dest_dir, ctl).map(|np| {
                out[i] = np.to_string_lossy().into_owned();
                done += 1;
                told(done, total, &paths[i]);
                1
            })
        } else {
            // The files up to the next folder, each picture's together, in batches.
            let end = units[at..].iter().position(|u| dirs[u[0]]).map_or(units.len(), |n| at + n);
            in_batches(vs, root, ctl, &units[at..end], |ctx, unit| {
                // Nothing of the library made or moved in the clear beside a locked vault.
                ctx.not_beside_a_locked_vault()?;
                let files: Vec<PathBuf> = unit.iter().map(|&i| paths[i].clone()).collect();
                for (&i, np) in unit.iter().zip(ctx.move_group(&files, &dest_dir)?) {
                    out[i] = np.to_string_lossy().into_owned();
                }
                done += unit.len();
                told(done, total, &paths[unit[0]]);
                Ok(())
            }, |_| {})
        };
        match step {
            Ok(n) => at += n,
            Err(e) => {
                moved = Err(e);
                break;
            }
        }
    }
    // Those not reached (stopped) are left off the end.
    while out.last().is_some_and(String::is_empty) {
        out.pop();
    }
    match moved {
        Ok(()) => Ok(out),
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

/// A folder nothing is left in removed (an album taken apart). One that still holds anything stays, a
/// hidden file too; only the notes the system keeps of a folder's look go with it.
#[tauri::command]
pub(crate) async fn fs_remove_empty(root: String, path: String) -> Result<(), String> {
    let root = PathBuf::from(root);
    let dir = library::deletable(&root, Path::new(&path))?;
    blocking(move || {
        remove_empty(&dir);
        Ok(())
    })
    .await
}

fn remove_empty(dir: &Path) {
    let looks = [".DS_Store", "Thumbs.db", "desktop.ini"];
    let Ok(names) = std::fs::read_dir(dir).and_then(|rd| rd.map(|e| e.map(|e| e.file_name())).collect::<Result<Vec<_>, _>>()) else { return };
    if names.iter().all(|n| looks.iter().any(|l| n == l)) {
        for n in names {
            let _ = std::fs::remove_file(dir.join(n));
        }
        // Refused for one something came into meanwhile.
        let _ = std::fs::remove_dir(dir);
    }
}

/// Delete files and folders for good (the Files tab's own trash is the app trash folder), as an Activity
/// job (`job`: Pause and Stop reach it between files; `on_progress`: how many of the files in them
/// have gone). Gives back how many files went: when stopped, those deleted so far.
#[tauri::command]
pub(crate) async fn fs_delete(vs: VS<'_>, root: String, paths: Vec<String>, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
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
        // Listed now, so nothing moved into a folder while this runs goes with it.
        let rests: Vec<Vec<PathBuf>> = paths.iter().map(|p| if p.is_dir() { ops::rest_of(p, &files) } else { Vec::new() }).collect();
        // Versions among them take the originals kept for them along (as emptying the trash does).
        let mut gone: Vec<String> = Vec::new();
        let mut say = told(on_progress, &root);
        say(0, files.len(), &root);
        let done = in_batches(&vs, &root, &ctl, &files, |ctx, f| {
            // Its size as stored: an encrypted file's from the vault (the drive has none by its name).
            if let Some((size, _)) = ctx.stat(f)
                && versions::could_be_version(&links, size)
                && let Ok(fp) = ctx.fingerprint(f)
            {
                gone.push(fp);
            }
            ctx.remove(f)
        }, |n| say(n, files.len(), &files[n - 1]));
        let reached = *done.as_ref().unwrap_or(&0);
        with_ctx(&vs, &root, |ctx| {
            // Each path all of whose files went goes itself (a folder, and what is left in it).
            for ((p, end), rest) in paths.iter().zip(&ends).zip(&rests) {
                if *end > reached {
                    break;
                }
                ctx.forget_dir(p)?;
                if p.is_dir() {
                    ops::purge_rest(p, rest, true);
                }
            }
            versions::forget(ctx, gone)
        })?;
        done
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::Vault;
    use std::sync::RwLock;

    #[test]
    fn only_a_folder_with_nothing_in_it_is_removed() {
        let root = std::env::temp_dir().join(format!("ms-remove-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (dir, file) in [("looks", ".DS_Store"), ("notes", "notes.txt"), ("hidden", ".mine")] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join(file), b"x").unwrap();
        }
        std::fs::write(root.join("notes/.DS_Store"), b"x").unwrap();
        std::fs::create_dir_all(root.join("sub/inner")).unwrap();
        for dir in ["looks", "notes", "hidden", "sub", "gone"] {
            remove_empty(&root.join(dir));
        }
        assert!(!root.join("looks").exists());
        for stays in ["notes/notes.txt", "notes/.DS_Store", "hidden/.mine", "sub/inner"] {
            assert!(root.join(stays).exists(), "{stays}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn folders_and_files_moved_together_take_the_vaults_part_along() {
        let root = std::env::temp_dir().join(format!("ms-movepaths-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for f in ["Trip/a.jpg", "Trip/b.jpg", "c.jpg", "d.jpg"] {
            std::fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            std::fs::write(root.join(f), f.as_bytes()).unwrap();
        }
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        // Half the folder encrypted, half plain on the drive; one loose file encrypted.
        for f in ["Trip/a.jpg", "c.jpg"] {
            v.add_file(&root.join(f), f).unwrap();
            std::fs::remove_file(root.join(f)).unwrap();
        }
        let vs: VaultLock = RwLock::new(Some(v));
        // Joined a part at a time, as the code joins them: "Keep/c.jpg" whole would keep its "/" on Windows.
        let s = |p: &str| p.split('/').fold(root.clone(), |at, part| at.join(part)).to_string_lossy().into_owned();
        let out = move_paths(&vs, &root, &[s("c.jpg"), s("Trip"), s("d.jpg")], "Keep", &jobctl::none(), |_, _, _| {}).unwrap();
        assert_eq!(out, [s("Keep/c.jpg"), s("Keep/Trip"), s("Keep/d.jpg")]);
        let read = |p: &str| with_ctx_read(&vs, &root, |ctx| ctx.read_all(&root.join(p)));
        assert_eq!(read("Keep/Trip/a.jpg").unwrap(), b"Trip/a.jpg");
        assert_eq!(read("Keep/Trip/b.jpg").unwrap(), b"Trip/b.jpg");
        assert_eq!(read("Keep/c.jpg").unwrap(), b"c.jpg");
        assert!(root.join("Keep/d.jpg").is_file() && !root.join("Trip").exists());
        // Into itself: refused before anything moves.
        assert!(move_paths(&vs, &root, &[s("Keep/d.jpg"), s("Keep")], "Keep/Trip", &jobctl::none(), |_, _, _| {}).is_err());
        assert!(root.join("Keep/d.jpg").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }
}

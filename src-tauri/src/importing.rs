//! Importing: what the sources hold, their fingerprints, and copying them in (into a vault sealed,
//! a download from its key), a RAW and its JPEG under one name.

use crate::jobs::control;
use crate::library::{self, resolve};
use crate::vaultcmds::VaultProgress;
use crate::{assets, blocking, dupes, fsx, media, ops, pdf, staged, vault, with_ctx, with_ctx_read, VS, VaultLock};
use serde::Serialize;
use std::path::{Path, PathBuf};

/* ---------------- importing ---------------- */

/// A file an import would bring in: where it is, its size, and whether it is in the library already
/// (then it is moved, not copied).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Incoming {
    path: String,
    size: u64,
    inside: bool,
}

/// What an import would bring in: every picture and video in the sources (folders gone through, the
/// trash left out).
#[tauri::command]
pub(crate) async fn import_scan(vs: VS<'_>, root: String, sources: Vec<String>, trash: String) -> Result<Vec<Incoming>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let trash = resolve(&root, &trash);
        with_ctx_read(&vs, &root, |ctx| {
            let mut out = vec![];
            let mut seen = std::collections::HashSet::new();
            let mut picked = vec![];
            for s in &sources {
                let s = PathBuf::from(s);
                // A download is one even in a library that holds this computer's cache folder.
                let inside = s.starts_with(&root) && !staged::is_staged(&s);
                let is_dir = s.is_dir() || (inside && ctx.subdirs(s.parent().unwrap_or(&root)).iter().any(|d| d == &s));
                if is_dir && !inside {
                    picked.push(s.clone());
                }
                let files = if is_dir {
                    if inside { ctx.list_files(&s, std::slice::from_ref(&trash)) } else { media::walk_files(&s, &[]) }
                } else {
                    let size = if inside { ctx.list_files(s.parent().unwrap_or(&root), &[]).into_iter().find(|f| f.path == s).map(|f| f.size) } else { staged::size_of(&s) };
                    size.map(|size| vec![media::FileRef { path: s.clone(), size, modified: 0 }]).unwrap_or_default()
                };
                for f in files {
                    // Pictures and videos, and PDFs (which come in as albums).
                    if (media::classify(&f.path).is_none() && !pdf::is_pdf(&f.path)) || !seen.insert(f.path.clone()) {
                        continue;
                    }
                    out.push(Incoming { path: f.path.to_string_lossy().into_owned(), size: f.size, inside: f.path.starts_with(&root) && !staged::is_staged(&f.path) });
                }
            }
            // What was found outside the library may be shown in the window (`assets`); a download
            // is shown through its key (`staged://`), never as it is on the drive.
            let found: Vec<PathBuf> = out.iter().filter(|i| !i.inside).map(|i| PathBuf::from(&i.path)).filter(|p| !staged::is_staged(p)).collect();
            assets::let_in(&assets::for_import(&picked, &found));
            Ok(out)
        })
    })
    .await
}

/// A download's fingerprint, read through its key: the same as the file's own once it is in.
pub(crate) fn staged_fingerprint(p: &Path) -> Result<String, String> {
    let mut s = staged::Staged::open(p)?;
    dupes::fingerprint_with(s.size(), |off, buf| {
        let got = s.read_range(off, off + buf.len() as u64)?;
        buf[..got.len()].copy_from_slice(&got);
        Ok(got.len())
    })
}

/// Fingerprints (size and sampled content) of files in the library (a vault's too) or outside it, to
/// find exact copies: one per path, none for one that can't be read.
#[tauri::command]
pub(crate) async fn import_fingerprints(vs: VS<'_>, root: String, paths: Vec<String>, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<Vec<Option<String>>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let (_job, ctl) = control(job.as_deref(), "Looking for duplicates", "Import");
        let mut out = Vec::with_capacity(paths.len());
        for (i, p) in paths.iter().enumerate() {
            let _ = on_progress.send(VaultProgress { done: i, total: paths.len(), bytes: 0, total_bytes: 0, current: Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default() });
            // Between files, holding nothing: paused, the vault can still be locked.
            if !ctl.go_on() {
                return Err("stopped".into());
            }
            let p = PathBuf::from(p);
            out.push(if staged::is_staged(&p) { staged_fingerprint(&p) } else if p.starts_with(&root) { with_ctx_read(&vs, &root, |ctx| ctx.fingerprint(&p)) } else { dupes::file_fingerprint(&p) }.ok());
        }
        Ok(out)
    })
    .await
}

/// A file to bring in, and the folder (in the library) it goes to.
#[derive(serde::Deserialize)]
pub(crate) struct ImportItem {
    pub(crate) src: String,
    pub(crate) dest: String,
}

/// Bring files into the library, each into its own folder: copied from elsewhere (its time kept;
/// encrypted when a vault is open), or moved when it is in the library already. Where each went, in
/// order; none for those not reached (stopped) or that failed.
#[tauri::command]
pub(crate) async fn import_files(vs: VS<'_>, root: String, items: Vec<ImportItem>, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<Vec<Option<String>>, String> {
    let vs = vs.share();
    blocking(move || import_all(&vs, PathBuf::from(root), items, job, on_progress)).await
}

pub(crate) fn import_all(vs: &VaultLock, root: PathBuf, items: Vec<ImportItem>, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<Vec<Option<String>>, String> {
    // What comes in goes into the library (a sort target it keeps outside it included), whatever
    // folder it comes from.
    for it in &items {
        library::in_library(&root, &resolve(&root, &it.dest))?;
    }
    let (_job, ctl) = control(job.as_deref(), "Importing", "Import");
    let total_bytes: u64 = items.iter().filter_map(|it| staged::size_of(Path::new(&it.src))).sum();
    let mut bytes = 0u64;
    let mut out: Vec<Option<String>> = Vec::with_capacity(items.len());
    // Files of one group (a RAW and its JPEG, their sidecars: one folder, one name before the
    // extension) going to one folder take one free name together, as a move does: the first of them
    // decides it for the rest.
    let mut shared: std::collections::HashMap<(PathBuf, String, PathBuf), u32> = std::collections::HashMap::new();
    for (i, it) in items.iter().enumerate() {
        let src = PathBuf::from(&it.src);
        let _ = on_progress.send(VaultProgress { done: i, total: items.len(), bytes, total_bytes, current: src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default() });
        if !ctl.go_on() {
            break;
        }
        let dest_dir = library::lexical(&resolve(&root, &it.dest));
        // Moved when it is in the library already (judged with `..` taken out: never a file from
        // outside it, and nothing hidden there, as the vault or the originals kept for Revert), else
        // copied.
        let placed = if library::inside(&root, &src) && !staged::is_staged(&src) {
            library::movable(&root, &src).and_then(|src| with_ctx(vs, &root, |ctx| ctx.not_beside_a_locked_vault().and_then(|_| ctx.move_group(&[src], &dest_dir)))).map(|v| v[0].clone())
        } else {
            let group: Vec<PathBuf> = items[i..].iter().filter(|o| library::lexical(&resolve(&root, &o.dest)) == dest_dir).map(|o| PathBuf::from(&o.src)).filter(|o| o.parent() == src.parent() && stem_of(o) == stem_of(&src)).collect();
            let key = (src.parent().map(Path::to_path_buf).unwrap_or_default(), stem_of(&src), dest_dir.clone());
            let from = shared.get(&key).copied();
            copy_in(vs, &root, &src, &dest_dir, &group, from).map(|(t, k)| {
                shared.entry(key).or_insert(k);
                t
            })
        };
        // A vault locked meanwhile: nothing more comes in, in the clear beside it.
        if placed.as_ref().is_err_and(|e| e == fsx::LOCKED) {
            if out.iter().all(Option::is_none) {
                return Err(fsx::LOCKED.into());
            }
            break;
        }
        bytes += staged::size_of(&src).unwrap_or(0);
        out.push(placed.ok().map(|p| p.to_string_lossy().into_owned()));
    }
    let _ = on_progress.send(VaultProgress { done: items.len(), total: items.len(), bytes, total_bytes, current: String::new() });
    Ok(out)
}

/// A file's name before its extension, as files are grouped (see `media::build_items`).
fn stem_of(p: &Path) -> String {
    p.file_stem().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

/// The first suffix (0: none) under which every file of `group` is free in `dest_dir`, from `from` on.
fn group_suffix(group: &[PathBuf], dest_dir: &Path, from: u32, taken: &dyn Fn(&Path) -> bool) -> u32 {
    let mut k = from;
    while group.iter().any(|f| taken(&dest_dir.join(ops::with_suffix(f, k)))) {
        k += 1;
    }
    k
}

/// One outside file copied into `dest_dir` under the first free name its `group` shares (its own,
/// else with " (1)"…; `from`: the one the group's first file took), its modified time kept; sealed into
/// the vault when one is open, never written in the clear beside a locked one. Where it went, and the
/// suffix it took.
pub(crate) fn copy_in(vs: &VaultLock, root: &Path, src: &Path, dest_dir: &Path, group: &[PathBuf], from: Option<u32>) -> Result<(PathBuf, u32), String> {
    let name = src.file_name().ok_or("no file name")?;
    let target = dest_dir.join(name);
    let group: Vec<PathBuf> = if group.is_empty() { vec![src.to_path_buf()] } else { group.to_vec() };
    // The group's own name taken since (by another import, say): on to the next free one.
    let free = |taken: &dyn Fn(&Path) -> bool| {
        let k = match from {
            Some(k) if !taken(&dest_dir.join(ops::with_suffix(&target, k))) => k,
            Some(k) => group_suffix(std::slice::from_ref(&target), dest_dir, k, taken),
            None => group_suffix(&group, dest_dir, 0, taken),
        };
        (dest_dir.join(ops::with_suffix(&target, k)), k)
    };
    let open = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|v| v.root == root);
    if !open && vault::exists(root) {
        return Err(fsx::LOCKED.into());
    }
    // Into the vault only in the library's own folder: a sort target kept elsewhere takes it plain, as
    // everything there is (sealed under a name outside the library, it would be lost from sight).
    if open && library::inside(root, dest_dir) {
        // Nothing of the vault held while it is encrypted (see `Keys::seal`).
        let keys = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root).ok_or(fsx::LOCKED)?.keys();
        let sealed = {
            if staged::is_staged(src) {
                // A download: from its key to the vault's, never in the clear between.
                let mtime = std::fs::metadata(src).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
                keys.seal_stream(&mut staged::open(src)?, mtime)?
            } else {
                keys.seal(src)?
            }
        };
        let mut g = vs.write().unwrap_or_else(|p| p.into_inner());
        let Some(v) = g.as_mut().filter(|v| v.root == root) else {
            vault::remove_either(&root.join(vault::VAULT_DIR).join("objects"), sealed.id());
            return Err(fsx::LOCKED.into());
        };
        if !v.holds(&sealed) {
            return Err(fsx::LOCKED.into());
        }
        let (t, k) = free(&|t: &Path| t.exists() || v.entry_by_rel(&media::rel_key(root, t)).is_some());
        let id = sealed.id().to_string();
        v.commit(sealed, &media::rel_key(root, &t))?;
        if let Err(e) = v.flush() {
            v.uncommit(&[id]);
            return Err(e);
        }
        return Ok((t, k));
    }
    let (t, k) = free(&|t: &Path| t.exists());
    copy_plain(src, &t)?;
    Ok((t, k))
}

/// An outside file copied into a plain folder as `t`, its modified time kept. A copy cut short (the
/// drive full, the source gone) is taken away again: no half of a file is left to be taken for one.
pub(crate) fn copy_plain(src: &Path, t: &Path) -> Result<(), String> {
    if let Some(dir) = t.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let copied = if staged::is_staged(src) {
        // A download: written out through its key.
        std::fs::File::create(t).map_err(|e| e.to_string()).and_then(|mut f| std::io::copy(&mut staged::open(src)?, &mut f).map_err(|e| e.to_string()))
    } else {
        std::fs::copy(src, t).map_err(|e| e.to_string())
    };
    if let Err(e) = copied {
        let _ = std::fs::remove_file(t);
        return Err(format!("copy {}: {e}", src.display()));
    }
    if let Ok(m) = std::fs::metadata(src).and_then(|m| m.modified())
        && let Ok(f) = std::fs::File::options().write(true).open(t)
    {
        let _ = f.set_modified(m);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::RwLock;

    #[test]
    fn an_import_into_a_place_outside_the_library_stays_plain_there() {
        let base = std::env::temp_dir().join(format!("ms-import-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (root, target, card) = (base.join("lib"), base.join("Elsewhere"), base.join("card"));
        for d in [&root, &target, &card] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(card.join("a.jpg"), b"aaaa").unwrap();
        let vs: VaultLock = RwLock::new(Some(vault::Vault::create(&root, "passphrase-123").unwrap()));
        let (at, _) = copy_in(&vs, &root, &card.join("a.jpg"), &target, &[], None).unwrap();
        assert_eq!(at, target.join("a.jpg"));
        assert_eq!(std::fs::read(&at).unwrap(), b"aaaa");
        assert!(vs.read().unwrap().as_ref().unwrap().entries().is_empty(), "nothing sealed under a name outside the library");
        // In the library's own folder: sealed, as before.
        let (inside, _) = copy_in(&vs, &root, &card.join("a.jpg"), &root.join("In"), &[], None).unwrap();
        assert!(!inside.exists() && vs.read().unwrap().as_ref().unwrap().entry_by_rel("In/a.jpg").is_some());
        let _ = std::fs::remove_dir_all(&base);
    }
}

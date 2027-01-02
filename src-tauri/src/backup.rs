//! Incremental backup of the opened folder into another folder.
//!
//! A plan compares both trees by relative path, size and modification time:
//! unchanged files are skipped, changed ones re-copied, files that vanished
//! from the source but exist in the backup with the same name, size and time
//! are treated as moves and renamed in the backup, and files only in the
//! backup are listed as extras (deleted only when mirroring is requested).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Instant, UNIX_EPOCH};

pub static BACKUP_CANCEL: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub rel: String,
    pub size: u64,
    /// Seconds since the epoch, whole seconds (FAT stores 2 s resolution).
    pub mtime: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub copy: Vec<FileEntry>,
    pub update: Vec<FileEntry>,
    /// (backup rel path now, backup rel path it should get)
    pub moves: Vec<(String, String)>,
    /// Only in the backup.
    pub extra: Vec<FileEntry>,
    pub unchanged: usize,
    pub unchanged_bytes: u64,
    pub bytes_to_copy: u64,
    pub source_files: usize,
    pub source_bytes: u64,
    /// Folders or files that couldn't be read (where, why): what is under them in the backup is
    /// neither moved nor counted extra, and a mirror run deletes nothing.
    #[serde(default)]
    pub unreadable: Vec<(String, String)>,
}

fn mtime_secs(m: &fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
}

fn same_time(a: u64, b: u64) -> bool {
    a.abs_diff(b) <= 2
}

/// The files under `root`, and the relative paths that couldn't be read, with why ("" for `root`).
fn walk(root: &Path, skip_trash: Option<&Path>) -> (Vec<FileEntry>, Vec<(String, String)>) {
    let (mut files, mut unreadable) = (vec![], vec![]);
    let entries = walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            // The system's own (the same list the library's scan skips), AppleDouble files on drives
            // macOS can't tag, and half-written saves.
            if e.depth() > 0 && (crate::listing::SYSTEM.contains(&n.as_ref()) || n.starts_with("._") || n.ends_with(".tmp")) {
                return false;
            }
            !matches!(skip_trash, Some(t) if e.path() == t)
        });
    for e in entries {
        let read = e.map_err(|err| (err.path().map(|p| crate::media::rel_key(root, p)).unwrap_or_default(), err.to_string())).and_then(|e| {
            if !e.file_type().is_file() {
                return Ok(None);
            }
            let rel = crate::media::rel_key(root, e.path());
            match e.metadata() {
                Ok(m) => Ok(Some(FileEntry { rel, size: m.len(), mtime: mtime_secs(&m) })),
                Err(err) => Err((rel, err.to_string())),
            }
        });
        match read {
            Ok(f) => files.extend(f),
            Err(u) => unreadable.push(u),
        }
    }
    (files, unreadable)
}

/// Whether `rel` is one of `unreadable` or under one.
fn under_any(rel: &str, unreadable: &[(String, String)]) -> bool {
    unreadable.iter().any(|(u, _)| u.is_empty() || rel == u || rel.strip_prefix(u.as_str()).is_some_and(|r| r.starts_with('/')))
}

pub fn plan(src: &Path, dest: &Path, skip_trash: Option<&Path>) -> Result<Plan, String> {
    if !src.is_dir() {
        return Err("source is not a folder".into());
    }
    if dest.starts_with(src) || src.starts_with(dest) {
        return Err("the backup folder must not be inside the source (or the other way round)".into());
    }
    let (source, unread_source) = walk(src, skip_trash);
    let (backup, unread_backup) = if dest.is_dir() { walk(dest, None) } else { (vec![], vec![]) };
    let mut in_backup: HashMap<&str, &FileEntry> = backup.iter().map(|f| (f.rel.as_str(), f)).collect();

    let mut p = Plan { source_files: source.len(), source_bytes: source.iter().map(|f| f.size).sum(), ..Default::default() };
    let mut missing: Vec<&FileEntry> = vec![];
    for f in &source {
        match in_backup.remove(f.rel.as_str()) {
            Some(b) if b.size == f.size && same_time(b.mtime, f.mtime) => {
                p.unchanged += 1;
                p.unchanged_bytes += f.size;
            }
            Some(_) => {
                p.bytes_to_copy += f.size;
                p.update.push(f.clone());
            }
            None => missing.push(f),
        }
    }
    // Whatever is left in `in_backup` is not in the source any more: a move candidate or an extra.
    // Unless it is under a folder of the source that couldn't be read: it may well be there still.
    let mut leftovers: Vec<&FileEntry> = in_backup.into_values().filter(|b| !under_any(&b.rel, &unread_source)).collect();
    for f in missing {
        // The same name, or one renamed by letter case only.
        let name = Path::new(&f.rel).file_name().map(|n| n.to_string_lossy().to_lowercase());
        let found = leftovers.iter().position(|b| b.size == f.size && same_time(b.mtime, f.mtime) && Path::new(&b.rel).file_name().map(|n| n.to_string_lossy().to_lowercase()) == name);
        match found {
            Some(i) => {
                let b = leftovers.remove(i);
                p.moves.push((b.rel.clone(), f.rel.clone()));
            }
            None => {
                p.bytes_to_copy += f.size;
                p.copy.push(f.clone());
            }
        }
    }
    // A name in the backup that differs from one in the source only in letter case is that very file
    // on a backup drive that doesn't tell case apart (exFAT, APFS as formatted by default; a file or a
    // folder renamed by case only): never an extra, or a mirror run would delete what it just copied
    // there. It takes the source's name, and a copy (when it changed) goes over it after.
    let by_case: HashMap<String, &str> = source.iter().map(|f| (f.rel.to_lowercase(), f.rel.as_str())).collect();
    for b in leftovers {
        match by_case.get(&b.rel.to_lowercase()) {
            Some(s) if crate::fsx::same_entry(&dest.join(&b.rel), &dest.join(s)) => {
                if !p.moves.iter().any(|(_, to)| to == s) {
                    p.moves.push((b.rel.clone(), s.to_string()));
                }
            }
            _ => p.extra.push(b.clone()),
        }
    }
    p.copy.sort_by(|a, b| a.rel.cmp(&b.rel));
    p.update.sort_by(|a, b| a.rel.cmp(&b.rel));
    p.extra.sort_by(|a, b| a.rel.cmp(&b.rel));
    let shown = |base: &Path, (rel, why): (String, String)| (base.join(rel).to_string_lossy().into_owned(), why);
    p.unreadable = unread_source.into_iter().map(|u| shown(src, u)).chain(unread_backup.into_iter().map(|u| shown(dest, u))).collect();
    Ok(p)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stage: String,
    pub done_files: usize,
    pub total_files: usize,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub current: String,
    pub errors: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub copied: usize,
    pub updated: usize,
    pub moved: usize,
    pub deleted: usize,
    pub bytes: u64,
    pub millis: u64,
    pub verified: usize,
    pub errors: Vec<(String, String)>,
    pub cancelled: bool,
}

/// Copy to a temporary name, then rename into place, keeping the source mtime
/// so the next plan recognises the file as unchanged.
fn copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let tmp = dst.with_extension(format!("{}.quire-part", dst.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default()));
    // One a stopped backup left may be read-only, and couldn't be written over.
    let _ = fs::remove_file(&tmp);
    let done = fs::copy(src, &tmp).map_err(|e| format!("copy {}: {e}", src.display())).and_then(|_| {
        if let Ok(t) = fs::metadata(src).and_then(|m| m.modified()) {
            let _ = for_times(&tmp).and_then(|f| f.set_modified(t));
        }
        fs::rename(&tmp, dst).map_err(|e| format!("finish {}: {e}", dst.display()))
    });
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done
}

/// A file opened to set its times, which a read-only one allows too (a copy is read-only when its
/// source is): on unix they are the owner's to set, on Windows a right of its own.
fn for_times(p: &Path) -> std::io::Result<fs::File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        fs::File::options().access_mode(FILE_WRITE_ATTRIBUTES).open(p)
    }
    #[cfg(not(windows))]
    fs::File::open(p)
}

/// A path of the plan that stays below the folder it is joined to: relative, with no `..` or `.` part.
fn plain_rel(rel: &str) -> bool {
    use std::path::Component;
    !rel.is_empty() && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)))
}

pub fn run(src: &Path, dest: &Path, plan: &Plan, mirror: bool, verify: bool, ctl: &crate::jobctl::Control, mut progress: impl FnMut(Progress)) -> Outcome {
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    let start = Instant::now();
    let mut out = Outcome { copied: 0, updated: 0, moved: 0, deleted: 0, bytes: 0, millis: 0, verified: 0, errors: vec![], cancelled: false };
    // The plan comes back from the window: one naming a place outside the library or the backup (an
    // absolute path, a `..`) is not this library's plan, and nothing of it is done.
    let rels = plan.moves.iter().flat_map(|(a, b)| [a, b]).chain(plan.copy.iter().chain(&plan.update).chain(&plan.extra).map(|f| &f.rel));
    if let Some(bad) = rels.into_iter().find(|r| !plain_rel(r)) {
        out.errors.push((bad.clone(), "not a path inside the folder: nothing was backed up".into()));
        return out;
    }
    let total_files = plan.moves.len() + plan.copy.len() + plan.update.len() + if mirror { plan.extra.len() } else { 0 };
    let total_bytes = plan.bytes_to_copy;
    let mut done_files = 0usize;
    let mut last = Instant::now();
    let mut report = |stage: &str, current: &str, done_files: usize, done_bytes: u64, errors: usize, force: bool, progress: &mut dyn FnMut(Progress)| {
        if force || last.elapsed().as_millis() > 150 {
            last = Instant::now();
            progress(Progress { stage: stage.into(), done_files, total_files, done_bytes, total_bytes, current: current.into(), errors });
        }
    };
    // Between files: waits while Activity has it paused; stops on Cancel or Activity's Stop.
    let cancelled = || BACKUP_CANCEL.load(Ordering::SeqCst) || !ctl.go_on();

    let _ = fs::create_dir_all(dest);
    for (from, to) in &plan.moves {
        if cancelled() {
            out.cancelled = true;
            break;
        }
        let (a, b) = (dest.join(from), dest.join(to));
        follow_folder_case(dest, from, to);
        if let Some(parent) = b.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match fs::rename(&a, &b) {
            Ok(()) => out.moved += 1,
            Err(e) => out.errors.push((from.clone(), e.to_string())),
        }
        done_files += 1;
        report("moving", to, done_files, out.bytes, out.errors.len(), false, &mut progress);
    }
    for (list, is_update) in [(&plan.copy, false), (&plan.update, true)] {
        for f in list {
            if cancelled() {
                out.cancelled = true;
                break;
            }
            let (a, b) = (src.join(&f.rel), dest.join(&f.rel));
            report("copying", &f.rel, done_files, out.bytes, out.errors.len(), true, &mut progress);
            match copy_file(&a, &b) {
                Ok(()) => {
                    if is_update {
                        out.updated += 1
                    } else {
                        out.copied += 1
                    }
                    out.bytes += f.size;
                    // Every byte of the copy read back against the source's (a fingerprint samples
                    // only parts of a large file), from the drive rather than what memory still has of it.
                    if verify {
                        match crate::drive::forget_cached(&b).and_then(|()| crate::dupes::same_files(&a, &b)) {
                            Ok(true) => out.verified += 1,
                            Ok(false) => out.errors.push((f.rel.clone(), "copy does not match the source".into())),
                            Err(e) => out.errors.push((f.rel.clone(), format!("verify: {e}"))),
                        }
                    }
                }
                Err(e) => out.errors.push((f.rel.clone(), e)),
            }
            done_files += 1;
        }
        if out.cancelled {
            break;
        }
    }
    // A folder that couldn't be read: what only seems gone from the source isn't deleted.
    if mirror && !out.cancelled && !plan.unreadable.is_empty() {
        out.errors.push((String::new(), "some folders couldn't be read: nothing was deleted from the backup".into()));
    } else if mirror && !out.cancelled && !plan.extra.is_empty() && !out.errors.is_empty() {
        // An old copy may be the only one left of a file whose new one didn't get there.
        out.errors.push((String::new(), "not everything could be copied: nothing was deleted from the backup".into()));
    } else if mirror && !out.cancelled {
        for f in &plan.extra {
            if cancelled() {
                out.cancelled = true;
                break;
            }
            match fs::remove_file(dest.join(&f.rel)) {
                Ok(()) => out.deleted += 1,
                Err(e) => out.errors.push((f.rel.clone(), e.to_string())),
            }
            done_files += 1;
            report("removing", &f.rel, done_files, out.bytes, out.errors.len(), false, &mut progress);
        }
        prune_empty_dirs(dest);
    }
    report("done", "", done_files, out.bytes, out.errors.len(), true, &mut progress);
    out.millis = start.elapsed().as_millis() as u64;
    out
}

/// A folder renamed by letter case only, on a backup drive that doesn't tell case apart: the folder in
/// the backup takes the new name itself (moving the files in it can't change it, and the next plan
/// would move them again).
fn follow_folder_case(dest: &Path, from: &str, to: &str) {
    let (mut old, mut new) = (dest.to_path_buf(), dest.to_path_buf());
    let (from_dirs, to_dirs) = (Path::new(from).parent().unwrap_or(Path::new("")), Path::new(to).parent().unwrap_or(Path::new("")));
    for (a, b) in from_dirs.components().zip(to_dirs.components()) {
        let (a, b) = (a.as_os_str().to_string_lossy(), b.as_os_str().to_string_lossy());
        if a.to_lowercase() != b.to_lowercase() {
            return;
        }
        old.push(a.as_ref());
        new.push(b.as_ref());
        if a != b && crate::fsx::same_entry(&old, &new) && fs::rename(&old, &new).is_ok() {
            old.clone_from(&new);
        }
    }
}

fn prune_empty_dirs(dir: &Path) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.filter_map(Result::ok) {
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                prune_empty_dirs(&e.path());
                let _ = fs::remove_dir(e.path()); // only succeeds when empty
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn write(p: PathBuf, data: &[u8], secs: u64) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, data).unwrap();
        let f = fs::File::options().write(true).open(&p).unwrap();
        f.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
    }

    #[test]
    fn plans_copies_updates_moves_and_extras_then_syncs() {
        let base = std::env::temp_dir().join(format!("ms-backup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let src = base.join("card");
        let dst = base.join("backup");
        write(src.join("DCIM/a.jpg"), b"aaaa", 1_700_000_000);
        write(src.join("DCIM/b.jpg"), b"bb", 1_700_000_100);
        write(src.join("Keep/c.jpg"), b"cccccc", 1_700_000_200); // moved from DCIM in the source
        write(src.join("_deleted/x.jpg"), b"x", 1_700_000_300);
        write(dst.join("DCIM/a.jpg"), b"aaaa", 1_700_000_001); // same (within 2 s)
        write(dst.join("DCIM/b.jpg"), b"old", 1_600_000_000); // changed
        write(dst.join("DCIM/c.jpg"), b"cccccc", 1_700_000_200); // old location of c
        write(dst.join("DCIM/gone.jpg"), b"g", 1_700_000_400); // extra

        let p = plan(&src, &dst, Some(&src.join("_deleted"))).unwrap();
        assert_eq!(p.unchanged, 1);
        assert_eq!(p.update.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), vec!["DCIM/b.jpg"]);
        assert_eq!(p.moves, vec![("DCIM/c.jpg".to_string(), "Keep/c.jpg".to_string())]);
        assert!(p.copy.is_empty());
        assert_eq!(p.extra.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), vec!["DCIM/gone.jpg"]);
        assert_eq!(p.source_files, 3);
        assert_eq!(p.bytes_to_copy, 2);

        // Stopped from Activity before it starts: nothing is touched.
        let job = crate::jobctl::register("backup-test-stop", None, None);
        crate::jobctl::stop("backup-test-stop");
        let stopped = run(&src, &dst, &p, true, true, &job.ctl, |_| {});
        assert!(stopped.cancelled);
        assert_eq!((stopped.copied, stopped.updated, stopped.moved, stopped.deleted), (0, 0, 0, 0));
        assert!(dst.join("DCIM/gone.jpg").exists());

        let out = run(&src, &dst, &p, true, true, &crate::jobctl::Control::default(), |_| {});
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        assert_eq!((out.copied, out.updated, out.moved, out.deleted, out.verified), (0, 1, 1, 1, 1));
        assert_eq!(fs::read(dst.join("DCIM/b.jpg")).unwrap(), b"bb");
        assert!(dst.join("Keep/c.jpg").exists());
        assert!(!dst.join("DCIM/c.jpg").exists());
        assert!(!dst.join("DCIM/gone.jpg").exists());
        assert!(!dst.join("_deleted").exists());

        // Second pass: nothing to do.
        let p2 = plan(&src, &dst, Some(&src.join("_deleted"))).unwrap();
        assert_eq!(p2.unchanged, 3);
        assert!(p2.copy.is_empty() && p2.update.is_empty() && p2.moves.is_empty() && p2.extra.is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn leaves_out_the_systems_own_files_and_keeps_the_librarys_hidden_ones() {
        let base = std::env::temp_dir().join(format!("ms-backup-system-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dest) = (base.join("src"), base.join("dest"));
        for f in ["a.jpg", "._a.jpg", ".DS_Store", ".TemporaryItems/x", "$RECYCLE.BIN/y", "System Volume Information/z", ".quire.tags.json", ".vault/index.enc"] {
            let p = src.join(f);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, b"x").unwrap();
        }
        fs::create_dir_all(&dest).unwrap();
        let mut copied: Vec<String> = plan(&src, &dest, None).unwrap().copy.into_iter().map(|f| f.rel).collect();
        copied.sort();
        assert_eq!(copied, [".quire.tags.json", ".vault/index.enc", "a.jpg"]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_plan_naming_a_place_outside_either_folder_does_nothing() {
        let base = std::env::temp_dir().join(format!("ms-backup-outside-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dst) = (base.join("card"), base.join("backup"));
        write(src.join("a.jpg"), b"aaaa", 1_700_000_000);
        write(base.join("elsewhere.jpg"), b"keep", 1_700_000_000);
        let entry = |rel: &str| FileEntry { rel: rel.into(), size: 4, mtime: 1_700_000_000 };
        for bad in ["../elsewhere.jpg", "/etc/hosts", "a/../../elsewhere.jpg", "./a.jpg", ""] {
            for p in [
                Plan { copy: vec![entry("a.jpg"), entry(bad)], ..Plan::default() },
                Plan { extra: vec![entry(bad)], ..Plan::default() },
                Plan { moves: vec![("a.jpg".into(), bad.into())], ..Plan::default() },
            ] {
                let out = run(&src, &dst, &p, true, false, &crate::jobctl::Control::default(), |_| {});
                assert_eq!((out.copied, out.moved, out.deleted, out.errors.len()), (0, 0, 0, 1), "{bad:?}");
            }
        }
        assert!(!dst.join("a.jpg").exists());
        assert_eq!(fs::read(base.join("elsewhere.jpg")).unwrap(), b"keep");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_mirror_keeps_files_and_folders_renamed_only_in_letter_case() {
        let base = std::env::temp_dir().join(format!("ms-backup-case-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dst) = (base.join("card"), base.join("backup"));
        // Renamed by case alone; a folder renamed by case with a file in it changed; one truly gone.
        write(src.join("photo.jpg"), b"pppp", 1_700_000_000);
        write(src.join("trip/a.jpg"), b"new a", 1_700_000_500);
        write(dst.join("photo.JPG"), b"pppp", 1_700_000_000);
        write(dst.join("Trip/a.jpg"), b"old", 1_700_000_000);
        write(dst.join("gone.jpg"), b"g", 1_700_000_000);
        // Whether the drive here tells case apart: the test holds either way.
        let folds_case = dst.join("PHOTO.JPG").exists();
        let rels = |v: &[FileEntry]| v.iter().map(|f| f.rel.clone()).collect::<Vec<_>>();
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        let p = plan(&src, &dst, None).unwrap();
        assert_eq!(rels(&p.copy), ["trip/a.jpg"]);
        if folds_case {
            // Trip/a.jpg is the very file the copy goes to: renamed to the source's name, never an extra.
            assert_eq!(p.moves, vec![pair("photo.JPG", "photo.jpg"), pair("Trip/a.jpg", "trip/a.jpg")]);
            assert_eq!(rels(&p.extra), ["gone.jpg"]);
        } else {
            assert_eq!(p.moves, vec![pair("photo.JPG", "photo.jpg")]);
            assert_eq!(rels(&p.extra), ["Trip/a.jpg", "gone.jpg"]);
        }
        let out = run(&src, &dst, &p, true, false, &crate::jobctl::Control::default(), |_| {});
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        assert_eq!(fs::read(dst.join("photo.jpg")).unwrap(), b"pppp");
        assert_eq!(fs::read(dst.join("trip/a.jpg")).unwrap(), b"new a");
        assert!(!dst.join("gone.jpg").exists());
        // The backup's names are the source's now, folders too: nothing more to do.
        let again = plan(&src, &dst, None).unwrap();
        assert!(again.copy.is_empty() && again.update.is_empty() && again.moves.is_empty() && again.extra.is_empty(), "{again:?}");
        assert_eq!(again.unchanged, 2);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_read_only_file_is_backed_up_once_and_leaves_nothing_behind() {
        let base = std::env::temp_dir().join(format!("ms-backup-readonly-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dest) = (base.join("src"), base.join("dest"));
        write(src.join("a.jpg"), b"read only", 1_000_000);
        let mut perms = fs::metadata(src.join("a.jpg")).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(src.join("a.jpg"), perms).unwrap();
        // What a stopped backup left of it, read-only too.
        fs::create_dir_all(&dest).unwrap();
        fs::copy(src.join("a.jpg"), dest.join("a.jpg.quire-part")).unwrap();
        for copied in [1, 0] {
            let p = plan(&src, &dest, None).unwrap();
            let out = run(&src, &dest, &p, false, true, &crate::jobctl::none(), |_| {});
            assert_eq!((out.copied, out.verified, out.errors.len()), (copied, copied, 0), "{:?}", out.errors);
        }
        let names: Vec<_> = fs::read_dir(&dest).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        assert_eq!(names, ["a.jpg"]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn refuses_nested_destination() {
        let base = std::env::temp_dir().join(format!("ms-backup-nested-{}", std::process::id()));
        fs::create_dir_all(base.join("card/sub")).unwrap();
        assert!(plan(&base.join("card"), &base.join("card/sub"), None).is_err());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_mirror_deletes_nothing_when_a_copy_failed() {
        let base = std::env::temp_dir().join(format!("ms-backup-failed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dst) = (base.join("card"), base.join("backup"));
        write(src.join("new.jpg"), b"aaaa", 1_700_000_000);
        write(dst.join("old.jpg"), b"b", 1_700_000_000);
        let p = plan(&src, &dst, None).unwrap();
        // Gone between the plan and the copy.
        fs::remove_file(src.join("new.jpg")).unwrap();
        let out = run(&src, &dst, &p, true, true, &crate::jobctl::none(), |_| {});
        assert_eq!((out.deleted, out.errors.len()), (0, 2));
        assert!(dst.join("old.jpg").is_file());
        write(src.join("new.jpg"), b"aaaa", 1_700_000_000);
        let out = run(&src, &dst, &p, true, true, &crate::jobctl::none(), |_| {});
        assert_eq!((out.deleted, out.verified, out.errors.len()), (1, 1, 0));
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cant_be_read_loses_nothing_in_the_backup() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("ms-backup-unreadable-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (src, dst) = (base.join("card"), base.join("backup"));
        write(src.join("Shut/a.jpg"), b"aaaa", 1_700_000_000);
        write(src.join("Open/b.jpg"), b"bb", 1_700_000_000);
        write(dst.join("Shut/a.jpg"), b"aaaa", 1_700_000_000);
        write(dst.join("Gone/c.jpg"), b"c", 1_700_000_000);
        fs::set_permissions(src.join("Shut"), fs::Permissions::from_mode(0o000)).unwrap();
        let p = plan(&src, &dst, None);
        fs::set_permissions(src.join("Shut"), fs::Permissions::from_mode(0o755)).unwrap();
        let p = p.unwrap();
        assert!(p.unreadable.iter().any(|(at, _)| at.ends_with("Shut")), "{:?}", p.unreadable);
        // What the unreadable folder holds in the backup is neither extra nor moved away.
        assert_eq!(p.extra.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), ["Gone/c.jpg"]);
        assert!(p.moves.is_empty());
        let out = run(&src, &dst, &p, true, false, &crate::jobctl::Control::default(), |_| {});
        assert_eq!(out.deleted, 0);
        assert_eq!(out.errors.len(), 1);
        assert!(dst.join("Gone/c.jpg").exists() && dst.join("Shut/a.jpg").exists());
        assert!(dst.join("Open/b.jpg").exists());
        let _ = fs::remove_dir_all(&base);
    }
}

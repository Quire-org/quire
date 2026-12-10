//! The folder tree, remembered between scans. Opening a library, and every move,
//! trash or rename, used to walk the whole tree again with a read of every file's
//! size and time. Now each folder's listing is kept, and a scan only checks each
//! folder's own modified time: adding, removing or renaming anything in a folder
//! changes it, so an unchanged folder's listing is used as is (once its time is a
//! few seconds old: a change within the same tick of the clock leaves it as it was).
//! A file changed in place leaves its folder's time alone; the file watcher catches those.
//! Folders not known yet are read on several threads at once.

use crate::media::FileRef;
use notify::{RecursiveMode, Watcher};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct Listing {
    /// The folder's modified time when it was read.
    stamp: SystemTime,
    /// Whether that time was already past by more than a tick of the drive's clock when it was read:
    /// only then does a later change move it. A newer folder is read again each time.
    settled: bool,
    files: Vec<FileRef>,
    dirs: Vec<PathBuf>,
}

fn known() -> &'static Mutex<HashMap<PathBuf, Arc<Listing>>> {
    static K: OnceLock<Mutex<HashMap<PathBuf, Arc<Listing>>>> = OnceLock::new();
    K.get_or_init(Default::default)
}

/// The system's own folders and files on a drive, never the library's: macOS's index, journal, trash,
/// folder settings and versions, and Windows' recycle bin and volume information. Pictures deleted in
/// Windows Explorer wait in `$RECYCLE.BIN`; listed, they would come back. The backup skips them too.
pub const SYSTEM: &[&str] = &[".Spotlight-V100", ".fseventsd", ".Trashes", ".DS_Store", ".TemporaryItems", ".DocumentRevisions-V100", "$RECYCLE.BIN", "System Volume Information"];

fn hidden(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    name.starts_with('.') || SYSTEM.contains(&name.as_ref())
}

/// Longer than a folder's time can stay the same through a change: a tick of the clock it is kept in
/// (2 seconds on FAT drives, a few milliseconds elsewhere).
const SETTLE: Duration = Duration::from_secs(3);

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// One folder's files and subfolders (hidden ones and links left out), from memory when the
/// folder hasn't changed since; and whether all of it could be read. One read only in part (an entry
/// that couldn't be looked at) is given as far as it went, and not remembered.
fn listing(dir: &Path) -> (Option<Arc<Listing>>, bool) {
    // The time first, then the entries: a change while reading leaves an older time, so the
    // next scan reads the folder again.
    let Some(stamp) = fs::symlink_metadata(dir).ok().and_then(|m| m.modified().ok()) else {
        known().lock().unwrap_or_else(|p| p.into_inner()).remove(dir);
        return (None, false);
    };
    if let Some(l) = known().lock().unwrap_or_else(|p| p.into_inner()).get(dir)
        && l.settled
        && l.stamp == stamp
    {
        return (Some(l.clone()), true);
    }
    let Ok(entries) = fs::read_dir(dir) else {
        known().lock().unwrap_or_else(|p| p.into_inner()).remove(dir);
        return (None, false);
    };
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut whole = true;
    for e in entries {
        let Ok(e) = e else {
            whole = false;
            continue;
        };
        if hidden(&e.file_name()) {
            continue;
        }
        let Ok(t) = e.file_type() else {
            whole = false;
            continue;
        };
        if t.is_dir() {
            dirs.push(e.path());
        } else if t.is_file() {
            match e.metadata() {
                Ok(m) => files.push(FileRef { path: e.path(), size: m.len(), modified: m.modified().map(ms).unwrap_or(0) }),
                Err(_) => whole = false,
            }
        }
    }
    let settled = SystemTime::now().duration_since(stamp).is_ok_and(|age| age > SETTLE);
    let l = Arc::new(Listing { stamp, settled, files, dirs });
    let mut k = known().lock().unwrap_or_else(|p| p.into_inner());
    if whole {
        k.insert(dir.to_path_buf(), l.clone());
    } else {
        k.remove(dir);
    }
    (Some(l), whole)
}

/// Listings for many folders, read side by side, and the folders that couldn't be read (all of a
/// part whose thread failed).
fn listings(dirs: &[PathBuf]) -> (Vec<Arc<Listing>>, Vec<PathBuf>) {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8);
    let read = |part: &[PathBuf]| {
        let (mut got, mut unread) = (Vec::new(), Vec::new());
        for d in part {
            let (l, whole) = listing(d);
            got.extend(l);
            if !whole {
                unread.push(d.clone());
            }
        }
        (got, unread)
    };
    if dirs.len() < 8 {
        return read(dirs);
    }
    let chunk = dirs.len().div_ceil(threads);
    std::thread::scope(|s| {
        let parts: Vec<_> = dirs.chunks(chunk).map(|part| (part, s.spawn(move || read(part)))).collect();
        let (mut got, mut unread) = (Vec::new(), Vec::new());
        for (part, h) in parts {
            match h.join() {
                Ok((l, u)) => {
                    got.extend(l);
                    unread.extend(u);
                }
                Err(_) => unread.extend(part.iter().cloned()),
            }
        }
        (got, unread)
    })
}

thread_local! {
    /// While `noting` runs on this thread: the folders its walks couldn't read.
    static NOTED: std::cell::RefCell<Option<Vec<PathBuf>>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f`, and gives back with its result every folder the walks it made couldn't read (or read
/// only in part): what is under them isn't known to be gone.
pub fn noting<T>(f: impl FnOnce() -> T) -> (T, Vec<PathBuf>) {
    let before = NOTED.with(|n| n.borrow_mut().replace(Vec::new()));
    let out = f();
    let noted = NOTED.with(|n| std::mem::replace(&mut *n.borrow_mut(), before)).unwrap_or_default();
    (out, noted)
}

/// Every file under `dir` (not hidden, not under an `exclude` folder), level by level. Folders that
/// couldn't be read are left out (and told to `noting`, when it runs).
pub fn walk(dir: &Path, exclude: &[PathBuf]) -> Vec<FileRef> {
    let mut out = Vec::new();
    let mut unread = Vec::new();
    let mut level = vec![dir.to_path_buf()];
    while !level.is_empty() {
        let mut next = Vec::new();
        let (got, missed) = listings(&level);
        unread.extend(missed);
        for l in got {
            out.extend(l.files.iter().cloned());
            next.extend(l.dirs.iter().filter(|d| !exclude.contains(d)).cloned());
        }
        level = next;
    }
    NOTED.with(|n| {
        if let Some(noted) = n.borrow_mut().as_mut() {
            noted.extend(unread);
        }
    });
    out
}

/// Forget what is known under `path` (itself, its folder, and anything below it).
pub fn forget(path: &Path) {
    let mut k = known().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(parent) = path.parent() {
        k.remove(parent);
    }
    k.retain(|d, _| !d.starts_with(path));
}

/// The watch on the opened folder (see `watch`).
static WATCH: Mutex<Option<(PathBuf, notify::RecommendedWatcher)>> = Mutex::new(None);

/// A library opened (or opened again): nothing remembered from before is trusted, since its drive
/// may have been changed on another device meanwhile, or another drive plugged in under its name; and
/// its watch starts again. Every folder is let go of, not only the library's own: the places it keeps
/// outside it may have changed as well, and on a phone the listings of drives plugged before would
/// only pile up.
pub fn opened(root: &Path) {
    let old = WATCH.lock().unwrap_or_else(|p| p.into_inner()).take();
    drop(old);
    known().lock().unwrap_or_else(|p| p.into_inner()).clear();
    watch(root);
}

/// Watch the opened folder, so files changed in place (same name, new content) are read again.
/// One folder at a time: opening another one moves the watch.
pub fn watch(root: &Path) {
    // iOS's watcher opens a handle for every file under the folder. A drive's worth runs out of them,
    // the watch fails, and the next listing (Albums makes one per album) walks the whole drive to try
    // again. Nothing else changes the drive while the app has it, so there is nothing to watch for.
    if cfg!(mobile) {
        return;
    }
    let mut w = WATCH.lock().unwrap_or_else(|p| p.into_inner());
    if w.as_ref().is_some_and(|(r, _)| r == root) {
        return;
    }
    let made = notify::recommended_watcher(|res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            for p in &ev.paths {
                forget(p);
            }
        }
    });
    let Ok(mut watcher) = made else {
        *w = None;
        return;
    };
    if watcher.watch(root, RecursiveMode::Recursive).is_ok() {
        // Whatever was known from before the watch may be old.
        known().lock().unwrap_or_else(|p| p.into_inner()).retain(|d, _| !d.starts_with(root));
        *w = Some((root.to_path_buf(), watcher));
    } else {
        *w = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(files: &[FileRef], root: &Path) -> Vec<String> {
        let mut v: Vec<String> = files.iter().map(|f| f.path.strip_prefix(root).unwrap().to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")).collect();
        v.sort();
        v
    }

    #[test]
    fn walks_the_tree_and_sees_what_changes() {
        let root = std::env::temp_dir().join(format!("ms-listing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::create_dir_all(root.join(".hidden")).unwrap();
        fs::create_dir_all(root.join("skip")).unwrap();
        for p in ["one.jpg", "a/two.jpg", "a/b/three.jpg", ".hidden/no.jpg", "skip/no.jpg", "a/.dot.jpg"] {
            fs::write(root.join(p), b"x").unwrap();
        }
        let ex = [root.join("skip")];
        assert_eq!(names(&walk(&root, &ex), &root), ["a/b/three.jpg", "a/two.jpg", "one.jpg"]);

        // Added, removed and renamed: the folders' times change, so the next walk sees it.
        fs::write(root.join("a/b/four.jpg"), b"x").unwrap();
        fs::remove_file(root.join("one.jpg")).unwrap();
        fs::rename(root.join("a/two.jpg"), root.join("a/2.jpg")).unwrap();
        assert_eq!(names(&walk(&root, &ex), &root), ["a/2.jpg", "a/b/four.jpg", "a/b/three.jpg"]);

        // Changed in place: the folder's time stays; forgetting it (as the watcher does) reads it again.
        fs::write(root.join("a/2.jpg"), b"longer").unwrap();
        forget(&root.join("a/2.jpg"));
        let two = walk(&root, &ex).into_iter().find(|f| f.path.ends_with("a/2.jpg")).unwrap();
        assert_eq!(two.size, 6);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_systems_own_folders_are_not_the_librarys() {
        let root = std::env::temp_dir().join(format!("ms-listing-system-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for d in ["$RECYCLE.BIN/S-1-5-21", "System Volume Information", "Pics"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        for p in ["$RECYCLE.BIN/S-1-5-21/$RABC123.jpg", "System Volume Information/x.jpg", "Pics/a.jpg"] {
            fs::write(root.join(p), b"x").unwrap();
        }
        assert_eq!(names(&walk(&root, &[]), &root), ["Pics/a.jpg"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn folders_that_cant_be_read_are_told_not_taken_for_empty() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("ms-listing-unread-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("shut/inner")).unwrap();
        fs::create_dir_all(root.join("open")).unwrap();
        fs::write(root.join("shut/inner/a.jpg"), b"x").unwrap();
        fs::write(root.join("open/b.jpg"), b"x").unwrap();
        // Read once while it could be: remembered, and then it can't be any more.
        assert_eq!(walk(&root, &[]).len(), 2);
        fs::set_permissions(root.join("shut"), fs::Permissions::from_mode(0o000)).unwrap();
        forget(&root.join("shut"));
        let (files, unread) = noting(|| walk(&root, &[]));
        fs::set_permissions(root.join("shut"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(names(&files, &root), ["open/b.jpg"]);
        assert_eq!(unread, [root.join("shut")]);
        // Nothing noted outside `noting`, and a folder that isn't there at all is noted too.
        let (_, unread) = noting(|| walk(&root.join("not-there"), &[]));
        assert_eq!(unread, [root.join("not-there")]);
        let (_, unread) = noting(|| walk(&root, &[]));
        assert!(unread.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn opening_again_reads_again() {
        let root = std::env::temp_dir().join(format!("ms-listing-open-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.jpg"), b"x").unwrap();
        walk(&root, &[]);
        assert!(known().lock().unwrap().contains_key(&root));
        opened(&root);
        assert!(!known().lock().unwrap().contains_key(&root), "forgotten at open");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn many_folders_are_read_side_by_side() {
        let root = std::env::temp_dir().join(format!("ms-listing-wide-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for i in 0..40 {
            fs::create_dir_all(root.join(format!("d{i}"))).unwrap();
            fs::write(root.join(format!("d{i}/p.jpg")), b"x").unwrap();
        }
        assert_eq!(walk(&root, &[]).len(), 40);
        let _ = fs::remove_dir_all(&root);
    }
}

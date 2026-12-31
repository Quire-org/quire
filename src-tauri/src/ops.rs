//! File operations: moving items into target folders, trashing, purging.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// A child process to start (ffmpeg, the engine, the system's own tools). On Windows it gets no console
/// window of its own: without the flag each run (every engine request, every ffmpeg) flashes one open.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn with_suffix(file: &Path, n: u32) -> PathBuf {
    let name = file.file_name().map(|s| s.to_os_string()).unwrap_or_default();
    if n == 0 {
        return PathBuf::from(name);
    }
    let stem = file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    match file.extension() {
        Some(ext) => PathBuf::from(format!("{stem} ({n}).{}", ext.to_string_lossy())),
        None => PathBuf::from(format!("{stem} ({n})")),
    }
}

/// Rename, falling back to copy + delete when crossing devices.
pub fn move_file(src: &Path, dst: &Path) -> io::Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if is_cross_device(&e) => move_by_copy(src, dst),
        Err(e) => Err(e),
    }
}

/// A move onto another drive: a copy, then the file gone where it was. A copy cut short (the other
/// drive full) is taken away again, so no half of a file is left to be scanned as a picture; so is a
/// whole one when the file can't be removed where it was (a locked card): the move didn't happen, and
/// trying it again doesn't leave another copy each time ("a (1).jpg", "a (2).jpg"…).
fn move_by_copy(src: &Path, dst: &Path) -> io::Result<()> {
    if let Err(e) = copy_keeping_time(src, dst) {
        let _ = fs::remove_file(dst);
        return Err(e);
    }
    fs::remove_file(src).inspect_err(|_| {
        let _ = fs::remove_file(dst);
    })
}

/// A file copied with its modified time, which is part of how the library knows it (a copy dated now
/// is taken for a changed file, and looked at again), and brought to the disk, its name too: the
/// original may go next, and a drive pulled right after must have the copy.
pub fn copy_keeping_time(src: &Path, dst: &Path) -> io::Result<()> {
    fs::copy(src, dst)?;
    // A copy of a file that may not be written may not be either: brought to the disk through reading.
    let copy = fs::File::options().write(true).open(dst).or_else(|_| fs::File::open(dst))?;
    if let Ok(m) = fs::metadata(src).and_then(|m| m.modified()) {
        let _ = copy.set_modified(m);
    }
    let synced = copy.sync_all();
    // Windows brings a file to the disk only through a handle that may write it.
    if cfg!(unix) {
        synced?;
    }
    crate::fsx::sync_dir(dst);
    Ok(())
}

fn is_cross_device(e: &io::Error) -> bool {
    // EXDEV on unix; Windows reports ERROR_NOT_SAME_DEVICE (17).
    matches!(e.raw_os_error(), Some(18) | Some(17))
        || e.kind() == io::ErrorKind::CrossesDevices
}

/// What a folder about to be emptied holds beside `files` (which go one by one): files that aren't
/// pictures, hidden ones. Listed before the emptying starts, for `purge_rest`.
pub fn rest_of(dir: &Path, files: &[PathBuf]) -> Vec<PathBuf> {
    let files: std::collections::HashSet<&PathBuf> = files.iter().collect();
    walkdir::WalkDir::new(dir).into_iter().filter_map(Result::ok).filter(|e| !e.file_type().is_dir()).map(walkdir::DirEntry::into_path).filter(|p| !files.contains(p)).collect()
}

/// The last of an emptied folder deleted: `rest` (see `rest_of`), then the folders left empty, `dir`
/// itself too with `itself`. Only what was listed goes: what came into it meanwhile stays, and so do
/// the folders holding it.
pub fn purge_rest(dir: &Path, rest: &[PathBuf], itself: bool) {
    for p in rest {
        let _ = fs::remove_file(p);
    }
    for e in walkdir::WalkDir::new(dir).min_depth(usize::from(!itself)).contents_first(true).into_iter().filter_map(Result::ok).filter(|e| e.file_type().is_dir()) {
        // Refused for one that isn't empty.
        let _ = fs::remove_dir(e.path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_move_by_copy_whose_source_stays_leaves_no_copy() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("quire-ops-copy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (card, dst) = (root.join("card"), root.join("dst"));
        fs::create_dir_all(&card).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(card.join("a.jpg"), b"aaaa").unwrap();
        let when = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::File::options().write(true).open(card.join("a.jpg")).unwrap().set_modified(when).unwrap();
        // A card locked against writing: the file can't go from it.
        fs::set_permissions(&card, fs::Permissions::from_mode(0o555)).unwrap();
        let failed = move_by_copy(&card.join("a.jpg"), &dst.join("a.jpg"));
        fs::set_permissions(&card, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(failed.is_err());
        assert!(card.join("a.jpg").is_file() && !dst.join("a.jpg").exists(), "the copy taken away again");
        // Free to go: moved, with its own time.
        move_by_copy(&card.join("a.jpg"), &dst.join("a.jpg")).unwrap();
        assert!(!card.join("a.jpg").exists());
        assert_eq!(fs::metadata(dst.join("a.jpg")).unwrap().modified().unwrap(), when);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn moves_group_with_shared_suffix_on_collision() {
        let root = std::env::temp_dir().join(format!("quire-ops-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let src = root.join("src");
        let dst = root.join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("a.jpg"), b"1").unwrap();
        fs::write(src.join("a.cr2"), b"2").unwrap();
        fs::write(dst.join("a.jpg"), b"old").unwrap();

        let moved = crate::fsx::Ctx::new(&root, None).move_group(&[src.join("a.jpg"), src.join("a.cr2")], &dst).unwrap();
        assert_eq!(moved[0], dst.join("a (1).jpg"));
        assert_eq!(moved[1], dst.join("a (1).cr2"));
        assert!(moved.iter().all(|p| p.exists()));
        assert!(!src.join("a.jpg").exists());
        assert_eq!(fs::read(dst.join("a.jpg")).unwrap(), b"old");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn emptying_a_folder_leaves_what_came_into_it_meanwhile() {
        let root = std::env::temp_dir().join(format!("quire-ops-purge-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for f in ["Trip/a.jpg", "Trip/notes.txt", "Old/.hidden", "b.jpg"] {
            fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            fs::write(root.join(f), b"x").unwrap();
        }
        let files = [root.join("Trip/a.jpg"), root.join("b.jpg")];
        let rest = rest_of(&root, &files);
        assert_eq!(rest.len(), 2);
        files.iter().for_each(|f| fs::remove_file(f).unwrap());
        // Trashed while the emptying ran, one onto a name just freed.
        fs::write(root.join("b.jpg"), b"new").unwrap();
        fs::write(root.join("Trip/new.txt"), b"new").unwrap();
        purge_rest(&root, &rest, false);
        assert!(root.join("b.jpg").is_file() && root.join("Trip/new.txt").is_file());
        assert!(!root.join("Trip/notes.txt").exists() && !root.join("Old").exists());
        purge_rest(&root, &[root.join("b.jpg"), root.join("Trip/new.txt")], true);
        assert!(!root.exists());
    }
}

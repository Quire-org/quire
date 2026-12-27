//! What the window may load through the app's `media://` protocol (`protocols::file_answer`): the
//! pictures and videos it shows as they are on the drive (`fileSrc` and `mediaUrl` in
//! `src/lib/api.ts`). Nothing at first, since the protocol hands over any file it is let in to, and the
//! answer to a path tells whether the file is there. Let in instead, as the app comes to them:
//!
//! - the library's folder, as it is opened (`library_claim`);
//! - the sort targets and album folders it keeps outside it (`library::remember_places`,
//!   `learn_places`), which are what the commands list and scan there;
//! - what an import found outside it (`import_scan`): the folders picked, or where one is the top of a
//!   drive (a card), the folders the files found are in, one level each, or the files themselves.
//!
//! An import never lets in the top of a drive or of the system by itself (`too_wide`). A library's own
//! place may be a whole drive (pictures filed onto another drive must show), but never the system's
//! own top (`holds_the_system`). The library's folder is let in whatever it is (a card opened as a
//! library). Nothing is taken back while the app runs.

use crate::library::lexical;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What the window is let load.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Allow {
    /// A folder and everything under it.
    Tree(PathBuf),
    /// The files directly in a folder.
    Folder(PathBuf),
    /// One file.
    File(PathBuf),
}

/// Whether a folder is the top of a drive or of the system, or a folder holding those: `/`, `C:\`, a
/// network share's top, a folder right under `/` (`/Users`, `/Volumes`, `/home`…) or `C:\Users`, and a
/// drive where macOS and Linux mount them (`/Volumes/<drive>`, `/mnt/<drive>`, `/media/<drive>`,
/// `/media/<user>/<drive>`, `/run/media/<user>/<drive>`). Judged as written, `..` and `.` taken out.
pub fn too_wide(p: &Path) -> bool {
    use std::path::Component;
    let p = lexical(p);
    let windows = p.components().any(|c| matches!(c, Component::Prefix(_)));
    let names: Vec<String> = p
        .components()
        .filter_map(|c| match c {
            Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    if windows {
        return match names.as_slice() {
            [] => true,
            [one] => one.eq_ignore_ascii_case("users"),
            _ => false,
        };
    }
    matches!(names.as_slice(), [] | [_] | ["Volumes" | "mnt" | "media", _] | ["media", _, _] | ["run", "media"] | ["run", "media", _] | ["run", "media", _, _])
}

/// Whether a folder is the system's own top or one of the folders that hold everyone's files and
/// drives: `/` and what is right under it (`/Users`, `/Volumes`, `/home`…), `C:\`-style tops of the
/// drive Windows is on, and `\Users` there. A drive of its own (`/Volumes/<drive>`, `D:\`) is not.
pub fn holds_the_system(p: &Path) -> bool {
    use std::path::Component;
    let p = lexical(p);
    let names = p.components().filter(|c| matches!(c, Component::Normal(_))).count();
    let prefix = p.components().find_map(|c| match c {
        Component::Prefix(x) => Some(x.as_os_str().to_string_lossy().to_ascii_uppercase()),
        _ => None,
    });
    match prefix {
        Some(drive) => {
            let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()).to_ascii_uppercase();
            let on_system = drive.trim_start_matches(r"\\?\") == system;
            on_system && (names == 0 || (names == 1 && p.components().any(|c| matches!(c, Component::Normal(n) if n.to_string_lossy().eq_ignore_ascii_case("users")))))
        }
        None => names <= 1,
    }
}

/// The library's own folder: always, whatever it is (a card opened as a library is the top of a drive).
pub fn for_root(root: &Path) -> Vec<Allow> {
    vec![Allow::Tree(lexical(root))]
}

/// The places a library keeps outside its folder (`library::remember_places`): each whole, a drive of
/// its own included (what is filed there is shown from there), but never the system's own top.
pub fn for_places(outside: &[PathBuf]) -> Vec<Allow> {
    outside.iter().map(|p| lexical(p)).filter(|p| !holds_the_system(p)).map(Allow::Tree).collect()
}

/// An import's sources outside the library: each folder picked (`picked`) whole; where one is the top
/// of a drive or of the system, the folders each file found there (`found`) is in, one level, or the
/// file alone when that folder is such a top itself.
pub fn for_import(picked: &[PathBuf], found: &[PathBuf]) -> Vec<Allow> {
    let trees: Vec<PathBuf> = picked.iter().map(|p| lexical(p)).filter(|p| !too_wide(p)).collect();
    let mut out: Vec<Allow> = trees.iter().cloned().map(Allow::Tree).collect();
    let mut seen = HashSet::new();
    for f in found.iter().map(|f| lexical(f)) {
        if trees.iter().any(|t| f.starts_with(t)) {
            continue;
        }
        let allow = match f.parent() {
            Some(dir) if !too_wide(dir) => Allow::Folder(dir.to_path_buf()),
            _ => Allow::File(f),
        };
        if seen.insert(allow.clone()) {
            out.push(allow);
        }
    }
    out
}

/// The places let in so far.
static ALLOWED: Mutex<Option<HashSet<Allow>>> = Mutex::new(None);

/// Let the window load these through `media://` from now on.
pub fn let_in(allows: &[Allow]) {
    ALLOWED.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashSet::new).extend(allows.iter().cloned());
}

/// Whether the window may load this file through `media://`.
pub fn allowed(path: &Path) -> bool {
    let places = ALLOWED.lock().unwrap_or_else(|p| p.into_inner()).clone().unwrap_or_default();
    lets_in(&places, path)
}

/// Whether one of `places` holds the file at `path`: judged on the file as it really is (`..` and links
/// followed, so a link in the library can't lead out of it), against each place as written and as it
/// really is (a drive reached through a link, `/var` that is `/private/var` on Apple's systems).
fn lets_in(places: &HashSet<Allow>, path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(real) = std::fs::canonicalize(path) else { return false };
    places.iter().any(|a| {
        let (Allow::Tree(p) | Allow::Folder(p) | Allow::File(p)) = a;
        std::iter::once(p.clone()).chain(std::fs::canonicalize(p).ok()).any(|base| match a {
            Allow::Tree(_) => real.starts_with(&base),
            Allow::Folder(_) => real.parent() == Some(base.as_path()),
            Allow::File(_) => real == base,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_top_of_a_drive_or_of_the_system_is_never_let_in_by_itself() {
        for p in ["/", "/Users", "/Volumes", "/home", "/etc", "/Volumes/CARD", "/Volumes/CARD/..", "/Volumes/CARD/x/../..", "/mnt/usb", "/media/usb", "/media/ann/CARD", "/run/media", "/run/media/ann", "/run/media/ann/CARD"] {
            assert!(too_wide(Path::new(p)), "{p}");
        }
        for p in ["/Volumes/CARD/DCIM", "/Users/ann", "/Users/ann/Pictures", "/home/ann/Pictures", "/media/ann/CARD/DCIM", "/run/media/ann/CARD/DCIM", "/mnt/usb/Photos"] {
            assert!(!too_wide(Path::new(p)), "{p}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_top_of_a_drive_or_of_the_system_is_never_let_in_by_itself() {
        for p in [r"C:\", r"D:\", r"C:\Users", r"\\nas\share\", r"\\?\C:\", r"D:\Photos\.."] {
            assert!(too_wide(Path::new(p)), "{p}");
        }
        for p in [r"D:\Photos", r"C:\Users\ann", r"\\nas\share\Photos", r"E:\DCIM\100CANON"] {
            assert!(!too_wide(Path::new(p)), "{p}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_library_its_places_and_an_imports_sources_are_let_in_and_no_wider() {
        // The library itself, even a card opened as one, as written without `..`.
        assert_eq!(for_root(Path::new("/Volumes/CARD")), [Allow::Tree("/Volumes/CARD".into())]);
        assert_eq!(for_root(Path::new("/Volumes/Lib/x/..")), [Allow::Tree("/Volumes/Lib".into())]);
        // Its places outside it, a whole other drive too, but never the system's own top.
        let places = [PathBuf::from("/Volumes/Other/Sorted"), PathBuf::from("/Volumes/Other"), PathBuf::from("/Users/ann/Comics/../Comics"), PathBuf::from("/"), PathBuf::from("/Users"), PathBuf::from("/Volumes")];
        assert_eq!(for_places(&places), [Allow::Tree("/Volumes/Other/Sorted".into()), Allow::Tree("/Volumes/Other".into()), Allow::Tree("/Users/ann/Comics".into())]);
        // An import from a folder: that folder; from a card: the folders its files are in, one level,
        // and a file at the card's top alone.
        let picked = [PathBuf::from("/Users/ann/Downloads/Trip"), PathBuf::from("/Volumes/CARD")];
        let found = [
            PathBuf::from("/Users/ann/Downloads/Trip/a.jpg"),
            PathBuf::from("/Users/ann/Downloads/Trip/day 2/b.jpg"),
            PathBuf::from("/Volumes/CARD/DCIM/100CANON/c.jpg"),
            PathBuf::from("/Volumes/CARD/DCIM/100CANON/d.jpg"),
            PathBuf::from("/Volumes/CARD/e.jpg"),
        ];
        assert_eq!(
            for_import(&picked, &found),
            [Allow::Tree("/Users/ann/Downloads/Trip".into()), Allow::Folder("/Volumes/CARD/DCIM/100CANON".into()), Allow::File("/Volumes/CARD/e.jpg".into())]
        );
        // Nothing found, nothing of a card let in.
        assert!(for_import(&[PathBuf::from("/Volumes/CARD")], &[]).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn only_files_in_the_places_let_in_are_served_and_no_link_leads_out() {
        let base = std::env::temp_dir().join(format!("quire-assets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for d in ["Lib/Day", "Card/DCIM/100", "Elsewhere"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        for f in ["Lib/a.jpg", "Lib/Day/b.jpg", "Card/DCIM/100/c.jpg", "Card/top.jpg", "Card/other.jpg", "Elsewhere/secret.jpg"] {
            std::fs::write(base.join(f), b"x").unwrap();
        }
        std::os::unix::fs::symlink(base.join("Elsewhere/secret.jpg"), base.join("Lib/link.jpg")).unwrap();
        std::os::unix::fs::symlink(base.join("Elsewhere"), base.join("Lib/linked")).unwrap();
        let places: HashSet<Allow> = [Allow::Tree(base.join("Lib")), Allow::Folder(base.join("Card/DCIM/100")), Allow::File(base.join("Card/top.jpg"))].into_iter().collect();
        for f in ["Lib/a.jpg", "Lib/Day/b.jpg", "Card/DCIM/100/c.jpg", "Card/top.jpg"] {
            assert!(lets_in(&places, &base.join(f)), "{f}");
        }
        // Beside what was let in, above it, out through `..` or a link, missing, or not a full path.
        for f in ["Card/other.jpg", "Elsewhere/secret.jpg", "Lib/../Elsewhere/secret.jpg", "Lib/link.jpg", "Lib/linked/secret.jpg", "Lib/none.jpg"] {
            assert!(!lets_in(&places, &base.join(f)), "{f}");
        }
        assert!(!lets_in(&places, Path::new("a.jpg")));
        assert!(!lets_in(&HashSet::new(), &base.join("Lib/a.jpg")));
        let _ = std::fs::remove_dir_all(&base);
    }
}

//! The library file lives next to the media (`<root>/.quire.json`),
//! whether that is an SD card, an external drive or a local folder, so
//! nothing accumulates inside the app.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const LIBRARY_FILE: &str = ".quire.json";
pub const DEFAULT_TRASH_DIR: &str = "_deleted";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub name: String,
    /// Relative to the root when inside it, absolute otherwise.
    pub path: String,
    pub hotkey: String,
    /// A bucket (Professional, Private…): what is sorted or imported into it is filed in a folder
    /// for the year and the day it came in, `<bucket>/2026/2026-10-28/`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub bucket: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    pub version: u32,
    #[serde(default)]
    pub targets: Vec<Target>,
    /// item key -> rating 1..=10
    #[serde(default)]
    pub ratings: BTreeMap<String, u8>,
    #[serde(default = "default_trash_dir", deserialize_with = "trash_dir_or_default")]
    pub trash_dir: String,
    /// Folders whose immediate subfolders are albums (kept out of the main grid).
    #[serde(default)]
    pub album_roots: Vec<String>,
    /// album key (relative path) -> rating 1..=10
    #[serde(default)]
    pub album_ratings: BTreeMap<String, u8>,
    /// Decode URL-escaped album folder names (`My%20Trip`) whenever albums are scanned.
    #[serde(default)]
    pub auto_decode_album_names: bool,
    /// Where this folder is backed up to, and when that last finished (ms).
    /// item key -> identity (size, mtime, name, fingerprint) so ratings follow moved files
    #[serde(default)]
    pub ids: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub backup_dest: Option<String>,
    #[serde(default)]
    pub last_backup: Option<u64>,
    /// Album key → the album that is its translated version.
    #[serde(default)]
    pub album_translations: BTreeMap<String, String>,
    /// Album key → its language ("ja", "en" …).
    #[serde(default)]
    pub album_languages: BTreeMap<String, String>,
    /// Album key → its Scrapbook cover (the scrapbook's id).
    #[serde(default)]
    pub album_covers: BTreeMap<String, String>,
    /// Albums said not to be one work in two languages, though they looked it: "<key>|<key>".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub album_not_versions: Vec<String>,
    /// Series: pictures alike that are kept on purpose (a burst, an artist's variations), by item key.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub series: Vec<Vec<String>>,
    /// Pictures said not to be a series, though they looked it: "<key>|<key>".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub series_not: Vec<String>,
    /// Pictures of a burst already chosen from (the ones kept): not offered as a burst again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bursts_done: Vec<String>,
    /// Item key → where it came from (a platform in Find: its id, link, title, artist, tags).
    #[serde(default)]
    pub sources: BTreeMap<String, serde_json::Value>,
    /// Everything else the app keeps in the library file (the trash's note of where each thing came
    /// from, `trashFrom`, say), kept as it came: a field the app writes that this struct doesn't name
    /// still comes back on the next load, rather than being dropped by every save.
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

fn default_trash_dir() -> String {
    DEFAULT_TRASH_DIR.to_string()
}

/// The trash folder as stored, when it is a folder inside the library of its own: a name like `_deleted`
/// or a path under the root. One empty, `.`, absolute, reaching out with `..` or into a hidden folder
/// (a malformed library file) would have Empty trash delete the library itself, its vault, or what is
/// outside it: the default instead.
fn trash_dir_or_default<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    use std::path::Component;
    let stored = String::deserialize(d)?;
    let parts: Vec<Component> = Path::new(&stored).components().collect();
    let own = !parts.is_empty() && parts.iter().all(|c| matches!(c, Component::Normal(n) if !n.to_string_lossy().starts_with('.')));
    Ok(if own { stored } else { default_trash_dir() })
}

impl Default for Library {
    fn default() -> Self {
        Library {
            version: 1,
            targets: vec![],
            ratings: BTreeMap::new(),
            trash_dir: default_trash_dir(),
            album_roots: vec![],
            album_ratings: BTreeMap::new(),
            auto_decode_album_names: false,
            ids: BTreeMap::new(),
            backup_dest: None,
            last_backup: None,
            album_translations: BTreeMap::new(),
            album_languages: BTreeMap::new(),
            album_covers: BTreeMap::new(),
            album_not_versions: vec![],
            series: vec![],
            series_not: vec![],
            bursts_done: vec![],
            sources: BTreeMap::new(),
            rest: serde_json::Map::new(),
        }
    }
}

/// What commands that work with the library's folders read of it: its sort targets, album folders and
/// trash, under the library file's own names and defaults. The window may send the whole library (it is
/// read as just these) or only them, rather than every rating and identity across the bridge.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryPlaces {
    #[serde(default)]
    pub targets: Vec<Target>,
    #[serde(default)]
    pub album_roots: Vec<String>,
    #[serde(default = "default_trash_dir", deserialize_with = "trash_dir_or_default")]
    pub trash_dir: String,
}

impl LibraryPlaces {
    pub fn trash_path(&self, root: &Path) -> PathBuf {
        resolve(root, &self.trash_dir)
    }

    pub fn album_root_paths(&self, root: &Path) -> Vec<PathBuf> {
        self.album_roots.iter().map(|a| resolve(root, a)).collect()
    }
}

impl Library {
    pub fn places(&self) -> LibraryPlaces {
        LibraryPlaces { targets: self.targets.clone(), album_roots: self.album_roots.clone(), trash_dir: self.trash_dir.clone() }
    }

    pub fn path_for(root: &Path) -> PathBuf {
        root.join(LIBRARY_FILE)
    }

    pub fn load(root: &Path) -> Result<Library, String> {
        let p = Self::path_for(root);
        if !p.exists() {
            return Ok(Library::default());
        }
        let text = std::fs::read_to_string(&p).map_err(|e| format!("read {}: {e}", p.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("parse {}: {e}", p.display()))
    }

    pub fn save(&self, root: &Path) -> Result<(), String> {
        // Written compactly: only read back as JSON, and written whole at every change (a rating, say).
        let text = serde_json::to_string(self).map_err(|e| e.to_string())?;
        crate::fsx::write_atomic(&Self::path_for(root), text.as_bytes())
    }

}

/// Resolve a stored path (relative to root or absolute) to an absolute path.
pub fn resolve(root: &Path, stored: &str) -> PathBuf {
    let p = Path::new(stored);
    if p.is_absolute() { p.to_path_buf() } else { root.join(p) }
}

/// A path with `..` and `.` taken out, as written (not where symlinks lead: a library on a linked
/// drive stays usable).
pub fn lexical(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut clean = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                clean.pop();
            }
            Component::CurDir => {}
            other => clean.push(other.as_os_str()),
        }
    }
    clean
}

/// Whether a path is inside the opened folder: judged on the path as it would be with `..` and `.`
/// taken out (`lexical`), so a stored `../../Documents` or a path handed over as absolute can't reach
/// outside. Where a command writes, moves or deletes, this is the line.
pub fn inside(root: &Path, p: &Path) -> bool {
    lexical(p).starts_with(lexical(root))
}

/// A path a command may change: inside the opened folder, or an error naming it. Given back with
/// `..` and `.` taken out, as it was judged: the system would otherwise take a `..` after a linked
/// folder in it to where the link leads.
pub fn confined(root: &Path, p: &Path) -> Result<PathBuf, String> {
    if inside(root, p) { Ok(lexical(p)) } else { Err(format!("{} is outside the opened folder", p.display())) }
}

/// The sort targets and album folders each library keeps outside its folder, as the library file
/// the window last loaded or saved names them, with any a command was handed since (`remember_places`,
/// `learn_places`): root → those folders.
static PLACES: std::sync::Mutex<BTreeMap<PathBuf, Vec<PathBuf>>> = std::sync::Mutex::new(BTreeMap::new());

/// What a library keeps outside its folder (its sort targets and album folders there), for
/// `in_library`. Never the top of a drive or of the system: a library file naming that (one from
/// elsewhere) would open everything to the commands.
fn outside(root: &Path, places: &LibraryPlaces) -> Vec<PathBuf> {
    use std::path::Component;
    places
        .targets
        .iter()
        .map(|t| resolve(root, &t.path))
        .chain(places.album_root_paths(root))
        .filter(|p| p.is_absolute() && !inside(root, p))
        .map(|p| lexical(&p))
        .filter(|p| p.components().any(|c| matches!(c, Component::Normal(_))))
        .collect()
}

/// The library file as loaded or saved: its places outside the folder are these, and no others.
/// The window may show what is in them from now on (`assets`).
pub fn remember_places(root: &Path, places: &LibraryPlaces) {
    let outside = outside(root, places);
    crate::assets::let_in(&crate::assets::for_places(&outside));
    PLACES.lock().unwrap_or_else(|p| p.into_inner()).insert(lexical(root), outside);
}

/// The places a command was handed with the library (a sort target or album folder just added, not
/// saved yet) are reachable from now on too: listed and scanned at once, before the library file is
/// saved, and shown in the window (`assets`). Added to what is known, never taking any away: a command may be sent only some of them.
pub fn learn_places(root: &Path, places: &LibraryPlaces) {
    let outside = outside(root, places);
    crate::assets::let_in(&crate::assets::for_places(&outside));
    let mut known = PLACES.lock().unwrap_or_else(|p| p.into_inner());
    let kept = known.entry(lexical(root)).or_default();
    for p in outside {
        if !kept.contains(&p) {
            kept.push(p);
        }
    }
}

/// A path with `..` and `.` taken out, and the place of the library it is in: the opened folder, or a
/// sort target or album folder the library keeps outside it (`remember_places`).
fn in_place(root: &Path, p: &Path) -> Result<(PathBuf, PathBuf), String> {
    let (clean, base) = (lexical(p), lexical(root));
    if clean.starts_with(&base) {
        return Ok((clean, base));
    }
    let places = PLACES.lock().unwrap_or_else(|p| p.into_inner());
    match places.get(&base).and_then(|outside| outside.iter().find(|o| clean.starts_with(o))) {
        Some(place) => Ok((clean, place.clone())),
        None => Err(format!("{} is outside the opened folder", p.display())),
    }
}

/// A path a command may read, or move or write to: inside the opened folder, or inside a sort target
/// or an album folder the library keeps outside it (`remember_places`). Given back with `..` and `.`
/// taken out, as `confined` does.
pub fn in_library(root: &Path, p: &Path) -> Result<PathBuf, String> {
    in_place(root, p).map(|(clean, _)| clean)
}

/// A file or folder a command may move or rename: in the library (`in_library`), and neither the
/// opened folder itself nor a place it keeps outside, nor anything hidden on the way there (the vault,
/// the library's own files, the originals kept for Revert).
pub fn movable(root: &Path, p: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    let (clean, place) = in_place(root, p)?;
    let rest = clean.strip_prefix(&place).map_err(|e| e.to_string())?;
    if rest.as_os_str().is_empty() || rest.components().any(|c| !matches!(c, Component::Normal(n) if !n.to_string_lossy().starts_with('.'))) {
        return Err(format!("{} can't be moved: only files and folders in the library can", p.display()));
    }
    Ok(clean)
}

/// A path that may be deleted for good, or be the trash that Empty trash deletes: inside the opened
/// folder and not the folder itself, with nothing hidden on the way there (the vault, the library's
/// own files, the originals kept for Revert). Judged with `..` and `.` taken out, as `inside` does; the
/// path given back is the root followed by what is left.
pub fn deletable(root: &Path, p: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    let refused = || format!("{} can't be deleted: only files and folders inside the opened folder can", p.display());
    let (whole, base) = (lexical(p), lexical(root));
    let rest = whole.strip_prefix(&base).map_err(|_| refused())?;
    if rest.as_os_str().is_empty() || rest.components().any(|c| !matches!(c, Component::Normal(n) if !n.to_string_lossy().starts_with('.'))) {
        return Err(refused());
    }
    Ok(root.join(rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_app_keeps_in_the_library_comes_back_as_it_was_saved() {
        let root = std::env::temp_dir().join(format!("ms-library-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        // As the app sends it: series and the choices said about look-alikes among the rest.
        let sent = r#"{"version":1,"targets":[],"ratings":{},"albumRoots":[],"albumRatings":{},"ids":{},"series":[["a/1.jpg","a/2.jpg"]],"seriesNot":["a/1.jpg|a/3.jpg"],"albumNotVersions":["Albums/A|Albums/B"]}"#;
        let lib: Library = serde_json::from_str(sent).unwrap();
        lib.save(&root).unwrap();
        let back = Library::load(&root).unwrap();
        assert_eq!(back.series, vec![vec!["a/1.jpg".to_string(), "a/2.jpg".to_string()]]);
        assert_eq!(back.series_not, ["a/1.jpg|a/3.jpg"]);
        assert_eq!(back.album_not_versions, ["Albums/A|Albums/B"]);
        // A field this struct doesn't name (the trash's notes, say) comes back too.
        let sent = r#"{"version":1,"trashFrom":{"_deleted/a.jpg":"Pics/a.jpg"},"someLaterField":[1,2]}"#;
        serde_json::from_str::<Library>(sent).unwrap().save(&root).unwrap();
        let back = serde_json::to_value(Library::load(&root).unwrap()).unwrap();
        assert_eq!(back["trashFrom"]["_deleted/a.jpg"], "Pics/a.jpg");
        assert_eq!(back["someLaterField"], serde_json::json!([1, 2]));
        // None of them yet: nothing written for them.
        Library::default().save(&root).unwrap();
        assert!(!std::fs::read_to_string(Library::path_for(&root)).unwrap().contains("series"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_trash_folder_that_isnt_one_of_the_librarys_own_is_the_default_and_nothing_else_is_deleted() {
        let root = Path::new("/Volumes/Card");
        for (stored, kept) in [("_deleted", true), ("Old/Trash", true), ("", false), (".", false), ("./", false), ("..", false), ("../Other", false), ("/Users/someone", false), (".vault", false), ("Trash/.quire.originals", false), ("a/../..", false)] {
            let lib: Library = serde_json::from_str(&format!(r#"{{"version":1,"trashDir":{}}}"#, serde_json::json!(stored))).unwrap();
            assert_eq!(lib.trash_dir, if kept { stored } else { DEFAULT_TRASH_DIR }, "{stored:?}");
            assert!(deletable(root, &lib.places().trash_path(root)).is_ok(), "{stored:?}");
        }
        // Never the library itself, a folder above it, anything hidden in it, or outside it.
        for p in ["/Volumes/Card", "/Volumes/Card/.", "/Volumes/Card/x/..", "/Volumes", "/", "/Volumes/Card/.vault", "/Volumes/Card/.vault/objects", "/Volumes/Card/a/.quire.originals/x", "/Volumes/Card/../Other/a.jpg", "/Volumes/Cardigan/a.jpg"] {
            assert!(deletable(root, Path::new(p)).is_err(), "{p}");
        }
        assert_eq!(deletable(root, Path::new("/Volumes/Card/a/./b/../c.jpg")).unwrap(), root.join("a/c.jpg"));
        assert_eq!(deletable(root, Path::new("/Volumes/Card/_deleted")).unwrap(), root.join("_deleted"));
    }

    /// An absolute path as each system writes one: as given, and on Windows on a drive (`/` there is
    /// only the top of whichever drive is current, and no absolute path).
    fn abs(p: &str) -> String {
        if cfg!(windows) { format!("C:{p}") } else { p.to_string() }
    }

    #[test]
    fn a_library_reaches_its_own_folder_and_the_places_it_keeps_outside_it() {
        let root = PathBuf::from(abs("/Volumes/Places Card"));
        let root = root.as_path();
        let mut lib = Library::default();
        lib.targets.push(Target { id: "t".into(), name: "Out".into(), path: abs("/Volumes/Other/Sorted"), hotkey: "1".into(), bucket: false });
        lib.targets.push(Target { id: "u".into(), name: "In".into(), path: "Kept".into(), hotkey: "2".into(), bucket: false });
        lib.targets.push(Target { id: "v".into(), name: "Everything".into(), path: abs("/"), hotkey: "3".into(), bucket: false });
        lib.album_roots.push(abs("/Users/someone/Comics"));
        remember_places(root, &lib.places());
        for (p, ok) in [
            ("/Volumes/Places Card/a.jpg", true),
            ("/Volumes/Places Card/x/../Kept/b.jpg", true),
            ("/Volumes/Other/Sorted/2026/c.jpg", true),
            ("/Users/someone/Comics/Album/001.png", true),
            ("/Volumes/Other/Sorted/../Private/d.jpg", false),
            ("/Volumes/Places Card/../Other/e.jpg", false),
            ("/Volumes/Other/f.jpg", false),
            ("/Users/someone/Comics2/g.png", false),
            ("/etc/passwd", false),
        ] {
            assert_eq!(in_library(root, Path::new(&abs(p))).is_ok(), ok, "{p}");
        }
        // Given back as judged, `..` taken out.
        assert_eq!(in_library(root, Path::new(&abs("/Volumes/Places Card/x/../Kept/b.jpg"))).unwrap(), root.join("Kept/b.jpg"));
        assert_eq!(confined(root, Path::new(&abs("/Volumes/Places Card/./a/../b.jpg"))).unwrap(), root.join("b.jpg"));
        // What is moved: in the library, not one of its places itself, nothing hidden.
        assert!(movable(root, Path::new(&abs("/Volumes/Other/Sorted/2026/c.jpg"))).is_ok());
        assert!(movable(root, Path::new(&abs("/Volumes/Places Card/Kept"))).is_ok());
        for p in ["/Volumes/Places Card", "/Volumes/Places Card/x/..", "/Volumes/Other/Sorted", "/Volumes/Places Card/.vault", "/Volumes/Places Card/a/.quire.originals/b.jpg", "/Volumes/Other/Sorted/.hidden.jpg", "/etc/passwd"] {
            assert!(movable(root, Path::new(&abs(p))).is_err(), "{p}");
        }
        // Another library's places are not this one's.
        assert!(in_library(Path::new(&abs("/Volumes/Another")), Path::new(&abs("/Volumes/Other/Sorted/c.jpg"))).is_err());
    }

    #[test]
    fn a_place_handed_to_a_command_is_reachable_before_the_library_is_saved() {
        let root = PathBuf::from(abs("/Volumes/Learning Card"));
        let root = root.as_path();
        let mut lib = Library::default();
        lib.targets.push(Target { id: "t".into(), name: "Out".into(), path: abs("/Volumes/Learning Other/Sorted"), hotkey: "1".into(), bucket: false });
        remember_places(root, &lib.places());
        // A target just added outside the library, sent with a scan: only its places, as JSON.
        let sent: LibraryPlaces = serde_json::from_value(serde_json::json!({ "targets": [{ "id": "n", "name": "New", "path": abs("/Volumes/Third/New"), "hotkey": "2" }] })).unwrap();
        assert_eq!(sent.trash_dir, DEFAULT_TRASH_DIR, "the library file's default");
        assert!(in_library(root, Path::new(&abs("/Volumes/Third/New/a.jpg"))).is_err());
        learn_places(root, &sent);
        assert!(in_library(root, Path::new(&abs("/Volumes/Third/New/a.jpg"))).is_ok(), "listed at once");
        assert!(in_library(root, Path::new(&abs("/Volumes/Learning Other/Sorted/b.jpg"))).is_ok(), "the others are kept");
        // The whole library is read as its places too; saving or loading it again says which there are.
        let whole: LibraryPlaces = serde_json::from_str(&serde_json::to_string(&lib).unwrap()).unwrap();
        assert_eq!(whole.targets.len(), 1);
        remember_places(root, &whole);
        assert!(in_library(root, Path::new(&abs("/Volumes/Third/New/a.jpg"))).is_err());
    }
}

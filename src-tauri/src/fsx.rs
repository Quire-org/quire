//! Storage layer that treats plain files on disk and encrypted vault entries
//! the same way. Every path handed around is *logical*: `<root>/<rel>`. For a
//! vault entry no such file exists on disk; the bytes live in a blob.

use crate::media::{self, FileRef, MediaItem};
use crate::ops;
use crate::vault::Vault;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Held while a move picks a free name and takes it. Commands on plain folders run in parallel,
/// and a rename replaces what is there: two moves into one folder must not choose the same name.
static MOVES: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn moves_lock() -> std::sync::MutexGuard<'static, ()> {
    MOVES.lock().unwrap_or_else(|p| p.into_inner())
}

/// A log's records: each a little-endian u32 length and that many bytes. A record cut short (the
/// write was interrupted) ends it.
pub fn records(bytes: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(len) = bytes.get(at..at + 4) {
        let len = u32::from_le_bytes([len[0], len[1], len[2], len[3]]) as usize;
        let Some(record) = bytes.get(at + 4..at + 4 + len) else { break };
        out.push(record);
        at += 4 + len;
    }
    out
}

/// How much of a log is whole records: what follows (a write cut short) hides whatever is added after it.
pub fn whole_records(bytes: &[u8]) -> usize {
    records(bytes).iter().map(|r| 4 + r.len()).sum()
}

/// A log cut back to its whole records, where its last write was interrupted.
pub fn mend_log(path: &Path) -> Result<(), String> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let whole = whole_records(&bytes);
    if whole == bytes.len() {
        return Ok(());
    }
    fs::OpenOptions::new().write(true).open(path).and_then(|f| f.set_len(whole as u64)).map_err(|e| e.to_string())
}

/// Whether two paths name the same file or folder on the drive (as two names differing only in letter
/// case do where case isn't told apart): the same file on unix, the same full name as the system
/// gives it back elsewhere. Links are not followed.
pub fn same_entry(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        matches!((fs::symlink_metadata(a), fs::symlink_metadata(b)), (Ok(x), Ok(y)) if x.dev() == y.dev() && x.ino() == y.ino())
    }
    #[cfg(not(unix))]
    {
        matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
    }
}

/// What a write or a read refused beside a locked vault says (see `Ctx::not_beside_a_locked_vault`).
pub const LOCKED: &str = "The vault is locked: nothing of this library is written in the clear beside it. Unlock it to save.";

/// The document that holds the mark this copy of the app left on the library it has open (see
/// `session_check`).
pub const SESSION_DOC: &str = "session";

/// What a save says when the library's mark is not this copy's any more.
pub const CHANGED_ELSEWHERE: &str = "this library was changed on another device: close it and open it again";

/// How long a mark read back stays good: saves come in bursts, and the drive is read once for them.
const SESSION_FRESH: std::time::Duration = std::time::Duration::from_secs(5);

/// The library open here, the mark this copy of the app left on it as it opened, and when the mark was
/// last read back as it was.
struct Session {
    root: PathBuf,
    token: String,
    checked: Option<std::time::Instant>,
}

static SESSION: std::sync::Mutex<Option<Session>> = std::sync::Mutex::new(None);

fn session() -> std::sync::MutexGuard<'static, Option<Session>> {
    SESSION.lock().unwrap_or_else(|p| p.into_inner())
}

fn token_of(bytes: &[u8]) -> Option<String> {
    serde_json::from_slice::<serde_json::Value>(bytes).ok()?.get("token")?.as_str().map(String::from)
}

/// Before a library's state is written over: whether the mark this copy of the app left as it opened
/// the library is still the one there (`read` reads it). Another device that opened the library
/// meanwhile left its own, and what this copy holds in memory would undo what was done there. Read
/// back at most every few seconds. A library this copy left no mark on (one that couldn't be written,
/// a library not opened through the app) is not asked; a released 1.0.0 leaves none and reads past it.
pub fn session_check(root: &Path, read: impl FnOnce() -> Result<Option<Vec<u8>>, String>) -> Result<(), String> {
    let token = match session().as_ref() {
        Some(s) if s.root == root => {
            if s.checked.is_some_and(|t| t.elapsed() < SESSION_FRESH) {
                return Ok(());
            }
            s.token.clone()
        }
        _ => return Ok(()),
    };
    match read() {
        Ok(Some(b)) if token_of(&b).as_deref() == Some(token.as_str()) => {
            if let Some(s) = session().as_mut().filter(|s| s.root == root && s.token == token) {
                s.checked = Some(std::time::Instant::now());
            }
            Ok(())
        }
        Err(e) if e == LOCKED => Err(e),
        _ => Err(CHANGED_ELSEWHERE.into()),
    }
}

/// The library closed: no mark of this copy's to look for any more.
pub fn session_end() {
    *session() = None;
}

/// Write through a temp file and a rename. The temp name is unique per write, so two saves of the same
/// file running at once (commands run in parallel) can't trip over each other's temp file.
pub fn write_atomic(p: &Path, bytes: &[u8]) -> Result<(), String> {
    static N: AtomicU64 = AtomicU64::new(0);
    let _turn = p.parent().and_then(one_at_a_time);
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = p.with_file_name(format!("{name}.{}.{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    // Written and brought to the disk before it takes the file's place: a drive pulled or power
    // gone right after leaves the old file whole, never an empty new one (exFAT and FAT drives can
    // rename before the data has landed). Through the one handle that wrote it: Windows brings a
    // file to the disk only through a handle that may write it.
    let written = (|| {
        use std::io::Write;
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write {}: {e}", tmp.display()));
    }
    fs::rename(&tmp, p).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {}: {e}", p.display())
    })?;
    sync_dir(p);
    Ok(())
}

/// A secret written for this user alone (a remembered key, a sign-in), through a temp file and a
/// rename. On unix the file is made with mode 0600 from the start, never written first and narrowed
/// after (another process could open it in between), and the rename replaces one an earlier build
/// left readable by others. Elsewhere the folder's own access (the user's profile) is what keeps it.
#[cfg(any(test, not(any(target_os = "macos", target_os = "ios"))))]
pub fn write_private(p: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("secret");
    let tmp = p.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = (|| {
        let mut f = options.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, p)) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

/// Write a file that can be made again (a thumbnail, say) through a temp file and a rename, so it is
/// never seen half written, but without bringing it to the disk: a cache lost with the power is made
/// again, and on a FAT drive the two syncs were most of a write's time.
pub fn write_cache(p: &Path, bytes: &[u8]) -> Result<(), String> {
    static N: AtomicU64 = AtomicU64::new(0);
    let _turn = p.parent().and_then(one_at_a_time);
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = p.with_file_name(format!("{name}.{}.{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write {}: {e}", tmp.display()));
    }
    fs::rename(&tmp, p).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {}: {e}", p.display())
    })
}

/// The kind of filesystem a path is on, as the system names it: "apfs", "msdos" (FAT), "exfat"…;
/// None where it can't tell.
pub fn fs_kind(p: &Path) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
        // SAFETY: statfs is a plain C struct of integers and char arrays, for which all zeroes is a valid value.
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        // SAFETY: `c` is a NUL-terminated path that outlives the call, and `st` is a valid struct for it to fill.
        if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        // SAFETY: statfs succeeded, so f_fstypename holds a NUL-terminated name within its array.
        Some(unsafe { std::ffi::CStr::from_ptr(st.f_fstypename.as_ptr()) }.to_string_lossy().into_owned())
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
        // SAFETY: statfs is a plain C struct of integers and char arrays, for which all zeroes is a valid value.
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        // SAFETY: `c` is a NUL-terminated path that outlives the call, and `st` is a valid struct for it to fill.
        if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        Some(match st.f_type as i64 {
            0x4d44 => "msdos",
            0x2011_BAB0 => "exfat",
            _ => "other",
        }.to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = p;
        None
    }
}

/// Whether a path is on a FAT or exFAT drive (cached by the drive's place: its first folders).
pub fn is_fat(p: &Path) -> bool {
    static SEEN: std::sync::Mutex<Option<std::collections::HashMap<PathBuf, bool>>> = std::sync::Mutex::new(None);
    let key: PathBuf = p.components().take(3).collect();
    if let Some(&fat) = SEEN.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(&key)) {
        return fat;
    }
    let Some(kind) = fs_kind(p) else { return false };
    let fat = kind == "msdos" || kind == "exfat";
    SEEN.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).insert(key, fat);
    fat
}

/// Changes to a FAT or exFAT drive's folders, one at a time: held while a file is made, renamed or
/// brought to the disk there. Their drivers look a name up entry by entry, and macOS's FAT driver
/// was seen to deadlock for good (until a restart) under many writes into one folder at once: a
/// burst of thumbnails into a vault as its library opened. Elsewhere no one waits.
pub fn one_at_a_time(dir: &Path) -> Option<std::sync::MutexGuard<'static, ()>> {
    static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
    is_fat(dir).then(|| TURN.lock().unwrap_or_else(|e| e.into_inner()))
}

/// The folder a file was just renamed into, brought to the disk too (unix; elsewhere a no-op).
pub fn sync_dir(p: &Path) {
    #[cfg(unix)]
    if let Some(dir) = p.parent()
        && let Ok(d) = fs::File::open(dir)
    {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = p;
}

/// A file's size, and a way to read it at an offset (see `Ctx::reader`).
type Reader<'a> = (u64, crate::dupes::ReadAt<'a>);

pub struct Ctx<'a> {
    pub root: PathBuf,
    pub vault: Option<VaultAccess<'a>>,
}

/// The open vault, for reading only (commands that read share it) or for changing it.
pub enum VaultAccess<'a> {
    Read(&'a Vault),
    Write(&'a mut Vault),
}

impl std::ops::Deref for VaultAccess<'_> {
    type Target = Vault;
    fn deref(&self) -> &Vault {
        match self {
            VaultAccess::Read(v) => v,
            VaultAccess::Write(v) => v,
        }
    }
}

impl std::ops::DerefMut for VaultAccess<'_> {
    fn deref_mut(&mut self) -> &mut Vault {
        match self {
            VaultAccess::Write(v) => v,
            // Only read-only commands get Read; one that changes the vault is a bug to find.
            VaultAccess::Read(_) => panic!("the vault was opened for reading only"),
        }
    }
}

impl<'a> Ctx<'a> {
    pub fn new(root: &Path, vault: Option<&'a mut Vault>) -> Ctx<'a> {
        let vault = vault.filter(|v| v.root == root).map(VaultAccess::Write);
        Ctx { root: root.to_path_buf(), vault }
    }

    /// A context that only reads (the vault shared with other readers).
    pub fn reading(root: &Path, vault: Option<&'a Vault>) -> Ctx<'a> {
        let vault = vault.filter(|v| v.root == root).map(VaultAccess::Read);
        Ctx { root: root.to_path_buf(), vault }
    }

    /// The library's mark is still this copy's (see `session_check`).
    pub fn session_ok(&self) -> Result<(), String> {
        session_check(&self.root, || self.load_meta(SESSION_DOC).map(|t| t.map(String::into_bytes)))
    }

    /// A library opened by this copy of the app: a new mark left on it, in its vault when that is open.
    /// The library it holds already keeps its mark, read back now instead (a library opened again
    /// while it stayed open here is not taken for a new one).
    pub fn session_begin(&self) -> Result<(), String> {
        let ours = match session().as_mut().filter(|s| s.root == self.root) {
            Some(s) => {
                s.checked = None;
                true
            }
            None => false,
        };
        if !ours {
            let mut bytes = [0u8; 16];
            rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
            let token = hex::encode(bytes);
            self.put_meta(SESSION_DOC, &serde_json::json!({ "token": token }).to_string())?;
            *session() = Some(Session { root: self.root.clone(), token, checked: None });
        }
        self.session_ok()
    }

    fn rel(&self, p: &Path) -> Option<String> {
        p.strip_prefix(&self.root).ok().map(|r| media::rel_key(Path::new(""), r))
    }

    /// Whether a path is in the opened folder (and so may be in its vault): a sort target or album
    /// folder the library keeps elsewhere is not.
    pub fn in_root(&self, p: &Path) -> bool {
        self.rel(p).is_some()
    }

    /// Vault entry id for a logical path, when it is encrypted.
    pub fn vault_id(&self, p: &Path) -> Option<String> {
        let v = self.vault.as_deref()?;
        v.entry_by_rel(&self.rel(p)?).map(|e| e.id.clone())
    }

    fn exists_any(&self, p: &Path) -> bool {
        p.exists() || self.vault_id(p).is_some()
    }

    /// Every file under `dir` (disk and vault), minus excluded directories.
    pub fn list_files(&self, dir: &Path, exclude: &[PathBuf]) -> Vec<FileRef> {
        // Files changed in place under the opened folder are noticed from here on.
        crate::listing::watch(&self.root);
        let mut out = media::walk_files(dir, exclude);
        // A folder outside the library (a sort target kept elsewhere) holds nothing of the vault: taken
        // for its top, it would list every encrypted file a second time.
        if let Some(v) = self.vault.as_deref()
            && let Some(dir_rel) = self.rel(dir)
        {
            let prefix = if dir_rel.is_empty() { String::new() } else { format!("{dir_rel}/") };
            let ex_rels: Vec<String> = exclude.iter().filter_map(|e| self.rel(e)).map(|r| format!("{r}/")).collect();
            for e in v.entries_under(&prefix) {
                // As on disk, nothing under a hidden folder (the originals kept for Revert, say).
                if ex_rels.iter().any(|x| e.rel.starts_with(x)) || hidden(&e.rel) {
                    continue;
                }
                out.push(FileRef { path: self.root.join(&e.rel), size: e.size, modified: e.mtime });
            }
        }
        out
    }

    /// Items under `dir`, with vault ids filled in.
    pub fn scan(&self, dir: &Path, exclude: &[PathBuf]) -> Vec<MediaItem> {
        let mut items = media::build_items(&self.root, dir, self.list_files(dir, exclude));
        if self.vault.is_some() {
            for it in &mut items {
                it.vault_id = self.vault_id(Path::new(&it.primary));
            }
        }
        items
    }

    /// A folder made: in a vault, kept there under a hidden empty file (`KEEP`), not made on the
    /// drive, where its name would be there for anyone to read; else made on the drive.
    pub fn make_dir(&mut self, dir: &Path) -> Result<(), String> {
        let Some(rel) = self.rel(dir) else { return fs::create_dir_all(dir).map_err(|e| e.to_string()) };
        self.not_beside_a_locked_vault()?;
        let Some(v) = self.vault.as_deref_mut() else { return fs::create_dir_all(dir).map_err(|e| e.to_string()) };
        let keep = format!("{rel}/{KEEP}");
        if v.entry_by_rel(&keep).is_none() {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
            let sealed = v.keys().seal_stream(&mut std::io::empty(), now)?;
            v.commit(sealed, &keep)?;
        }
        Ok(())
    }

    /// A folder deleted: what keeps it (and the folders in it) in the vault goes too.
    pub fn forget_dir(&mut self, dir: &Path) -> Result<(), String> {
        let Some(rel) = self.rel(dir) else { return Ok(()) };
        let Some(v) = self.vault.as_deref_mut() else { return Ok(()) };
        let prefix = format!("{rel}/");
        let keeps: Vec<String> = v.entries_under(&prefix).filter(|e| e.rel.rsplit('/').next() == Some(KEEP)).map(|e| e.rel.clone()).collect();
        for k in keeps {
            v.remove(&k)?;
        }
        Ok(())
    }

    /// Folders on the drive with no file anywhere in them (made before folders were kept in the
    /// vault): kept in the vault instead, and gone from the drive. How many.
    pub fn keep_empty_dirs(&mut self) -> Result<usize, String> {
        if self.vault.is_none() {
            return Ok(0);
        }
        // One walk: every folder not hidden, and every folder with a file somewhere under it (hidden
        // or not: a folder of the system's own stays).
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut holding: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
        let hidden = |p: &Path| p.strip_prefix(&self.root).is_ok_and(|r| r.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')));
        // Nothing at the top that is hidden (the vault itself, the library's own files).
        let walk = walkdir::WalkDir::new(&self.root).min_depth(1).follow_links(false).into_iter().filter_entry(|e| e.depth() > 1 || !e.file_name().to_string_lossy().starts_with('.'));
        for e in walk.filter_map(Result::ok) {
            if e.file_type().is_dir() {
                if !hidden(e.path()) {
                    dirs.push(e.into_path());
                }
                continue;
            }
            let mut up = e.path().parent();
            while let Some(d) = up.filter(|d| *d != self.root && holding.insert(d.to_path_buf())) {
                up = d.parent();
            }
        }
        let empty: Vec<PathBuf> = dirs.into_iter().filter(|d| !holding.contains(d)).collect();
        // Only the deepest: a folder's own keeps those above it.
        let leaves: Vec<&PathBuf> = empty.iter().filter(|d| !empty.iter().any(|o| o != *d && o.starts_with(d))).collect();
        for d in &leaves {
            self.make_dir(d)?;
        }
        // Deepest first, so each is empty when it goes.
        let mut gone = empty.clone();
        gone.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
        for d in &gone {
            let _ = fs::remove_dir(d);
        }
        Ok(leaves.len())
    }

    /// Immediate subfolders of `dir` (disk and vault).
    pub fn subdirs(&self, dir: &Path) -> Vec<PathBuf> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|rd| {
                rd.filter_map(Result::ok)
                    .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| !n.starts_with('.'))
                    .collect()
            })
            .unwrap_or_default();
        // None of the vault's folders are in a folder outside the library (see `list_files`).
        if let Some(v) = self.vault.as_deref()
            && let Some(dir_rel) = self.rel(dir)
        {
            let prefix = if dir_rel.is_empty() { String::new() } else { format!("{dir_rel}/") };
            for e in v.entries_under(&prefix) {
                if let Some(rest) = e.rel.strip_prefix(&prefix)
                    && let Some((first, _)) = rest.split_once('/')
                        && !first.starts_with('.') && !names.iter().any(|n| n == first) {
                            names.push(first.to_string());
                        }
            }
        }
        names.sort();
        names.into_iter().map(|n| dir.join(n)).collect()
    }

    /// Move a group of files into `dest_dir`, keeping the group together and
    /// giving every member the same ` (n)` suffix on a name collision.
    pub fn move_group(&mut self, files: &[PathBuf], dest_dir: &Path) -> Result<Vec<PathBuf>, String> {
        let _one_at_a_time = moves_lock();
        let mut suffix = 0u32;
        let dests: Vec<PathBuf> = loop {
            let cand: Vec<PathBuf> = files.iter().map(|f| dest_dir.join(ops::with_suffix(f, suffix))).collect();
            if cand.iter().all(|c| !self.exists_any(c)) {
                break cand;
            }
            suffix += 1;
            if suffix > 10_000 {
                return Err("too many name collisions".into());
            }
        };
        let mut done: Vec<(PathBuf, PathBuf)> = vec![];
        for (src, dst) in files.iter().zip(dests.iter()) {
            if let Err(e) = self.move_one(src, dst) {
                for (s, d) in done.iter().rev() {
                    let _ = self.move_one(d, s);
                }
                return Err(e);
            }
            done.push((src.clone(), dst.clone()));
        }
        Ok(dests)
    }

    pub fn move_one(&mut self, src: &Path, dst: &Path) -> Result<(), String> {
        if src == dst {
            return Ok(());
        }
        let (from, to) = (self.rel(src), self.rel(dst));
        if let Some(v) = self.vault.as_deref_mut() {
            match (from, to) {
                (Some(from), Some(to)) if v.entry_by_rel(&from).is_some() => return v.rename(&from, &to),
                // Out of the library's folder (a sort target kept elsewhere, which the vault doesn't
                // reach): decrypted there as a plain file, written whole and brought to the disk, and
                // only then taken out of the vault. A vault entry that can't go takes the copy back.
                (Some(from), None) if v.entry_by_rel(&from).is_some() => {
                    let id = v.entry_by_rel(&from).map(|e| e.id.clone()).unwrap_or_default();
                    v.export(&id, dst)?;
                    return v.remove(&from).inspect_err(|_| {
                        let _ = fs::remove_file(dst);
                    });
                }
                // Into it from outside (back from such a target, an Undo): encrypted as it comes in, as
                // an import is, never left in the clear beside the vault; the plain file goes after.
                (None, Some(to)) if src.is_file() => {
                    v.add_file(src, &to)?;
                    return fs::remove_file(src).map_err(|e| format!("remove {}: {e}", src.display())).inspect_err(|_| {
                        let _ = v.remove(&to);
                    });
                }
                _ => {}
            }
        }
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p).map_err(|e| format!("create {}: {e}", p.display()))?;
        }
        ops::move_file(src, dst).map_err(|e| format!("move {} -> {}: {e}", src.display(), dst.display()))
    }

    /// Delete files for good (disk or vault).
    pub fn remove(&mut self, p: &Path) -> Result<(), String> {
        if let Some(rel) = self.rel(p)
            && let Some(v) = self.vault.as_deref_mut()
                && v.entry_by_rel(&rel).is_some() {
                    return v.remove(&rel);
                }
        fs::remove_file(p).map_err(|e| format!("remove {}: {e}", p.display()))
    }

    /// A whole folder moving into `dest_dir` (see `files::move_folder`), its first step: a free name
    /// for it there, on the drive and in the vault, and the folder on the drive renamed to it. Onto
    /// another drive, where it has to be copied, the name is only taken (an empty folder, so no other
    /// move picks it meanwhile) and `true` comes back: the copy is the caller's, made holding nothing.
    pub fn move_dir_start(&self, dir: &Path, dest_dir: &Path) -> Result<(PathBuf, bool), String> {
        let _one_at_a_time = moves_lock();
        let name = dir.file_name().ok_or("folder has no name")?.to_string_lossy().into_owned();
        let mut target = dest_dir.join(&name);
        let mut n = 1;
        while self.exists_any(&target) || self.subdirs(dest_dir).iter().any(|d| d == &target) {
            target = dest_dir.join(format!("{name} ({n})"));
            n += 1;
        }
        if !dir.is_dir() {
            return Ok((target, false));
        }
        fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
        crate::albums::rename_or_take(dir, &target).map(|copy| (target, copy))
    }

    /// A whole folder moved, its last step: what the vault holds of it follows it.
    pub fn move_dir_end(&mut self, dir: &Path, target: &Path) -> Result<(), String> {
        if let (Some(from), Some(to)) = (self.rel(dir), self.rel(target))
            && let Some(v) = self.vault.as_deref_mut()
        {
            v.rename_prefix(&from, &to)?;
        }
        Ok(())
    }

    /// Rename a folder in place (disk part and vault part). A new name differing only in letter case
    /// is the same folder on a drive that doesn't tell case apart, not another one in the way. A name
    /// taken on the drive or in the vault is refused: the two folders would quietly become one.
    pub fn rename_dir(&mut self, from: &Path, to: &Path) -> Result<(), String> {
        let _one_at_a_time = moves_lock();
        if from != to && ((to.exists() && !same_entry(from, to)) || self.taken_in_vault(to)) {
            return Err(format!("{} already exists", to.display()));
        }
        if from.is_dir() {
            fs::rename(from, to).map_err(|e| format!("rename {}: {e}", from.display()))?;
        }
        if let (Some(f), Some(t)) = (self.rel(from), self.rel(to))
            && let Some(v) = self.vault.as_deref_mut() {
                v.rename_prefix(&f, &t)?;
            }
        Ok(())
    }

    /// Whether a name is taken in the vault: a file there by that name, or a folder with files in it.
    fn taken_in_vault(&self, p: &Path) -> bool {
        let (Some(v), Some(rel)) = (self.vault.as_deref(), self.rel(p)) else { return false };
        let prefix = format!("{rel}/");
        v.entry_by_rel(&rel).is_some() || v.entries_under(&prefix).next().is_some()
    }

    /// A file's size and modified time (ms), on disk or in the vault.
    pub fn stat(&self, p: &Path) -> Option<(u64, u64)> {
        if let Some(e) = self.vault.as_deref().and_then(|v| v.entry_by_rel(&self.rel(p)?)) {
            return Some((e.size, e.mtime));
        }
        let m = fs::metadata(p).ok()?;
        let modified = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
        Some((m.len(), modified))
    }

    /// Whole file contents (decrypted when needed).
    pub fn read_all(&self, p: &Path) -> Result<Vec<u8>, String> {
        if let Some(id) = self.vault_id(p) {
            return self.vault.as_deref().unwrap().read_all(&id);
        }
        fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))
    }

    pub fn fingerprint(&self, p: &Path) -> Result<String, String> {
        let (size, read_at) = self.reader(p)?;
        crate::dupes::fingerprint_with(size, read_at)
    }

    /// Whether two files hold the same bytes, every one of them compared (decrypted when needed).
    pub fn same_bytes(&self, a: &Path, b: &Path) -> Result<bool, String> {
        crate::dupes::same_bytes_with(self.reader(a)?, self.reader(b)?)
    }

    /// A file's size, and a way to read it at any offset (decrypted when needed).
    pub(crate) fn reader(&self, p: &Path) -> Result<Reader<'_>, String> {
        if let Some(id) = self.vault_id(p) {
            let v = self.vault.as_deref().unwrap();
            let size = v.entry_by_id(&id).map(|e| e.size).unwrap_or(0);
            return Ok((
                size,
                Box::new(move |off, buf: &mut [u8]| {
                    let bytes = v.read_range(&id, off, off + buf.len() as u64)?;
                    buf[..bytes.len()].copy_from_slice(&bytes);
                    Ok(bytes.len())
                }),
            ));
        }
        crate::dupes::file_reader(p)
    }

    /// A library with a vault that isn't open here: nothing of it is written in the clear beside the
    /// vault (a save still waiting as it was locked, a job still running, the tag index in memory), and
    /// nothing read there is taken for the library's (what is in the clear there is not what it holds).
    pub fn not_beside_a_locked_vault(&self) -> Result<(), String> {
        if self.vault.is_none() && crate::vault::exists(&self.root) {
            return Err(LOCKED.into());
        }
        Ok(())
    }

    /// Small JSON documents (library, history, cache): encrypted inside the
    /// vault when one is open, plain dotfiles otherwise.
    pub fn load_meta(&self, name: &str) -> Result<Option<String>, String> {
        if let Some(v) = self.vault.as_deref() {
            return Ok(v.read_meta(name)?.map(|b| String::from_utf8_lossy(&b).into_owned()));
        }
        self.not_beside_a_locked_vault()?;
        let p = self.root.join(format!(".quire.{name}.json"));
        if !p.exists() {
            return Ok(None);
        }
        fs::read_to_string(&p).map(Some).map_err(|e| e.to_string())
    }

    /// A metadata document that won't read, set aside as `<name>.broken` (the latest such; an older
    /// one goes), so a fresh one can start and the reader keeps what was there: JSON or bytes; a log
    /// as `<name>.broken.log`.
    pub fn set_aside_meta(&mut self, name: &str) {
        if let Some(v) = self.vault.as_deref_mut() {
            v.set_aside_meta(name);
            return;
        }
        for (from, to) in [("json", "broken"), ("bin", "broken"), ("log", "broken.log")] {
            let p = self.root.join(format!(".quire.{name}.{from}"));
            if p.is_file() {
                let _ = fs::rename(&p, self.root.join(format!(".quire.{name}.{to}")));
            }
        }
    }

    /// A document written, once the library is still the one this copy of the app opened (see
    /// `session_check`).
    pub fn save_meta(&self, name: &str, text: &str) -> Result<(), String> {
        self.session_ok()?;
        self.put_meta(name, text)
    }

    fn put_meta(&self, name: &str, text: &str) -> Result<(), String> {
        if let Some(v) = self.vault.as_deref() {
            return v.write_meta(name, text.as_bytes());
        }
        self.not_beside_a_locked_vault()?;
        write_atomic(&self.root.join(format!(".quire.{name}.json")), text.as_bytes())
    }

    /// Larger binary documents (the tag index's vectors): like `save_meta`, as `.quire.{name}.bin`.
    pub fn load_meta_bytes(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        if let Some(v) = self.vault.as_deref() {
            return v.read_meta(name);
        }
        self.not_beside_a_locked_vault()?;
        match fs::read(self.root.join(format!(".quire.{name}.bin"))) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn save_meta_bytes(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        self.session_ok()?;
        if let Some(v) = self.vault.as_deref() {
            return v.write_meta(name, bytes);
        }
        self.not_beside_a_locked_vault()?;
        write_atomic(&self.root.join(format!(".quire.{name}.bin")), bytes)
    }

    /// A record added to the end of a metadata log (`.quire.{name}.log`; in a vault, each record
    /// encrypted on its own): cheap to write after every change, read back whole. A record cut short
    /// by a crash is left out.
    pub fn append_meta_record(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        use std::io::Write;
        if let Some(v) = self.vault.as_deref() {
            return v.append_meta_record(name, bytes);
        }
        self.not_beside_a_locked_vault()?;
        let mut f = fs::OpenOptions::new().create(true).append(true).open(self.root.join(format!(".quire.{name}.log"))).map_err(|e| e.to_string())?;
        let mut record = (bytes.len() as u32).to_le_bytes().to_vec();
        record.extend_from_slice(bytes);
        f.write_all(&record).map_err(|e| e.to_string())
    }

    pub fn load_meta_records(&self, name: &str) -> Result<Vec<Vec<u8>>, String> {
        if let Some(v) = self.vault.as_deref() {
            return v.read_meta_records(name);
        }
        self.not_beside_a_locked_vault()?;
        match fs::read(self.root.join(format!(".quire.{name}.log"))) {
            Ok(b) => Ok(records(&b).into_iter().map(<[u8]>::to_vec).collect()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    /// A metadata log whose last record was cut short (the write was interrupted) cut back to its
    /// whole records: a record added after the stump would never be read.
    pub fn mend_meta_log(&self, name: &str) -> Result<(), String> {
        if let Some(v) = self.vault.as_deref() {
            return v.mend_meta_log(name);
        }
        self.not_beside_a_locked_vault()?;
        mend_log(&self.root.join(format!(".quire.{name}.log")))
    }

    /// A metadata document gone, JSON, binary or log.
    pub fn remove_meta(&self, name: &str) -> Result<(), String> {
        if let Some(v) = self.vault.as_deref() {
            return v.remove_meta(name);
        }
        for p in [self.root.join(format!(".quire.{name}.json")), self.root.join(format!(".quire.{name}.bin")), self.root.join(format!(".quire.{name}.log"))] {
            match fs::remove_file(&p) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
                _ => {}
            }
        }
        Ok(())
    }

    /// Scrapbook's pictures (rendered covers, stickers): in `.quire.scrapbook/` next to the
    /// library (hidden, so never taken for media), or encrypted in an open vault.
    fn blobs_dir(&self) -> PathBuf {
        self.root.join(".quire.scrapbook")
    }

    pub fn load_blob(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        if let Some(v) = self.vault.as_deref() {
            return v.read_blob(name);
        }
        self.not_beside_a_locked_vault()?;
        match fs::read(self.blobs_dir().join(name)) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn save_blob(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        if let Some(v) = self.vault.as_deref() {
            return v.write_blob(name, bytes);
        }
        self.not_beside_a_locked_vault()?;
        fs::create_dir_all(self.blobs_dir()).map_err(|e| e.to_string())?;
        write_atomic(&self.blobs_dir().join(name), bytes)
    }

    pub fn remove_blob(&self, name: &str) -> Result<(), String> {
        if let Some(v) = self.vault.as_deref() {
            return v.remove_blob(name);
        }
        match fs::remove_file(self.blobs_dir().join(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

/// A vault entry's path that is under a hidden folder, or is a hidden file.
/// What keeps a folder in a vault: an empty hidden file in it (folders there exist through their files).
pub const KEEP: &str = ".keep";

fn hidden(rel: &str) -> bool {
    rel.split('/').any(|s| s.starts_with('.'))
}

/// Plain files outside the vault that could still be encrypted: the media, and the originals kept
/// for Revert (hidden, so a walk leaves them out).
pub fn plaintext_files(root: &Path) -> Vec<FileRef> {
    let mut out = media::walk_files(root, &[]);
    out.extend(media::walk_files(&root.join(crate::versions::KEPT_DIR), &[]));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_secret_is_for_this_user_alone_from_the_start() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("quire-private-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("github-sign-in.json");
        // One an earlier build left readable by everyone: replaced, not widened again.
        fs::write(&p, b"old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
        write_private(&p, b"token").unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"token");
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        write_private(&dir.join("new.key"), b"key").unwrap();
        assert_eq!(fs::metadata(dir.join("new.key")).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2, "no temp file left");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_vaults_folders_are_kept_in_it_not_on_the_drive() {
        let root = std::env::temp_dir().join(format!("ms-vaultdirs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Old bucket/2026")).unwrap();
        // A folder with a file in it, even a hidden one deep down, is not an empty folder.
        fs::create_dir_all(root.join("Kept/.cache/deep")).unwrap();
        fs::write(root.join("Kept/.cache/deep/x"), b"x").unwrap();
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        let mut ctx = Ctx::new(&root, Some(&mut v));
        // A new bucket: in the vault, shown, nothing of it (its name) on the drive.
        ctx.make_dir(&root.join("Private trip")).unwrap();
        assert!(!root.join("Private trip").exists());
        assert!(ctx.subdirs(&root).contains(&root.join("Private trip")));
        assert!(ctx.list_files(&root, &[]).is_empty());
        // One an earlier version made on the drive: moved in.
        assert_eq!(ctx.keep_empty_dirs().unwrap(), 1);
        assert!(!root.join("Old bucket").exists());
        assert!(root.join("Kept/.cache/deep/x").is_file());
        assert!(ctx.subdirs(&root.join("Old bucket")).contains(&root.join("Old bucket/2026")));
        // Deleted: gone from the vault too.
        ctx.forget_dir(&root.join("Private trip")).unwrap();
        assert!(!ctx.subdirs(&root).contains(&root.join("Private trip")));
        let names: Vec<u8> = walk(&root).iter().flat_map(|p| p.to_string_lossy().into_owned().into_bytes()).collect();
        assert!(!String::from_utf8_lossy(&names).contains("trip") && !String::from_utf8_lossy(&names).contains("bucket"));
        // A second look finds nothing more to move.
        assert_eq!(ctx.keep_empty_dirs().unwrap(), 0);
        drop(ctx);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_folder_outside_the_library_shows_nothing_of_its_vault() {
        let base = std::env::temp_dir().join(format!("ms-outside-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (root, target) = (base.join("lib"), base.join("Elsewhere"));
        fs::create_dir_all(root.join("Trip")).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(root.join("Trip/a.jpg"), b"aaaa").unwrap();
        fs::write(target.join("b.jpg"), b"bb").unwrap();
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        v.add_file(&root.join("Trip/a.jpg"), "Trip/a.jpg").unwrap();
        fs::remove_file(root.join("Trip/a.jpg")).unwrap();
        let ctx = Ctx::new(&root, Some(&mut v));
        // Only what is on the drive there: not the vault's files and folders again.
        assert_eq!(ctx.list_files(&target, &[]).into_iter().map(|f| f.path).collect::<Vec<_>>(), vec![target.join("b.jpg")]);
        assert!(ctx.subdirs(&target).is_empty());
        assert_eq!(ctx.scan(&target, &[]).len(), 1);
        // The library's own folder still has them.
        assert_eq!(ctx.list_files(&root, &[]).len(), 1);
        assert_eq!(ctx.subdirs(&root), vec![root.join("Trip")]);
        drop(ctx);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn an_encrypted_picture_sorted_outside_the_library_comes_out_plain_and_goes_back_in_sealed() {
        let base = std::env::temp_dir().join(format!("ms-sort-outside-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (root, target) = (base.join("lib"), base.join("Elsewhere"));
        fs::create_dir_all(root.join("DCIM")).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(root.join("DCIM/a.jpg"), b"jpeg of a").unwrap();
        fs::write(root.join("DCIM/a.cr2"), b"raw of a").unwrap();
        let when = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::File::options().write(true).open(root.join("DCIM/a.jpg")).unwrap().set_modified(when).unwrap();
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        for f in ["DCIM/a.jpg", "DCIM/a.cr2"] {
            v.add_file(&root.join(f), f).unwrap();
            fs::remove_file(root.join(f)).unwrap();
        }
        let mut ctx = Ctx::new(&root, Some(&mut v));
        let pair = [root.join("DCIM/a.jpg"), root.join("DCIM/a.cr2")];
        // Out: plain files there, with their own time, and gone from the vault.
        let out = ctx.move_group(&pair, &target).unwrap();
        assert_eq!(out, [target.join("a.jpg"), target.join("a.cr2")]);
        assert_eq!(fs::read(target.join("a.jpg")).unwrap(), b"jpeg of a");
        assert_eq!(fs::read(target.join("a.cr2")).unwrap(), b"raw of a");
        assert_eq!(fs::metadata(target.join("a.jpg")).unwrap().modified().unwrap(), when);
        assert!(ctx.vault.as_deref().unwrap().entries().is_empty());
        assert!(fs::read_dir(&target).unwrap().count() == 2, "no part file left");
        // Back in (an Undo): sealed again, nothing of it in the clear in the library or left outside.
        assert_eq!(ctx.move_group(&out, &root.join("DCIM")).unwrap(), pair);
        assert!(ctx.vault_id(&pair[0]).is_some() && ctx.vault_id(&pair[1]).is_some());
        assert_eq!(ctx.read_all(&pair[0]).unwrap(), b"jpeg of a");
        assert!(!pair[0].exists() && !pair[1].exists() && fs::read_dir(&target).unwrap().count() == 0);
        drop(ctx);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_folder_is_not_renamed_onto_one_the_vault_has() {
        let root = std::env::temp_dir().join(format!("ms-renamevault-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("A")).unwrap();
        fs::create_dir_all(root.join("B")).unwrap();
        fs::write(root.join("A/a.jpg"), b"a").unwrap();
        fs::write(root.join("B/b.jpg"), b"b").unwrap();
        fs::create_dir_all(root.join("Plain")).unwrap();
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        for (f, rel) in [("A/a.jpg", "A/a.jpg"), ("B/b.jpg", "B/b.jpg")] {
            v.add_file(&root.join(f), rel).unwrap();
        }
        fs::remove_dir_all(root.join("A")).unwrap();
        fs::remove_dir_all(root.join("B")).unwrap();
        let mut ctx = Ctx::new(&root, Some(&mut v));
        // Encrypted onto encrypted, and encrypted onto a plain folder on the drive: refused, nothing moved.
        assert!(ctx.rename_dir(&root.join("A"), &root.join("B")).is_err());
        assert!(ctx.rename_dir(&root.join("A"), &root.join("Plain")).is_err());
        assert!(ctx.vault_id(&root.join("A/a.jpg")).is_some());
        // Onto a free name, and back by letter case only: fine.
        ctx.rename_dir(&root.join("A"), &root.join("C")).unwrap();
        ctx.rename_dir(&root.join("C"), &root.join("c")).unwrap();
        assert!(ctx.vault_id(&root.join("c/a.jpg")).is_some());
        // Album names put right the same way skip one the vault has.
        let plan = [crate::albums::Rename { from: root.join("c").to_string_lossy().into_owned(), to: root.join("B").to_string_lossy().into_owned(), from_key: "c".into(), to_key: "B".into() }];
        assert!(crate::albums::rename_apply(&mut ctx, &plan).is_empty());
        assert!(ctx.vault_id(&root.join("c/a.jpg")).is_some() && ctx.vault_id(&root.join("B/b.jpg")).is_some());
        drop(ctx);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn binary_metadata_kept_hidden_or_encrypted_and_removed() {
        let root = std::env::temp_dir().join(format!("ms-metabin-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let plain = Ctx::new(&root, None);
        plain.save_meta_bytes("tagvectors", &[0, 159, 255]).unwrap();
        plain.save_meta("tagindex", "{}").unwrap();
        assert_eq!(plain.load_meta_bytes("tagvectors").unwrap().as_deref(), Some(&[0u8, 159, 255][..]));
        assert!(root.join(".quire.tagvectors.bin").is_file());
        plain.remove_meta("tagvectors").unwrap();
        plain.remove_meta("tagindex").unwrap();
        plain.remove_meta("tagindex").unwrap(); // gone already: fine
        assert_eq!(plain.load_meta_bytes("tagvectors").unwrap(), None);
        assert_eq!(plain.load_meta("tagindex").unwrap(), None);
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        let ctx = Ctx::new(&root, Some(&mut v));
        ctx.save_meta_bytes("tagvectors", b"MSV3 vectors").unwrap();
        assert_eq!(ctx.load_meta_bytes("tagvectors").unwrap().as_deref(), Some(&b"MSV3 vectors"[..]));
        let on_disk: Vec<u8> = walk(&root).iter().flat_map(|p| fs::read(p).unwrap_or_default()).collect();
        assert!(!on_disk.windows(4).any(|w| w == b"MSV3"));
        ctx.remove_meta("tagvectors").unwrap();
        assert_eq!(ctx.load_meta_bytes("tagvectors").unwrap(), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn logs_take_records_and_leave_out_one_cut_short() {
        let root = std::env::temp_dir().join(format!("ms-metalog-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let plain = Ctx::new(&root, None);
        plain.append_meta_record("tagjournal.3", b"one").unwrap();
        plain.append_meta_record("tagjournal.3", b"two").unwrap();
        // A crash in the middle of a third.
        let mut f = fs::OpenOptions::new().append(true).open(root.join(".quire.tagjournal.3.log")).unwrap();
        std::io::Write::write_all(&mut f, &[9, 0, 0, 0, b'x']).unwrap();
        assert_eq!(plain.load_meta_records("tagjournal.3").unwrap(), vec![b"one".to_vec(), b"two".to_vec()]);
        // The stump cut off before anything is added: what comes after it is read as it was written
        // (added straight after the stump, it would be taken for the rest of that record).
        plain.mend_meta_log("tagjournal.3").unwrap();
        assert_eq!(fs::read(root.join(".quire.tagjournal.3.log")).unwrap().len(), 2 * (4 + 3));
        plain.append_meta_record("tagjournal.3", b"three").unwrap();
        assert_eq!(plain.load_meta_records("tagjournal.3").unwrap(), vec![b"one".to_vec(), b"two".to_vec(), b"three".to_vec()]);
        // Whole, or not there at all: left as it is.
        plain.mend_meta_log("tagjournal.3").unwrap();
        assert_eq!(plain.load_meta_records("tagjournal.3").unwrap().len(), 3);
        plain.mend_meta_log("nothing-there").unwrap();
        plain.remove_meta("tagjournal.3").unwrap();
        assert!(plain.load_meta_records("tagjournal.3").unwrap().is_empty());
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        let ctx = Ctx::new(&root, Some(&mut v));
        ctx.append_meta_record("tagjournal.3", b"secret one").unwrap();
        ctx.append_meta_record("tagjournal.3", b"secret two").unwrap();
        assert_eq!(ctx.load_meta_records("tagjournal.3").unwrap(), vec![b"secret one".to_vec(), b"secret two".to_vec()]);
        let on_disk: Vec<u8> = walk(&root).iter().flat_map(|p| fs::read(p).unwrap_or_default()).collect();
        assert!(!on_disk.windows(6).any(|w| w == b"secret"));
        ctx.remove_meta("tagjournal.3").unwrap();
        assert!(ctx.load_meta_records("tagjournal.3").unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir).into_iter().flatten().flatten().flat_map(|e| if e.path().is_dir() { walk(&e.path()) } else { vec![e.path()] }).collect()
    }

    #[test]
    fn scrapbook_pictures_kept_hidden_or_encrypted() {
        let root = std::env::temp_dir().join(format!("ms-blobs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        // Plain: in a hidden folder next to the library, so a scan never takes a cover for a photo.
        let plain = Ctx::new(&root, None);
        plain.save_blob("cover-a1.jpg", b"jpeg bytes").unwrap();
        assert_eq!(plain.load_blob("cover-a1.jpg").unwrap().as_deref(), Some(&b"jpeg bytes"[..]));
        assert!(root.join(".quire.scrapbook/cover-a1.jpg").is_file());
        assert!(plain.scan(&root, &[]).is_empty());
        plain.remove_blob("cover-a1.jpg").unwrap();
        plain.remove_blob("cover-a1.jpg").unwrap(); // gone already: fine
        assert_eq!(plain.load_blob("cover-a1.jpg").unwrap(), None);
        // In a vault: encrypted, nothing readable on disk.
        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        let sealed = Ctx::new(&root, Some(&mut v));
        sealed.save_blob("sticker-b2.png", b"png bytes of a sticker").unwrap();
        assert_eq!(sealed.load_blob("sticker-b2.png").unwrap().as_deref(), Some(&b"png bytes of a sticker"[..]));
        let on_disk: Vec<u8> = walkdir::WalkDir::new(&root).into_iter().filter_map(Result::ok).filter(|e| e.file_type().is_file()).flat_map(|e| fs::read(e.path()).unwrap()).collect();
        assert!(!on_disk.windows(b"png bytes of a sticker".len()).any(|w| w == b"png bytes of a sticker"));
        sealed.remove_blob("sticker-b2.png").unwrap();
        assert_eq!(sealed.load_blob("sticker-b2.png").unwrap(), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mixed_plain_and_vault_scan_move_trash() {
        let root = std::env::temp_dir().join(format!("ms-fsx-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("DCIM")).unwrap();
        fs::write(root.join("DCIM/a.jpg"), b"aaaa").unwrap();
        fs::write(root.join("DCIM/a.cr2"), b"rawraw").unwrap();
        fs::write(root.join("DCIM/b.jpg"), b"bb").unwrap();

        let mut v = Vault::create(&root, "passphrase-123").unwrap();
        // Encrypt a.jpg + a.cr2, leave b.jpg plain.
        v.add_file(&root.join("DCIM/a.jpg"), "DCIM/a.jpg").unwrap();
        v.add_file(&root.join("DCIM/a.cr2"), "DCIM/a.cr2").unwrap();
        fs::remove_file(root.join("DCIM/a.jpg")).unwrap();
        fs::remove_file(root.join("DCIM/a.cr2")).unwrap();

        let mut ctx = Ctx::new(&root, Some(&mut v));
        let items = ctx.scan(&root, &[]);
        let mut names: Vec<_> = items.iter().map(|i| i.name.clone()).collect();
        names.sort();
        assert_eq!(names, vec!["a", "b"]);
        let a = items.iter().find(|i| i.name == "a").unwrap();
        assert!(a.vault_id.is_some() && a.has_raw && a.files.len() == 2);
        let b = items.iter().find(|i| i.name == "b").unwrap();
        assert!(b.vault_id.is_none());

        // Reading goes through the vault for a, through disk for b.
        assert_eq!(ctx.read_all(Path::new(&a.primary)).unwrap(), b"aaaa");
        assert_eq!(ctx.read_all(Path::new(&b.primary)).unwrap(), b"bb");
        assert_eq!(ctx.fingerprint(Path::new(&a.primary)).unwrap(), crate::dupes::fingerprint_with(4, |_, buf| { buf[..4].copy_from_slice(b"aaaa"); Ok(4) }).unwrap());
        // Compared byte for byte, decrypted: a vault file and a plain one alike, and not.
        fs::write(root.join("DCIM/copy.jpg"), b"aaaa").unwrap();
        fs::write(root.join("DCIM/other.jpg"), b"aaab").unwrap();
        assert!(ctx.same_bytes(Path::new(&a.primary), &root.join("DCIM/copy.jpg")).unwrap());
        assert!(!ctx.same_bytes(Path::new(&a.primary), &root.join("DCIM/other.jpg")).unwrap());
        assert!(!ctx.same_bytes(Path::new(&a.primary), Path::new(&b.primary)).unwrap(), "another size");
        assert!(ctx.same_bytes(Path::new(&a.primary), &root.join("DCIM/none.jpg")).is_err());
        fs::remove_file(root.join("DCIM/copy.jpg")).unwrap();
        fs::remove_file(root.join("DCIM/other.jpg")).unwrap();

        // Move the encrypted pair into Keep: index renames, nothing appears on disk.
        let moved = ctx.move_group(&a.files.iter().map(PathBuf::from).collect::<Vec<_>>(), &root.join("Keep")).unwrap();
        assert_eq!(moved[1], root.join("Keep/a.jpg"));
        assert!(!root.join("Keep/a.jpg").exists());
        assert!(ctx.vault_id(&root.join("Keep/a.jpg")).is_some());
        assert!(ctx.vault_id(&root.join("DCIM/a.jpg")).is_none());
        assert_eq!(ctx.subdirs(&root), vec![root.join("DCIM"), root.join("Keep")]);

        // Plain file moves on disk; a collision with a vault name gets a suffix.
        fs::write(root.join("DCIM/a.jpg"), b"new a").unwrap();
        let moved2 = ctx.move_group(&[root.join("DCIM/a.jpg")], &root.join("Keep")).unwrap();
        assert_eq!(moved2[0], root.join("Keep/a (1).jpg"));
        assert!(root.join("Keep/a (1).jpg").exists());

        // Trash = move into _deleted, then remove for good.
        let t = ctx.move_group(&[root.join("Keep/a.jpg")], &root.join("_deleted")).unwrap();
        assert!(ctx.vault_id(&t[0]).is_some());
        ctx.remove(&t[0]).unwrap();
        assert!(ctx.vault_id(&t[0]).is_none());

        // Metadata is encrypted while the vault is open.
        ctx.save_meta("history", "{\"viewed\":{}}").unwrap();
        assert!(root.join(".vault/meta/history.enc").exists());
        assert!(!root.join(".quire.history.json").exists());
        assert_eq!(ctx.load_meta("history").unwrap().unwrap(), "{\"viewed\":{}}");
        let _ = fs::remove_dir_all(&root);
    }
}

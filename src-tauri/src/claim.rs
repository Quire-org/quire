//! One copy of the app per library: the claim a copy holds on the library it has open, what it says
//! about the copy holding one, and opening and closing a library around it.

use crate::faces::{let_go_of, save_faces};
use crate::tagging::flush_tag_index;
use crate::{assets, blocking, data_dir, engine, formerly, fsx, libdocs, listing, with_ctx, VaultState};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/* ---------------- one copy of the app per library ---------------- */

/// The library this copy of the app has open, held by a lock on a file of its own in the app's data
/// folder. A second copy of the app (a dev build beside the released one: they share that folder)
/// can't open the same library meanwhile. Each copy keeps the vault's index, the history and pending
/// saves in memory, and the one writing last would undo the other's changes. The lock goes when the
/// library closes, or with the app however it quits; one stuck quitting is taken over (see `take_claim`).
#[derive(Default)]
pub(crate) struct Claim(pub(crate) Mutex<Option<Held>>);

/// A library held: its lock file's name (the same library however its path is written) and the lock.
pub(crate) struct Held {
    name: String,
    _lock: fs::File,
}

/// Who holds a library, as the note beside its lock file says: written by the copy that took it. Not
/// in the lock file itself, which Windows lets no one else read while it is locked.
struct Holder {
    pid: u32,
    dev: bool,
    since: u64,
}

impl Holder {
    fn now() -> Self {
        let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        Holder { pid: std::process::id(), dev: cfg!(debug_assertions), since }
    }
    fn write(&self, note: &Path) {
        let _ = fs::write(note, format!("{}\n{}\n{}\n", self.pid, if self.dev { "dev" } else { "release" }, self.since));
    }
    fn read(note: &Path) -> Option<Self> {
        let text = fs::read_to_string(note).ok()?;
        let mut lines = text.lines();
        Some(Holder { pid: lines.next()?.parse().ok()?, dev: lines.next()? == "dev", since: lines.next()?.parse().ok()? })
    }
    /// Whether the holder can still write: running, not gone and not stuck quitting. macOS shows a
    /// process that can't finish quitting (waiting on a drive that stopped answering, say) as E, and
    /// one that has finished as Z; neither runs any of its own code again.
    fn running(&self) -> bool {
        #[cfg(unix)]
        {
            if self.pid == std::process::id() {
                return true;
            }
            // SAFETY: kill(2) with signal 0 sends nothing; it only asks whether the process is there.
            if unsafe { libc::kill(self.pid as libc::pid_t, 0) } != 0 {
                return std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
            }
            match crate::ops::command("ps").args(["-o", "stat=", "-p", &self.pid.to_string()]).output() {
                Ok(o) => {
                    let stat = String::from_utf8_lossy(&o.stdout);
                    let stat = stat.trim();
                    !(stat.is_empty() || stat.contains('E') || stat.contains('Z'))
                }
                Err(_) => true,
            }
        }
        #[cfg(not(unix))]
        true
    }
    /// The refusal, naming the copy that has the library open.
    fn refusal(&self) -> String {
        let now = Holder::now().since;
        let mins = now.saturating_sub(self.since) / 60_000;
        let time = match mins {
            0 => "a moment".to_string(),
            1..=59 => format!("{mins} minute{}", if mins == 1 { "" } else { "s" }),
            _ => format!("{} hour{}", mins / 60, if mins / 60 == 1 { "" } else { "s" }),
        };
        let which = if self.dev { "a dev build" } else { "the released app" };
        format!("This library is open in another copy of Quire ({which}, for {time}). Close it there first: two copies writing to one library would undo each other's changes. If that copy doesn't respond, force quit it in Activity Monitor (process {}).", self.pid)
    }
}

/// Take the claim on `root` (its lock file in `dir`), giving up the one held before only once the new
/// one is held. A copy holding it that has gone or is stuck quitting can't write any more: its lock
/// file is replaced by a new one, so the library opens here and stays guarded. A drive or system that
/// can't lock files doesn't stop a library opening.
pub(crate) fn take_claim(held: &mut Option<Held>, root: &Path, dir: &Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    // Named by a hash of the path, so the path itself shows nowhere; the path as written, tidied
    // (`a/./b/` is `a/b`) without asking the library's drive, which may not be answering.
    let mut plain = PathBuf::new();
    for c in root.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                plain.pop();
            }
            c => plain.push(c.as_os_str()),
        }
    }
    let name = hex::encode(&Sha256::digest(plain.to_string_lossy().as_bytes())[..16]);
    if held.as_ref().is_some_and(|h| h.name == name) {
        return Ok(());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{name}.lock"));
    let note = dir.join(format!("{name}.holder"));
    let open = || fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(&path).map_err(|e| e.to_string());
    let mut f = open()?;
    match f.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => {
            let holder = Holder::read(&note);
            match holder {
                Some(h) if !h.running() => {
                    // Replaced only while it is still the file found locked (another copy taking it
                    // over at the same moment has made a new one).
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        let same = fs::metadata(&path).ok().zip(f.metadata().ok()).is_some_and(|(a, b)| a.ino() == b.ino());
                        if same {
                            let _ = fs::remove_file(&path);
                        }
                    }
                    f = open()?;
                    if let Err(e) = f.try_lock() {
                        return Err(match (e, Holder::read(&note)) {
                            (fs::TryLockError::WouldBlock, Some(h)) => h.refusal(),
                            _ => "This library was just opened by another copy of Quire: close it there first.".into(),
                        });
                    }
                }
                Some(h) => return Err(h.refusal()),
                None => return Err("This library is open in another copy of Quire. Close it there first: two copies writing to one library would undo each other's changes.".into()),
            }
        }
        Err(fs::TryLockError::Error(e)) => eprintln!("[claim] can't lock {}: {e}", dir.display()),
    }
    Holder::now().write(&note);
    *held = Some(Held { name, _lock: f });
    Ok(())
}

#[tauri::command]
pub(crate) async fn library_claim(app: tauri::AppHandle, root: String) -> Result<(), String> {
    let dir = data_dir().ok_or("the app's data folder isn't known yet")?.join("open-libraries");
    blocking(move || {
        let root = PathBuf::from(root);
        take_claim(&mut app.state::<Claim>().0.lock().unwrap_or_else(|p| p.into_inner()), &root, &dir)?;
        // Its pictures may be shown in the window (`assets`).
        assets::let_in(&assets::for_root(&root));
        // Its folders read afresh, and watched again (even when it was open before).
        listing::opened(&root);
        // What a save cut short left of itself goes, and this copy of the app leaves its mark on the
        // library (in its vault once that is open: see `vault_opened`).
        libdocs::sweep_stale_saves(&root);
        let vs = app.state::<VaultState>().share();
        if let Err(e) = with_ctx(&vs, &root, |ctx| ctx.session_begin()) {
            eprintln!("[session] {e}");
        }
        Ok(())
    })
    .await
}

/// A library's files on its drive, from when the app was Media Sorter, get Quire's names (see
/// `formerly`), before anything of it is read; a models setting pointing into the folder that moved
/// follows it.
#[tauri::command]
pub(crate) async fn library_adopt_names(app: tauri::AppHandle, root: String) -> Result<formerly::Renamed, String> {
    blocking(move || {
        let out = formerly::rename_library_files(Path::new(&root))?;
        if let Some((from, to)) = &out.models
            && let Some(store) = engine::store_info(&app)?.path
            && let Ok(rest) = Path::new(&store).strip_prefix(from)
        {
            engine::set_store(&app, &app.state::<engine::EngineState>(), Some(to.join(rest).to_string_lossy().into_owned()))?;
        }
        Ok(out)
    })
    .await
}

/// The library closed: what is kept of it in memory is written and let go of, its mark is no longer
/// looked for, and another copy of the app may open it.
#[tauri::command]
pub(crate) async fn library_release(app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || {
        let vs = app.state::<VaultState>().share();
        if let Err(e) = flush_tag_index(&vs, true).and_then(|_| save_faces(&vs, true)) {
            eprintln!("[release] {e}");
        }
        let_go_of(None);
        // Signed-in windows of its plugins' sites don't stay behind for the next library.
        crate::pluginweb::drop_sites(&app, None);
        fsx::session_end();
        *app.state::<Claim>().0.lock().unwrap_or_else(|p| p.into_inner()) = None;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod claim_tests {
    use super::*;

    fn dirs(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("ms-claim-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (lib, other, dir) = (base.join("Library"), base.join("Other"), base.join("data"));
        fs::create_dir_all(&lib).unwrap();
        fs::create_dir_all(&other).unwrap();
        (base, lib, other, dir)
    }

    #[test]
    fn a_second_copy_of_the_app_cant_open_the_same_library() {
        let (base, lib, other, dir) = dirs("two");
        let (mut first, mut second) = (None, None);
        take_claim(&mut first, &lib, &dir).unwrap();
        let lib_name = first.as_ref().unwrap().name.clone();
        // The same library with its path written another way is still this copy's own.
        take_claim(&mut first, &lib.join("."), &dir).unwrap();
        let refused = take_claim(&mut second, &lib, &dir).unwrap_err();
        assert!(refused.contains("another copy") && refused.contains(&format!("process {}", std::process::id())), "{refused}");
        assert!(refused.contains(if cfg!(debug_assertions) { "a dev build" } else { "the released app" }), "it says which copy: {refused}");
        assert!(second.is_none());
        take_claim(&mut second, &other, &dir).unwrap();
        // The first opens another library: the first one is free for the second copy.
        assert!(take_claim(&mut first, &other, &dir).is_err(), "taken by the second copy");
        assert_eq!(first.as_ref().map(|h| h.name.clone()), Some(lib_name), "a refused claim keeps the one held");
        first = None;
        take_claim(&mut second, &lib, &dir).unwrap();
        assert!(first.is_none());
        let _ = fs::remove_dir_all(&base);
    }

    // Windows lets a lock go with the process that held it, and no copy there is stuck quitting.
    #[cfg(unix)]
    #[test]
    fn a_copy_stuck_quitting_or_gone_doesnt_keep_the_library_shut() {
        let (base, lib, _, dir) = dirs("stuck");
        let mut stuck = None;
        take_claim(&mut stuck, &lib, &dir).unwrap();
        // That copy's lock is still held (as by a process that can't finish quitting), but its note
        // names a process that is no longer running.
        let name = &stuck.as_ref().unwrap().name;
        Holder { pid: 2_000_000_000, dev: false, since: 0 }.write(&dir.join(format!("{name}.holder")));
        let mut here = None;
        take_claim(&mut here, &lib, &dir).unwrap();
        // It is held again, by this copy: a third copy is still turned away.
        let refused = take_claim(&mut None, &lib, &dir).unwrap_err();
        assert!(refused.contains(&format!("process {}", std::process::id())), "{refused}");
        drop(stuck);
        let _ = fs::remove_dir_all(&base);
    }
}

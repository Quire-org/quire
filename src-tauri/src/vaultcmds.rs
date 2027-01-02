//! The vault's commands: its status, creating, unlocking (passphrase, recovery code, quick unlock)
//! and locking it, its keys, and its long jobs (encrypting the library, exporting, taking it apart,
//! moving its files into folders, binding its files to their names).

#[cfg(target_os = "ios")]
use crate::ios;
use crate::faces::{let_go_of, save_faces};
use crate::fsx::{self, Ctx};
use crate::jobs::{control, in_batches};
use crate::tagging::{flush_tag_index, tag_index_lock};
use crate::vault::{self, Vault};
use crate::unlocks::{self, By, What};
use crate::{blocking, drive, formerly, idle, jobctl, libdocs, library, media, ops, pdf, quick, thumbs, with_ctx, with_ctx_read, VS, VaultLock};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/* ---------------- vault ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultStatus {
    exists: bool,
    unlocked: bool,
    /// Open for what runs, and waiting for the passphrase (see `idle`).
    idle: bool,
    has_recovery: bool,
    /// Plain files outside the vault that could still be encrypted.
    plaintext_files: usize,
    plaintext_bytes: u64,
    encrypted_files: usize,
    /// Quick unlock: "touchid", "faceid", "hello" or "none" (see `quick::method`), and whether this
    /// folder is remembered here.
    quick_method: String,
    quick_remembered: bool,
    /// Whether the key remembered here may show it's the person's before the passphrase or recovery
    /// code changes (Touch ID or Face ID alone: see `quick::proves_owner`).
    quick_proves: bool,
    /// The drive's format as the system names it ("msdos" for FAT, "exfat", "apfs"…), when known.
    format: Option<String>,
    /// Encrypted files whose entry doesn't note its object's header yet (see `vault_mark`).
    unmarked: usize,
}

#[tauri::command]
pub(crate) async fn vault_status(vs: VS<'_>, root: String) -> Result<VaultStatus, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let exists = vault::exists(&root);
        let (unlocked, encrypted_files, unmarked) = {
            // Only read, and let go before the walk below: a large library's walk would otherwise
            // hold every other command that wants the vault.
            let guard = vs.read().unwrap_or_else(|p| p.into_inner());
            // Idle, it is locked to a page loaded since: nothing of it is said.
            let open = guard.as_ref().filter(|v| v.root == root && !idle::hidden(&root));
            // Not what only keeps an empty folder there.
            (open.is_some(), open.map(|v| v.entries().iter().filter(|e| e.rel.rsplit('/').next() != Some(fsx::KEEP)).count()).unwrap_or(0), open.map(Vault::unmarked).unwrap_or(0))
        };
        let plain = if exists { fsx::plaintext_files(&root) } else { vec![] };
        let quick_remembered = exists && quick::is_remembered(&root);
        Ok(VaultStatus {
            exists,
            unlocked,
            idle: idle::is(&root),
            has_recovery: exists && Vault::has_recovery(&root),
            plaintext_files: plain.len(),
            plaintext_bytes: plain.iter().map(|f| f.size).sum(),
            encrypted_files,
            quick_method: quick::method().to_string(),
            quick_remembered,
            quick_proves: quick_remembered && quick::proves_owner(),
            format: fsx::fs_kind(&root),
            unmarked,
        })
    })
    .await
}

/// The vault's long jobs running now, by library. Encrypt and Remove change what the vault holds
/// wholesale, and the move into folders renames its files: what may run beside what is in `start`.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum VaultJob {
    Encrypt,
    Remove,
    Shard,
}

static VAULT_JOBS: Mutex<Vec<(PathBuf, VaultJob)>> = Mutex::new(Vec::new());

fn vault_jobs() -> std::sync::MutexGuard<'static, Vec<(PathBuf, VaultJob)>> {
    VAULT_JOBS.lock().unwrap_or_else(|p| p.into_inner())
}

/// A vault job noted as running on its library until this is dropped, however the job ends.
pub(crate) struct VaultJobRunning(PathBuf, VaultJob);

impl Drop for VaultJobRunning {
    fn drop(&mut self) {
        let mut g = vault_jobs();
        if let Some(i) = g.iter().position(|(r, k)| *r == self.0 && *k == self.1) {
            g.remove(i);
        }
    }
}

impl VaultJob {
    fn doing(self) -> &'static str {
        match self {
            VaultJob::Encrypt => "Encrypting",
            VaultJob::Remove => "Taking the vault apart",
            VaultJob::Shard => "Moving the vault's files into folders",
        }
    }

    /// This job, noted as running on `root`; refused beside one it can't run with: taking the vault
    /// apart beside any other, the others beside that or beside another of their own kind.
    pub(crate) fn start(self, root: &Path) -> Result<VaultJobRunning, String> {
        let mut g = vault_jobs();
        if let Some((_, other)) = g.iter().find(|(r, k)| r == root && (self == VaultJob::Remove || *k == VaultJob::Remove || *k == self)) {
            return Err(format!("{} is still running: this can start once it has finished or been stopped in Activity.", other.doing()));
        }
        g.push((root.to_path_buf(), self));
        Ok(VaultJobRunning(root.to_path_buf(), self))
    }
}

/// Refused while Encrypt or Remove runs on `root`: a new recovery code or passphrase, taking the vault
/// apart, or opening it a second time (which sweeps away the objects Encrypt has not named yet) would
/// cut across them.
fn not_while_a_vault_job_runs(root: &Path, what: &str) -> Result<(), String> {
    match vault_jobs().iter().find(|(r, k)| r == root && matches!(k, VaultJob::Encrypt | VaultJob::Remove)) {
        Some((_, k)) => Err(format!("{} is still running: {what} once it has finished or been stopped in Activity.", k.doing())),
        None => Ok(()),
    }
}

/// The vault just opened for `root`: this copy of the app's mark left in it, or the one it left before
/// read back (see `fsx::session_check`). One that can't be written doesn't keep the vault shut.
fn vault_opened(vs: &VaultLock, root: &Path) {
    if let Err(e) = with_ctx(vs, root, |ctx| ctx.session_begin()) {
        eprintln!("[session] {e}");
    }
}

/// The vault at `root` just unlocked here, `by` what: in its log, and whether it was the recovery
/// code noted for the new passphrase that follows (see `Proof::Recovered`). The wrong tries made on
/// this device since its last unlock come back, to be said.
pub(crate) fn unlocked(vs: &VaultLock, root: &Path, by: By) -> u32 {
    let mut r = recovered();
    r.retain(|(p, _)| p != root);
    if by == By::Recovery {
        r.push((root.to_path_buf(), Instant::now()));
    }
    drop(r);
    vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root).map_or(0, |v| unlocks::record(v, What::Unlock, by))
}

/// What a wrong current passphrase is called when one is asked for to change something.
const CURRENT_WRONG: &str = "current passphrase is wrong";

/// An unlock or a proof that failed: a wrong passphrase or recovery code is counted on this device.
fn unlock_failed(root: &Path, e: String) -> String {
    if e == vault::WRONG_PASSPHRASE || e == vault::WRONG_CODE || e == CURRENT_WRONG {
        unlocks::wrong_try(root);
    }
    e
}

/// The vaults this run of the app opened with their recovery code, and when: for `RECOVERED_FOR`
/// after it, one new passphrase may follow without another proof (and nothing else), until the vault
/// locks. By vault, as tests open many at once.
static RECOVERED: Mutex<Vec<(PathBuf, Instant)>> = Mutex::new(Vec::new());

/// How long a recovery unlock stands in for a proof of the new passphrase that follows it.
const RECOVERED_FOR: Duration = Duration::from_secs(10 * 60);

fn recovered() -> std::sync::MutexGuard<'static, Vec<(PathBuf, Instant)>> {
    RECOVERED.lock().unwrap_or_else(|p| p.into_inner())
}

/// The recovery unlock of `root` forgotten: used, or the vault made, taken apart or locked.
fn forget_recovered(root: &Path) {
    recovered().retain(|(p, _)| p != root);
}

/// How the person shows the open vault is theirs before its passphrase or recovery code changes.
#[derive(Deserialize)]
#[serde(tag = "by", content = "secret", rename_all = "lowercase")]
pub(crate) enum Proof {
    Passphrase(String),
    Recovery(String),
    /// The key this device keeps for the vault, handed out after Touch ID or Face ID alone (see
    /// `quick::proves_owner`).
    Device,
    /// Opened with the recovery code just now (see `RECOVERED`): for a new passphrase only.
    Recovered,
}

/// `f` on the open vault once `proof` shows it is the person's, noted in its log as `what`. A device's
/// key is asked for first, with nothing of the vault held while its prompt is up.
fn after_proof<T>(vs: &VaultLock, proof: Proof, what: What, doing: &str, f: impl FnOnce(&Vault) -> Result<T, String>) -> Result<T, String> {
    let device_key = match proof {
        Proof::Device => {
            let root = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().map(|v| v.root.clone()).ok_or("vault is locked")?;
            not_while_a_vault_job_runs(&root, doing)?;
            Some((zeroize::Zeroizing::new(quick::key_for_proof(&root, &format!("{doing} of the media vault"))?), root))
        }
        _ => None,
    };
    let guard = vs.write().unwrap_or_else(|p| p.into_inner());
    let v = guard.as_ref().ok_or("vault is locked")?;
    not_while_a_vault_job_runs(&v.root, doing)?;
    let by = match proof {
        Proof::Passphrase(p) => {
            v.check_passphrase(&p, CURRENT_WRONG).map_err(|e| unlock_failed(&v.root, e))?;
            By::Passphrase
        }
        Proof::Recovery(code) => {
            v.check_recovery_code(&code, vault::WRONG_CODE).map_err(|e| unlock_failed(&v.root, e))?;
            By::Recovery
        }
        Proof::Device => match &device_key {
            Some((key, root)) if *root == v.root && v.is_key(key) => By::Device,
            _ => return Err("the key kept on this device doesn't open this vault".into()),
        },
        Proof::Recovered => {
            if what != What::Passphrase {
                return Err("show it's you with the passphrase or the recovery code".into());
            }
            match recovered().iter().find(|(p, _)| *p == v.root) {
                Some((_, at)) if at.elapsed() < RECOVERED_FOR => By::Recovery,
                Some(_) => return Err("the recovery code was used more than ten minutes ago: show it's you with it again".into()),
                None => return Err("unlock with the recovery code first".into()),
            }
        }
    };
    let out = f(v)?;
    unlocks::record(v, what, by);
    Ok(out)
}

/// An idle vault opened to the person again: `theirs` checks what they gave against the vault that is
/// open, which its running jobs go on using (opening it a second time would cut across them). False
/// when it isn't idle: it is unlocked as any other.
pub(crate) fn back_from_idle(vs: &VaultLock, root: &Path, theirs: impl FnOnce(&Vault) -> Result<(), String>) -> Result<bool, String> {
    if !idle::is(root) {
        // Another vault opened in its place would end what runs in the idle one.
        return if idle::any() { Err(idle::IS_IDLE.into()) } else { Ok(false) };
    }
    let guard = vs.read().unwrap_or_else(|p| p.into_inner());
    let open = guard.as_ref().filter(|v| v.root == root);
    if let Some(v) = open {
        theirs(v).map_err(|e| unlock_failed(root, e))?;
    }
    idle::end(root);
    Ok(open.is_some())
}

/// Create a vault and return its recovery code (shown once).
#[tauri::command]
pub(crate) async fn vault_create(vs: VS<'_>, root: String, passphrase: String) -> Result<String, String> {
    let vs = vs.share();
    // Deriving the key from the passphrase takes a moment on purpose, and the state files move in.
    blocking(move || {
        let root = PathBuf::from(root);
        let v = Vault::create(&root, &passphrase)?;
        forget_recovered(&root);
        let code = v.set_recovery_code()?;
        // Every document and scrapbook picture of the library goes in (see `libdocs`).
        libdocs::move_in(&v, &root)?;
        *vs.write().unwrap_or_else(|p| p.into_inner()) = Some(v);
        vault_opened(&vs, &root);
        Ok(code)
    })
    .await
}

#[tauri::command]
/// The wrong tries made on this device since the vault's last unlock come back, to be said.
pub(crate) async fn vault_unlock(vs: VS<'_>, root: String, passphrase: String) -> Result<u32, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        if back_from_idle(&vs, &root, |v| v.check_passphrase(&passphrase, vault::WRONG_PASSPHRASE))? {
            return Ok(unlocked(&vs, &root, By::Passphrase));
        }
        not_while_a_vault_job_runs(&root, "unlock it")?;
        let v = Vault::unlock(&root, &passphrase).map_err(|e| unlock_failed(&root, e))?;
        *vs.write().unwrap_or_else(|p| p.into_inner()) = Some(v);
        vault_opened(&vs, &root);
        Ok(unlocked(&vs, &root, By::Passphrase))
    })
    .await
}

#[tauri::command]
/// As `vault_unlock`, with the recovery code.
pub(crate) async fn vault_unlock_recovery(vs: VS<'_>, root: String, code: String) -> Result<u32, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        if back_from_idle(&vs, &root, |v| v.check_recovery_code(&code, vault::WRONG_CODE))? {
            return Ok(unlocked(&vs, &root, By::Recovery));
        }
        not_while_a_vault_job_runs(&root, "unlock it")?;
        let v = Vault::unlock_with_recovery(&root, &code).map_err(|e| unlock_failed(&root, e))?;
        *vs.write().unwrap_or_else(|p| p.into_inner()) = Some(v);
        vault_opened(&vs, &root);
        Ok(unlocked(&vs, &root, By::Recovery))
    })
    .await
}

/// Remember the open vault on this computer (behind Touch ID / Windows Hello / the keyring).
#[tauri::command]
pub(crate) async fn vault_remember(vs: VS<'_>) -> Result<(), String> {
    let vs = vs.share();
    // The prompt waits for the user: not on an async worker.
    blocking(move || {
        let root = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().map(|v| v.root.clone()).ok_or("vault is locked")?;
        // Nothing of the vault held while the prompt is up: the library goes on being read meanwhile.
        quick::authenticate_for_setup()?;
        // The same vault still open after it (not locked, nor another opened, meanwhile).
        let guard = vs.read().unwrap_or_else(|p| p.into_inner());
        let v = guard.as_ref().filter(|v| v.root == root).ok_or("vault is locked")?;
        quick::remember(&v.root, &zeroize::Zeroizing::new(v.data_key()))
    })
    .await
}

#[tauri::command]
pub(crate) fn vault_forget(root: String) -> Result<(), String> {
    quick::forget(Path::new(&root))
}

/// Unlock with the key remembered on this computer, after the OS prompt. As `vault_unlock`, the wrong
/// tries made here since the last unlock come back.
#[tauri::command]
pub(crate) async fn vault_unlock_quick(vs: VS<'_>, root: String) -> Result<u32, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(&root);
        if !idle::is(&root) {
            not_while_a_vault_job_runs(&root, "unlock it")?;
        }
        // Nothing of the vault held while the prompt is up: what runs in an idle one goes on.
        let key = zeroize::Zeroizing::new(quick::unlock(&root, "unlock the media vault")?);
        if back_from_idle(&vs, &root, |v| if v.is_key(&key) { Ok(()) } else { Err("the key kept on this device doesn't open this vault".into()) })? {
            return Ok(unlocked(&vs, &root, By::Device));
        }
        not_while_a_vault_job_runs(&root, "unlock it")?;
        let v = Vault::unlock_with_key(&root, *key)?;
        *vs.write().unwrap_or_else(|p| p.into_inner()) = Some(v);
        vault_opened(&vs, &root);
        Ok(unlocked(&vs, &root, By::Device))
    })
    .await
}

#[tauri::command]
pub(crate) async fn vault_lock(app: tauri::AppHandle, vs: VS<'_>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        lock_vault_now(&vs);
        crate::pluginweb::drop_sites(&app, None);
        Ok(())
    })
    .await
}

/// The open vault goes idle (see `idle`): what runs goes on, and nothing else gets at the library
/// until it is unlocked again. A board's window and a site's sign-in close, shown or not (they are
/// out of sight, not gone, while the app itself is hidden), and a site's check that is on show. (One
/// that is hidden stays, as a site's own session does: what runs may be loading through them.)
#[tauri::command]
pub(crate) async fn vault_idle(app: tauri::AppHandle, vs: VS<'_>) -> Result<(), String> {
    let vs = vs.share();
    let gone = blocking(move || open_goes_idle(&vs)).await;
    #[cfg(desktop)]
    for (label, window) in tauri::Manager::webview_windows(&app) {
        if label.starts_with("board-") || label.starts_with("login-") || (label.starts_with("check-") && window.is_visible().unwrap_or(true)) {
            let _ = window.destroy();
        }
    }
    #[cfg(not(desktop))]
    let _ = app;
    gone
}

pub(crate) fn open_goes_idle(vs: &VaultLock) -> Result<(), String> {
    let guard = vs.read().unwrap_or_else(|p| p.into_inner());
    let root = &guard.as_ref().ok_or("vault is locked")?.root;
    // A recovery unlock no longer stands in for a proof: whoever comes back shows it's them.
    forget_recovered(root);
    idle::begin(root);
    Ok(())
}

/// Lock the vault, if one is open.
pub(crate) fn lock_vault_now(vs: &VaultLock) {
    // The tag index's and the faces' latest go into the vault while it is still open; then what was
    // decrypted of the library in memory goes too, rather than staying to be written anywhere later,
    // and is read afresh when the vault opens again.
    let _ = flush_tag_index(vs, true);
    let _ = save_faces(vs, true);
    let root = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().map(|v| v.root.clone());
    // Dropping the vault writes its index if anything is unsaved.
    *vs.write().unwrap_or_else(|p| p.into_inner()) = None;
    if let Some(root) = root {
        idle::end(&root);
        forget_recovered(&root);
        let_go_of(Some(&root));
        thumbs::forget_under(&root.to_string_lossy());
    }
    // A PDF being read may have come out of the vault.
    pdf::forget();
    #[cfg(target_os = "ios")]
    ios::drop_sites();
}

/// A new passphrase for the open vault, once `proof` shows it is the person's.
#[tauri::command]
pub(crate) async fn vault_change_passphrase(vs: VS<'_>, proof: Proof, new: String) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || change_passphrase(&vs, proof, &new)).await
}

pub(crate) fn change_passphrase(vs: &VaultLock, proof: Proof, new: &str) -> Result<(), String> {
    vault::check_new_passphrase(new)?;
    let root = after_proof(vs, proof, What::Passphrase, "change the passphrase", |v| v.reset_passphrase(new).map(|()| v.root.clone()))?;
    forget_recovered(&root);
    Ok(())
}

/// A new recovery code for the open vault, once `proof` shows it is the person's. The old one stops working.
#[tauri::command]
pub(crate) async fn vault_new_recovery_code(vs: VS<'_>, proof: Proof) -> Result<String, String> {
    let vs = vs.share();
    blocking(move || new_recovery_code(&vs, proof)).await
}

/// Checked against the vault's header, never by opening the vault a second time.
pub(crate) fn new_recovery_code(vs: &VaultLock, proof: Proof) -> Result<String, String> {
    after_proof(vs, proof, What::RecoveryCode, "make a new recovery code", Vault::set_recovery_code)
}

/// The open vault's log of unlocks, new passphrases and new recovery codes, newest first.
#[tauri::command]
pub(crate) async fn vault_unlocks(vs: VS<'_>) -> Result<Vec<unlocks::Event>, String> {
    let vs = vs.share();
    blocking(move || unlocks::load(vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().ok_or("vault is locked")?)).await
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultProgress {
    pub(crate) done: usize,
    pub(crate) total: usize,
    pub(crate) bytes: u64,
    pub(crate) total_bytes: u64,
    pub(crate) current: String,
}

/// As a vault opens, what an earlier version left in the clear beside it comes in (see
/// `libdocs::move_in`): its library's tags, Home, scrapbook and the like, which the app couldn't
/// see. The tag index in memory is let go of when its files changed, to be read again.
#[tauri::command]
pub(crate) async fn vault_adopt(vs: VS<'_>, root: String) -> Result<libdocs::Moved, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        // Kept originals under Media Sorter's folder name, where Revert wouldn't find them.
        if let Some(v) = vs.write().unwrap_or_else(|p| p.into_inner()).as_mut().filter(|v| v.root == root)
            && let Err(e) = formerly::rename_vault_originals(v)
        {
            eprintln!("[vault] kept originals keep Media Sorter's folder name: {e}");
        }
        // Empty folders an earlier version made on the drive beside the vault: kept in it instead.
        if let Err(e) = with_ctx(&vs, &root, |ctx| ctx.keep_empty_dirs()) {
            eprintln!("[vault] empty folders stay on the drive: {e}");
        }
        let moved = {
            let g = vs.read().unwrap_or_else(|p| p.into_inner());
            let v = g.as_ref().filter(|v| v.root == root).ok_or("vault is locked")?;
            libdocs::move_in(v, &root)?
        };
        if moved.tag_index_changed() {
            let mut g = tag_index_lock();
            if g.as_ref().is_some_and(|i| i.root == root) {
                *g = None;
            }
        }
        Ok(moved)
    })
    .await
}

/// Whether files of the vault are still where earlier versions kept them, every one in one folder.
#[tauri::command]
pub(crate) async fn vault_unsharded(vs: VS<'_>, root: String) -> Result<bool, String> {
    let vs = vs.share();
    blocking(move || Ok(vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == Path::new(&root)).is_some_and(|v| v.has_unsharded()))).await
}

/// The vault's files still in one folder moved into their own folders (see `vault::shard`), as
/// Activity job `job`: a rename each, on the same drive, so nothing is copied. Paused or stopped
/// between files; what is left moves the next time. The vault reads files in either place meanwhile.
#[tauri::command]
pub(crate) async fn vault_shard(vs: VS<'_>, root: String, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Moving the vault's files into folders", "Vault");
        let root = PathBuf::from(root);
        let _running = VaultJob::Shard.start(&root)?;
        let open = |vs: &VaultLock| vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|v| v.root == root);
        let (plan, objects) = {
            let g = vs.read().unwrap_or_else(|p| p.into_inner());
            let v = g.as_ref().filter(|v| v.root == root).ok_or("vault is locked")?;
            (v.unsharded(), v.objects_dir())
        };
        let total = plan.len();
        // Locked or closed meanwhile: the rest moves the next time it opens.
        let moved = move_into_folders(&plan, &objects, |i| ctl.go_on() && (i % 100 != 0 || open(&vs)), |done| {
            let _ = on_progress.send(VaultProgress { done, total, bytes: 0, total_bytes: 0, current: String::new() });
        })?;
        let _ = on_progress.send(VaultProgress { done: total, total, bytes: 0, total_bytes: 0, current: String::new() });
        Ok(moved)
    })
    .await
}

/// What `vault_mark` did: entries that note their object's header now, and those whose object
/// couldn't be read (missing from the drive, or not an object of a vault), left as they were.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Marked {
    marked: usize,
    missing: usize,
}

/// The open vault's entries from before entries noted their object's header (`vault::Entry::head`),
/// and those an index written again by 1.0.0 lost it from, given it: a batch at a time, the vault let
/// go of between batches and the index written after each, so a stop keeps what was marked. After
/// each batch `on_progress` says how many of them it has been through (missing ones too).
#[tauri::command]
pub(crate) async fn vault_mark(vs: VS<'_>, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<Marked, String> {
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Binding the vault's files to their names", "Vault");
        mark_all(&vs, &ctl, |done, total| {
            let _ = on_progress.send(VaultProgress { done, total, bytes: 0, total_bytes: 0, current: String::new() });
        })
    })
    .await
}

/// `vault_mark`'s work, `progress` told after each batch how many entries it has been through and of how many.
fn mark_all(vs: &VaultLock, ctl: &jobctl::Control, mut progress: impl FnMut(usize, usize)) -> Result<Marked, String> {
    let (root, ids) = {
        let g = vs.read().unwrap_or_else(|p| p.into_inner());
        let v = g.as_ref().ok_or("vault is locked")?;
        (v.root.clone(), v.unmarked_ids())
    };
    let mut out = Marked { marked: 0, missing: 0 };
    in_batches(vs, &root, ctl, &ids, |ctx, id| mark_one(ctx, id, &mut out), |done| progress(done, ids.len()))?;
    Ok(out)
}

/// One entry of `vault_mark`'s, counted in `out`.
fn mark_one(ctx: &mut Ctx, id: &str, out: &mut Marked) -> Result<(), String> {
    let v = ctx.vault.as_deref_mut().ok_or("vault is locked")?;
    match v.mark(id) {
        Ok(true) => out.marked += 1,
        Ok(false) => {}
        Err(_) => out.missing += 1,
    }
    Ok(())
}

/// Why a file kept in the open vault can't be shown, in a sentence for the viewer (a picture or video
/// that fails to load says nothing of why). `None` when its object is there, is its own and its first
/// chunk decrypts, and for a file not in the vault. Reads the object's header and one chunk.
#[tauri::command]
pub(crate) async fn vault_problem(vs: VS<'_>, root: String, path: String) -> Result<Option<String>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let path = library::in_library(&root, Path::new(&path))?;
        let guard = vs.read().unwrap_or_else(|p| p.into_inner());
        let Some(v) = guard.as_ref().filter(|v| v.root == root) else { return Ok(None) };
        let Ok(rel) = path.strip_prefix(&root) else { return Ok(None) };
        Ok(problem(v, &media::rel_key(Path::new(""), rel)))
    })
    .await
}

/// What `vault_problem` says of the entry named `rel`.
fn problem(v: &Vault, rel: &str) -> Option<String> {
    let id = &v.entry_by_rel(rel)?.id;
    let said = if !v.object_path(id).exists() {
        "This encrypted file is missing from the vault on the drive."
    } else {
        match v.read_range(id, 0, vault::CHUNK as u64) {
            Ok(_) => return None,
            Err(e) if e == vault::NOT_ITS_OBJECT => "This encrypted file isn't the one the vault put here: it was swapped or damaged on the drive.",
            Err(_) => "This encrypted file is damaged on the drive.",
        }
    };
    Some(said.to_string())
}

/// Each file renamed to where it goes, while `go_on` says so (asked before each, with its place in
/// the list); one already there (moved by a run cut short) is left. Their folders' changes take
/// their turn on FAT drives (see `fsx::one_at_a_time`). How many moved.
fn move_into_folders(plan: &[(PathBuf, PathBuf)], drive: &Path, mut go_on: impl FnMut(usize) -> bool, mut progress: impl FnMut(usize)) -> Result<usize, String> {
    let mut made = std::collections::HashSet::new();
    let mut moved = 0;
    for (i, (from, to)) in plan.iter().enumerate() {
        if i % 20 == 0 {
            progress(i);
        }
        if !go_on(i) {
            break;
        }
        let _turn = fsx::one_at_a_time(drive);
        if let Some(dir) = to.parent()
            && made.insert(dir.to_path_buf())
        {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        if to.exists() {
            continue;
        }
        match std::fs::rename(from, to) {
            Ok(()) => moved += 1,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("moving the vault's files into folders: {e}")),
        }
    }
    Ok(moved)
}

/// Encrypt every plain file in the root into the vault and remove the plaintext.
#[tauri::command]
pub(crate) async fn vault_encrypt_all(vs: VS<'_>, root: String, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || encrypt_all(&vs, PathBuf::from(root), job, on_progress)).await
}

/// How long encrypted files wait to be named in the index together: the index names every object
/// and grows with the vault, so writing it after every file made each file slower than the last.
const ENCRYPT_BATCH: std::time::Duration = std::time::Duration::from_secs(2);

/// The most a batch holds, while room allows (its originals are deleted only once it is written).
const ENCRYPT_BATCH_BYTES: u64 = 1 << 30;

/// The biggest file FAT32 stores.
const FAT32_MAX_FILE: u64 = (1 << 32) - 1;

/// Files encrypted, waiting for the index to name them before their originals go.
pub(crate) struct Encrypted {
    pub(crate) sealed: vault::Sealed,
    pub(crate) rel: String,
    pub(crate) path: PathBuf,
    pub(crate) size: u64,
    /// The original as it was before it was read (`stamp_of`): one changed since isn't what was encrypted.
    pub(crate) stamp: Option<(u64, std::time::SystemTime)>,
}

pub(crate) fn stamp_of(p: &Path) -> Option<(u64, std::time::SystemTime)> {
    let m = std::fs::metadata(p).ok()?;
    Some((m.len(), m.modified().ok()?))
}

fn encrypt_all(vs: &VaultLock, root: PathBuf, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let _running = VaultJob::Encrypt.start(&root)?;
    let (_job, ctl) = control(job.as_deref(), "Encrypting the library", "Vault");
    if !vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|v| v.root == root) {
        return Err("vault is locked".into());
    }
    let files = fsx::plaintext_files(&root);
    let total_bytes: u64 = files.iter().map(|f| f.size).sum();
    // A file's original is deleted once its encrypted copy is named in the index, so the volume needs
    // room for one more encrypted copy of the largest file, plus a little; said now rather than
    // failing on that file halfway through. Room beyond that lets files wait to be named together.
    let largest = files.iter().map(|f| f.size).max().unwrap_or(0);
    let needed = largest + largest / 64 + 64 * 1024 * 1024;
    let free = drive::available_space(&root);
    if let Some(free) = free
        && free < needed
    {
        return Err(format!("Not enough free space: encrypting needs room for one more copy of the largest file ({}), and the volume has {} free.", format_bytes(largest), format_bytes(free)));
    }
    // FAT32 stores no file of 4 GB or more, and an encrypted copy is a little bigger than its file:
    // one that would pass that is said now, rather than failing halfway through.
    if fsx::fs_kind(&root).as_deref() == Some("msdos") {
        let too_big: Vec<_> = files.iter().filter(|f| vault::encrypted_size(f.size) > FAT32_MAX_FILE).collect();
        if let Some(first) = too_big.first() {
            let n = too_big.len();
            return Err(format!(
                "{n} file{} can't be encrypted on this drive, {}: it is FAT32, which stores no file of 4 GB or more, and encrypted it would pass that. A drive formatted exFAT or APFS takes {}.",
                if n == 1 { "" } else { "s" },
                if n == 1 { format!("\"{}\"", media::rel_key(&root, &first.path)) } else { format!("\"{}\" among them", media::rel_key(&root, &first.path)) },
                if n == 1 { "it" } else { "them" }
            ));
        }
    }
    let room = free.map_or(0, |f| (f - needed).min(ENCRYPT_BATCH_BYTES));
    let mut batch: Vec<Encrypted> = Vec::new();
    let mut since = std::time::Instant::now();
    let mut bytes = 0u64;
    let mut n = 0usize;
    // Files changed, moved or trashed as they were being encrypted: passed over, and said at the end.
    let mut left: Vec<String> = Vec::new();
    let run = (|| -> Result<(), String> {
        for (i, f) in files.iter().enumerate() {
            let rel = media::rel_key(&root, &f.path);
            let _ = on_progress.send(VaultProgress { done: i, total: files.len(), bytes, total_bytes, current: rel.clone() });
            // Before a pause or stop, and every couple of seconds, the batch is named and its originals
            // go: each file is wholly in the vault, or wholly not, whenever the job waits or ends.
            let full = batch.iter().map(|e| e.size).sum::<u64>() >= room;
            if !batch.is_empty() && (ctl.paused() || ctl.stopped() || full || since.elapsed() >= ENCRYPT_BATCH) {
                n += settle(vs, &root, &mut batch, &mut left)?;
                since = std::time::Instant::now();
            }
            if !ctl.go_on() {
                return Ok(());
            }
            // The slow part, encrypting, holds nothing of the vault: all else goes on meanwhile, locking it too.
            let open = |g: &Option<Vault>| g.as_ref().filter(|v| v.root == root).map(Vault::keys).ok_or("vault is locked");
            let keys = open(&vs.read().unwrap_or_else(|p| p.into_inner()))?;
            let stamp = stamp_of(&f.path);
            let sealed = match keys.seal(&f.path) {
                Ok(s) => s,
                // The file went, not the drive.
                Err(_) if stamp_of(&f.path).is_none() && root.is_dir() => {
                    left.push(rel);
                    continue;
                }
                Err(e) => return Err(e),
            };
            batch.push(Encrypted { sealed, rel, path: f.path.clone(), size: f.size, stamp });
            bytes += f.size;
        }
        Ok(())
    })();
    // What is encrypted is named and its originals go, whether the run ended, stopped or failed.
    let settled = settle(vs, &root, &mut batch, &mut left);
    if let Ok(k) = settled {
        n += k;
    }
    run?;
    settled?;
    prune_empty_dirs(&root, &root);
    let _ = on_progress.send(VaultProgress { done: files.len(), total: files.len(), bytes, total_bytes, current: String::new() });
    match &left[..] {
        [] => Ok(n),
        [one] => Err(format!("{n} files encrypted. {one} changed or was moved meanwhile and stayed as it is: Encrypt again to take it in.")),
        [first, rest @ ..] => Err(format!("{n} files encrypted. {first} and {} more changed or were moved meanwhile and stayed as they are: Encrypt again to take them in.", rest.len())),
    }
}

/// A batch of encrypted files named in the index in one write, then their originals deleted.
/// A write that fails (the drive full, the vault locked meanwhile) takes the batch back: its objects
/// are deleted and the originals stay, as if it had never been encrypted. So does one alone whose
/// original changed since it was read, or went (`left`: their names).
pub(crate) fn settle(vs: &VaultLock, root: &Path, batch: &mut Vec<Encrypted>, left: &mut Vec<String>) -> Result<usize, String> {
    if batch.is_empty() {
        return Ok(0);
    }
    let items = std::mem::take(batch);
    let objects = root.join(vault::VAULT_DIR).join("objects");
    let mut g = vs.write().unwrap_or_else(|p| p.into_inner());
    let Some(v) = g.as_mut().filter(|v| v.root == root) else {
        for e in &items {
            vault::remove_either(&objects, e.sealed.id());
        }
        return Err("vault is locked".into());
    };
    let (items, changed): (Vec<_>, Vec<_>) = items.into_iter().partition(|e| e.stamp.is_some() && stamp_of(&e.path) == e.stamp);
    for e in changed {
        vault::remove_either(&objects, e.sealed.id());
        left.push(e.rel);
    }
    let mut ids = Vec::with_capacity(items.len());
    let mut done = Vec::with_capacity(items.len());
    let mut rest = items.into_iter();
    let mut failed = None;
    for e in rest.by_ref() {
        // Same name already encrypted: keep the vault copy under a suffixed name.
        let mut k = 1;
        let mut name = e.rel.clone();
        while v.entry_by_rel(&name).is_some() {
            name = ops::with_suffix(Path::new(&e.rel), k).to_string_lossy().into_owned();
            if let Some(dir) = Path::new(&e.rel).parent().filter(|d| !d.as_os_str().is_empty()) {
                name = format!("{}/{}", dir.to_string_lossy(), name);
            }
            k += 1;
        }
        let id = e.sealed.id().to_string();
        match v.commit(e.sealed, &name) {
            Ok(_) => {
                ids.push(id);
                done.push((e.path, e.stamp));
            }
            Err(err) => {
                failed = Some(err);
                break;
            }
        }
    }
    let failed = match failed {
        Some(err) => Err(err),
        None => v.flush(),
    };
    if let Err(err) = failed {
        for e in rest {
            vault::remove_either(&objects, e.sealed.id());
        }
        v.uncommit(&ids);
        let _ = v.settle_pending();
        return Err(err);
    }
    // An original goes only once its encrypted copy is there: one that isn't (swept away as the vault
    // was opened a second time, say) is taken back out of the index and its original stays, as if it
    // had never been encrypted.
    let (named, missing): (Vec<_>, Vec<_>) = ids.into_iter().zip(done).partition(|(id, _)| v.object_path(id).is_file());
    let mut first = None;
    if !missing.is_empty() {
        v.uncommit(&missing.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>());
        let n = missing.len();
        let said = format!("{n} file{} stayed as {} {}: {} encrypted cop{} went missing before {} named. Encrypt again to take {} in.", if n == 1 { "" } else { "s" }, if n == 1 { "it" } else { "they" }, if n == 1 { "was" } else { "were" }, if n == 1 { "its" } else { "their" }, if n == 1 { "y" } else { "ies" }, if n == 1 { "it was" } else { "they were" }, if n == 1 { "it" } else { "them" });
        first = Some(match v.flush() {
            Ok(()) => said,
            Err(e) => format!("{said} ({e})"),
        });
    }
    drop(g);
    // Every original goes, even past one that won't: the first refusal is said after.
    let mut gone = 0;
    for (_, (path, stamp)) in &named {
        // Changed in the moment the index was written: both stay, the change is only in this one.
        if stamp_of(path).is_some_and(|now| Some(now) != *stamp) {
            left.push(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            continue;
        }
        match std::fs::remove_file(path) {
            Ok(()) => gone += 1,
            Err(e) => {
                first.get_or_insert_with(|| format!("{}: {e}", path.display()));
            }
        }
    }
    first.map_or(Ok(gone), Err)
}

fn format_bytes(n: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut u = 0;
    while v >= 1024.0 && u + 1 < units.len() {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 { format!("{n} B") } else { format!("{v:.1} {}", units[u]) }
}

fn prune_empty_dirs(root: &Path, dir: &Path) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.filter_map(Result::ok) {
            let p = e.path();
            if p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(false) {
                continue;
            }
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                prune_empty_dirs(root, &p);
                if p != root {
                    let _ = std::fs::remove_dir(&p);
                }
            }
        }
    }
}

/// Decrypt selected logical paths into `dest` (a folder the reader picked, anywhere), keeping their
/// relative folders; beside a file of the same name there, never over it.
#[tauri::command]
pub(crate) async fn vault_export(vs: VS<'_>, root: String, paths: Vec<String>, dest: String, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || export(&vs, PathBuf::from(root), paths, PathBuf::from(dest), job, on_progress)).await
}

pub(crate) fn export(vs: &VaultLock, root: PathBuf, paths: Vec<String>, dest: PathBuf, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    // Each its own path inside the library, `..` taken out: so what it is called below the library's
    // folder can't climb out of `dest` either. All checked before anything comes out.
    let base = library::lexical(&root);
    let rels = paths
        .iter()
        .map(|p| {
            let clean = library::confined(&root, Path::new(p))?;
            let rel = clean.strip_prefix(&base).map_err(|e| e.to_string())?.to_path_buf();
            if rel.as_os_str().is_empty() {
                return Err(format!("{p} is the library's folder, not a file in it"));
            }
            Ok((clean, rel))
        })
        .collect::<Result<Vec<(PathBuf, PathBuf)>, String>>()?;
    let (_job, ctl) = control(job.as_deref(), "Decrypting files out", "Vault");
    let size_of = |p: &Path| with_ctx_read(vs, &root, |ctx| ctx.vault_id(p).and_then(|id| ctx.vault.as_deref().and_then(|v| v.entry_by_id(&id)).map(|e| e.size)).unwrap_or_else(|| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)));
    let total_bytes: u64 = rels.iter().map(|(p, _)| size_of(p)).sum();
    // Said now rather than with the drive full halfway through (the folder may not be made yet).
    if let Some(free) = dest.ancestors().find(|d| d.is_dir()).and_then(drive::available_space)
        && free < total_bytes + 64 * 1024 * 1024
    {
        return Err(format!("Not enough free space: the files take {}, and the drive has {} free.", format_bytes(total_bytes), format_bytes(free)));
    }
    let (mut n, mut bytes) = (0, 0);
    for (p, rel) in &rels {
        let rel = rel.to_string_lossy();
        let _ = on_progress.send(VaultProgress { done: n, total: rels.len(), bytes, total_bytes, current: rel.clone().into_owned() });
        // Between files, holding nothing: paused, or stopped (what is out stays out).
        if !ctl.go_on() {
            break;
        }
        let out = free_place(&dest, &rel);
        with_ctx_read(vs, &root, |ctx| {
            if let Some(id) = ctx.vault_id(p) {
                ctx.vault.as_deref().unwrap().export(&id, &out)
            } else {
                if let Some(d) = out.parent() {
                    std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
                }
                std::fs::copy(p, &out).map(|_| ()).map_err(|e| e.to_string())
            }
        })?;
        bytes += size_of(p);
        n += 1;
    }
    Ok(n)
}

/// Decrypt everything back to plain files and delete the vault.
#[tauri::command]
pub(crate) async fn vault_remove(vs: VS<'_>, root: String, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || remove_vault(&vs, PathBuf::from(root), job, on_progress)).await
}

pub(crate) fn remove_vault(vs: &VaultLock, root: PathBuf, job: Option<String>, on_progress: tauri::ipc::Channel<VaultProgress>) -> Result<usize, String> {
    let _running = VaultJob::Remove.start(&root)?;
    forget_recovered(&root);
    let (_job, ctl) = control(job.as_deref(), "Taking the vault apart", "Vault");
    // Every decrypted copy made, by object: (id, its name in the vault then, where the copy is).
    let mut made: Vec<(String, String, PathBuf)> = vec![];
    let taken = take_apart(vs, &root, &ctl, &on_progress, &mut made);
    match taken {
        Ok(Some(n)) => Ok(n),
        Ok(None) => {
            // The vault's folder couldn't be deleted (all of it): what came out stays, as it may be the
            // only copy left of what the folder held.
            Err("Everything came out of the vault, but its folder couldn't be deleted: delete .vault yourself once you have checked the files.".into())
        }
        // Failed or stopped before anything was deleted: the copies made so far go again and the vault
        // is as it was (a second try doesn't add a second set).
        Err(e) => {
            for (_, _, p) in &made {
                let _ = std::fs::remove_file(p);
            }
            Err(e)
        }
    }
}

/// Where a file of the vault comes out: its own place, or beside what is there already.
pub(crate) fn free_place(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.join(rel);
    let mut k = 1;
    while out.exists() {
        out = out.parent().unwrap_or(root).join(ops::with_suffix(Path::new(rel), k));
        k += 1;
    }
    out
}

/// Every file of the vault decrypted out (into `made`), then, alone with the vault, what changed in it
/// meanwhile followed, the documents out, and the vault's folder deleted. How many files came out;
/// `None` when the folder couldn't be deleted. An error leaves the vault whole.
fn take_apart(vs: &VaultLock, root: &Path, ctl: &jobctl::Control, on_progress: &tauri::ipc::Channel<VaultProgress>, made: &mut Vec<(String, String, PathBuf)>) -> Result<Option<usize>, String> {
    let entries: Vec<vault::Entry> = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root).ok_or("vault is locked")?.entries().to_vec();
    let total_bytes: u64 = entries.iter().map(|e| e.size).sum();
    // The encrypted copies stay until the end: the drive needs room for every file decrypted besides.
    let needed = total_bytes + total_bytes / 64 + 64 * 1024 * 1024;
    if let Some(free) = drive::available_space(root)
        && free < needed
    {
        return Err(format!("Not enough free space: taking the vault apart needs room for every file in it decrypted ({}), and the volume has {} free.", format_bytes(needed), format_bytes(free)));
    }
    let mut bytes = 0;
    for (i, e) in entries.iter().enumerate() {
        let _ = on_progress.send(VaultProgress { done: i, total: entries.len(), bytes, total_bytes, current: e.rel.clone() });
        // Paused between files, holding nothing; stopped, the copies made so far go again.
        if !ctl.go_on() {
            return Err("Stopped: the vault is as it was.".into());
        }
        let out = free_place(root, &e.rel);
        // Decrypting a file out only reads the vault: other commands may read it meanwhile.
        {
            let guard = vs.read().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().filter(|v| v.root == root).ok_or("vault is locked")?.export(&e.id, &out)?;
        }
        made.push((e.id.clone(), e.rel.clone(), out));
        bytes += e.size;
    }
    // The tag index's and the faces' latest written first, so they come out with the rest.
    flush_tag_index(vs, true)?;
    save_faces(vs, true)?;
    // Taking the vault apart is done alone: what changed in it since its files came out is followed,
    // and every document and scrapbook picture comes out, before anything is deleted.
    let mut guard = vs.write().unwrap_or_else(|p| p.into_inner());
    let v = guard.as_mut().filter(|v| v.root == root).ok_or("vault is locked")?;
    catch_up(v, root, made).map_err(|e| format!("the vault changed while it was being taken apart: nothing was deleted ({e})"))?;
    libdocs::move_out(v, root)?;
    let n = made.len();
    let gone = std::fs::remove_dir_all(root.join(vault::VAULT_DIR)).is_ok();
    if gone {
        let _ = quick::forget(root);
    }
    *guard = None;
    Ok(gone.then_some(n))
}

/// The copies out of the vault made like the vault is now: a file put in since comes out too, one moved
/// in it since is moved to its new place, one deleted from it since is deleted again.
pub(crate) fn catch_up(v: &Vault, root: &Path, made: &mut Vec<(String, String, PathBuf)>) -> Result<(), String> {
    made.retain(|(id, _, p)| {
        let kept = v.entry_by_id(id).is_some();
        if !kept {
            let _ = std::fs::remove_file(p);
        }
        kept
    });
    for (id, rel, p) in made.iter_mut() {
        let Some(e) = v.entry_by_id(id) else { continue };
        if e.rel != *rel {
            let to = free_place(root, &e.rel);
            if let Some(dir) = to.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            ops::move_file(p, &to).map_err(|e| e.to_string())?;
            *rel = e.rel.clone();
            *p = to;
        }
    }
    let out: std::collections::HashSet<String> = made.iter().map(|(id, _, _)| id.clone()).collect();
    for e in v.entries().iter().filter(|e| !out.contains(&e.id)).cloned().collect::<Vec<_>>() {
        let to = free_place(root, &e.rel);
        v.export(&e.id, &to)?;
        made.push((e.id, e.rel, to));
    }
    Ok(())
}

#[cfg(test)]
mod encrypt_tests {
    use super::*;
    use crate::jobs::in_batches;
    use std::fs;
    use std::sync::RwLock;

    #[test]
    fn a_recovery_unlock_stands_in_for_a_new_passphrase_for_ten_minutes() {
        let root = std::env::temp_dir().join(format!("ms-recovered-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let vs: VaultLock = RwLock::new(Some(Vault::create(&root, "a long enough passphrase").unwrap()));
        unlocked(&vs, &root, By::Recovery);
        // Longer ago than that (the machine may not have been up so long: then there is nothing to try).
        if let Some(long_ago) = Instant::now().checked_sub(RECOVERED_FOR) {
            recovered().iter_mut().filter(|(p, _)| *p == root).for_each(|(_, at)| *at = long_ago);
            assert!(change_passphrase(&vs, Proof::Recovered, "second passphrase").unwrap_err().contains("ten minutes"));
        }
        // Locked, it is forgotten.
        unlocked(&vs, &root, By::Recovery);
        lock_vault_now(&vs);
        assert!(!recovered().iter().any(|(p, _)| *p == root));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_vault_kept_in_one_folder_reads_as_it_is_and_moves_into_folders() {
        let root = std::env::temp_dir().join(format!("ms-shard-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let mut v = Vault::create(&root, "a long enough passphrase").unwrap();
        let keys = v.keys();
        let objects = v.objects_dir();
        let thumbs = root.join(vault::VAULT_DIR).join("meta").join("thumbs");
        // As an earlier version kept them: every object and thumbnail in the folder itself.
        let mut ids = Vec::new();
        for n in 0..30u8 {
            let s = keys.seal_stream(&mut &[n; 100][..], 1).unwrap();
            let id = v.commit(s, &format!("p/{n}.jpg")).unwrap().id;
            fs::rename(vault::shard(&objects, &id), objects.join(&id)).unwrap();
            v.write_thumb(&format!("{id}-192"), &[n; 5]).unwrap();
            fs::rename(vault::shard(&thumbs, &format!("{id}-192.enc")), thumbs.join(format!("{id}-192.enc"))).unwrap();
            ids.push(id);
        }
        v.flush().unwrap();
        assert!(v.has_unsharded());
        assert_eq!(v.read_all(&ids[3]).unwrap(), [3u8; 100], "read where it is");
        assert_eq!(v.read_thumb(&format!("{}-192", ids[3])).unwrap(), [3u8; 5]);
        // A new one goes into its folder at once.
        let s = keys.seal_stream(&mut &b"new"[..], 1).unwrap();
        assert!(vault::shard(&objects, s.id()).is_file());
        keys.discard(s);

        let plan = v.unsharded();
        assert_eq!(plan.len(), 60);
        // Stopped after ten, then the rest.
        assert_eq!(move_into_folders(&plan, &objects, |i| i < 10, |_| {}).unwrap(), 10);
        assert_eq!(move_into_folders(&v.unsharded(), &objects, |_| true, |_| {}).unwrap(), 50);
        assert!(!v.has_unsharded());
        assert!(fs::read_dir(&objects).unwrap().flatten().all(|e| e.file_type().unwrap().is_dir()), "only folders left in the objects folder");
        for (n, id) in ids.iter().enumerate() {
            assert_eq!(v.read_all(id).unwrap(), [n as u8; 100]);
            assert_eq!(v.read_thumb(&format!("{id}-192")).unwrap(), [n as u8; 5]);
        }
        // Taken out of the vault, from its folder.
        v.remove("p/3.jpg").unwrap();
        assert!(!vault::shard(&objects, &ids[3]).exists() && !vault::shard(&thumbs, &format!("{}-192.enc", ids[3])).exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// On a FAT drive (`MS_FAT_DIR` names a folder on one, a disk image made with hdiutil, say):
    /// thumbnails written from many threads at once take their turn, and a vault of thousands of
    /// files kept in one folder moves into its folders.
    #[test]
    #[ignore]
    fn on_a_fat_drive() {
        let Some(dir) = std::env::var_os("MS_FAT_DIR") else { return };
        let root = PathBuf::from(dir).join(format!("vault-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        assert_eq!(fsx::fs_kind(&root).as_deref(), Some("msdos"));
        assert!(fsx::is_fat(&root) && fsx::one_at_a_time(&root).is_some());
        let v = Vault::create(&root, "a long enough passphrase").unwrap();
        let t = std::time::Instant::now();
        std::thread::scope(|s| {
            for k in 0..16u32 {
                let v = &v;
                s.spawn(move || {
                    for n in 0..100u32 {
                        v.write_thumb(&format!("{:032x}-192", k * 1000 + n), &[k as u8; 3000]).unwrap();
                    }
                });
            }
        });
        eprintln!("1,600 thumbnails from 16 threads at once: {:?}", t.elapsed());
        assert_eq!(v.read_thumb(&format!("{:032x}-192", 15 * 1000 + 99)).unwrap(), [15u8; 3000]);
        // 3,000 objects as earlier versions kept them, all in the objects folder.
        let objects = v.objects_dir();
        for n in 0..3000u32 {
            fs::write(objects.join(format!("{n:032x}")), b"x").unwrap();
        }
        let t = std::time::Instant::now();
        let plan = v.unsharded();
        assert_eq!(plan.len(), 3000);
        assert_eq!(move_into_folders(&plan, &objects, |_| true, |_| {}).unwrap(), 3000);
        assert!(!v.has_unsharded());
        eprintln!("3,000 objects moved into their folders: {:?}", t.elapsed());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_encrypted_file_is_its_size_and_a_tag_a_chunk() {
        assert_eq!(vault::encrypted_size(0), 32 + 16);
        assert_eq!(vault::encrypted_size(vault::CHUNK as u64), 32 + vault::CHUNK as u64 + 16);
        assert_eq!(vault::encrypted_size(vault::CHUNK as u64 + 1), 32 + vault::CHUNK as u64 + 1 + 32);
        // Just under 4 GB in the clear is over FAT32's limit encrypted.
        assert!(vault::encrypted_size(FAT32_MAX_FILE - 1000) > FAT32_MAX_FILE);
    }

    #[test]
    fn a_folder_is_encrypted_in_batches_and_every_original_goes_once_named() {
        let root = std::env::temp_dir().join(format!("ms-encrypt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let content = |n: usize| vec![n as u8; 1000 + n];
        for n in 0..40 {
            let dir = root.join(format!("d{}", n % 4));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(format!("{n}.jpg")), content(n)).unwrap();
        }
        let pass = "a long enough passphrase";
        let vs: VaultLock = RwLock::new(Some(Vault::create(&root, pass).unwrap()));
        // A name already in the vault: the file that still has it is kept beside it, not over it.
        let outside = std::env::temp_dir().join(format!("ms-encrypt-earlier-{}", std::process::id()));
        fs::write(&outside, b"earlier").unwrap();
        vs.write().unwrap().as_mut().unwrap().add_file(&outside, "d0/0.jpg").unwrap();
        let _ = fs::remove_file(&outside);

        let quiet = tauri::ipc::Channel::new(|_| Ok(()));
        assert_eq!(encrypt_all(&vs, root.clone(), None, quiet).unwrap(), 40);
        assert!(fsx::plaintext_files(&root).is_empty(), "every original is gone");

        // Read back from the drive, not from memory: the index naming them was written.
        let v = Vault::unlock(&root, pass).unwrap();
        assert_eq!(v.entries().len(), 41);
        assert_eq!(v.read_all(&v.entry_by_rel("d0/0.jpg").unwrap().id.clone()).unwrap(), b"earlier");
        for n in 1..40 {
            let e = v.entry_by_rel(&format!("d{}/{n}.jpg", n % 4)).unwrap_or_else(|| panic!("{n} is named"));
            assert_eq!(v.read_all(&e.id.clone()).unwrap(), content(n));
        }
        let kept = v.entries().iter().find(|e| e.rel.starts_with("d0/0") && e.rel != "d0/0.jpg").expect("the second 0.jpg under a name of its own");
        assert_eq!(v.read_all(&kept.id.clone()).unwrap(), content(0));
        let objects = root.join(vault::VAULT_DIR).join("objects");
        let files = fs::read_dir(&objects).unwrap().flatten().flat_map(|d| fs::read_dir(d.path()).into_iter().flatten().flatten()).count();
        assert_eq!(files, 41, "no object left over, each in its folder");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn vault_mark_stopped_midway_keeps_what_it_marked_and_counts_what_is_missing() {
        let root = std::env::temp_dir().join(format!("ms-mark-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let pass = "a long enough passphrase";
        let mut v = Vault::create(&root, pass).unwrap();
        for n in 0..5u8 {
            fs::write(root.join(format!("{n}.jpg")), [n; 50]).unwrap();
            v.add_file(&root.join(format!("{n}.jpg")), &format!("{n}.jpg")).unwrap();
        }
        v.forget_marks();
        v.flush().unwrap();
        let ids = v.unmarked_ids();
        // One object gone from the drive: counted, its entry left as it was.
        fs::remove_file(v.object_path(&ids[1])).unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        let job = jobctl::register("mark-test", None, None);
        let mut out = Marked { marked: 0, missing: 0 };
        let done = in_batches(&vs, &root, &job.ctl, &ids, |ctx, id| {
            mark_one(ctx, id, &mut out)?;
            if *id == ids[2] {
                jobctl::stop("mark-test");
            }
            Ok(())
        }, |_| {});
        assert_eq!(done, Ok(3));
        assert_eq!(out, Marked { marked: 2, missing: 1 });
        // Written as the batch ended: the vault opened again has them.
        drop(vs);
        let v = Vault::unlock(&root, pass).unwrap();
        assert_eq!(v.unmarked(), 3);
        assert!(v.entry_by_id(&ids[0]).unwrap().head.is_some() && v.entry_by_id(&ids[1]).unwrap().head.is_none());
        // The rest, another time.
        let vs: VaultLock = RwLock::new(Some(v));
        let mut out = Marked { marked: 0, missing: 0 };
        in_batches(&vs, &root, &jobctl::none(), &ids, |ctx, id| mark_one(ctx, id, &mut out), |_| {}).unwrap();
        assert_eq!(out, Marked { marked: 2, missing: 1 });
        assert_eq!(vs.read().unwrap().as_ref().unwrap().unmarked(), 1);
        drop(vs);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn vault_mark_says_after_each_batch_how_far_it_has_got() {
        let root = std::env::temp_dir().join(format!("ms-mark-progress-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let mut v = Vault::create(&root, "a long enough passphrase").unwrap();
        let keys = v.keys();
        for n in 0..5u8 {
            let s = keys.seal_stream(&mut &[n; 50][..], 1).unwrap();
            v.commit(s, &format!("{n}.jpg")).unwrap();
        }
        v.forget_marks();
        v.flush().unwrap();
        let ids = v.unmarked_ids();
        fs::remove_file(v.object_path(&ids[3])).unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        // A few files are one batch (each said as it ends: see test a_job_in_batches_says_how_far_it_has_got_as_each_batch_ends),
        // the missing one counted as gone through.
        let mut told = vec![];
        assert_eq!(mark_all(&vs, &jobctl::none(), |done, total| told.push((done, total))).unwrap(), Marked { marked: 4, missing: 1 });
        assert_eq!(told, [(5, 5)]);
        // Run again: nothing left but the missing one, gone through as one batch.
        told.clear();
        assert_eq!(mark_all(&vs, &jobctl::none(), |done, total| told.push((done, total))).unwrap(), Marked { marked: 0, missing: 1 });
        assert_eq!(told, [(1, 1)]);
        drop(vs);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_encrypted_file_that_cant_be_shown_says_why() {
        let root = std::env::temp_dir().join(format!("ms-problem-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let mut v = Vault::create(&root, "a long enough passphrase").unwrap();
        let keys = v.keys();
        let mut ids = vec![];
        for n in 0..4u8 {
            let s = keys.seal_stream(&mut &[n; 5000][..], 1).unwrap();
            ids.push(v.commit(s, &format!("p/{n}.jpg")).unwrap().id);
        }
        // As the vault put them, and a file not in it.
        assert_eq!(problem(&v, "p/0.jpg"), None);
        assert_eq!(problem(&v, "p/elsewhere.jpg"), None);
        // Missing from the drive.
        fs::remove_file(v.object_path(&ids[1])).unwrap();
        assert_eq!(problem(&v, "p/1.jpg").as_deref(), Some("This encrypted file is missing from the vault on the drive."));
        // Another of the vault's files put in its place.
        fs::copy(v.object_path(&ids[3]), v.object_path(&ids[2])).unwrap();
        assert_eq!(problem(&v, "p/2.jpg").as_deref(), Some("This encrypted file isn't the one the vault put here: it was swapped or damaged on the drive."));
        // A byte of its first chunk changed.
        let at = v.object_path(&ids[3]);
        let mut bytes = fs::read(&at).unwrap();
        bytes[100] ^= 0xff;
        fs::write(&at, bytes).unwrap();
        assert_eq!(problem(&v, "p/3.jpg").as_deref(), Some("This encrypted file is damaged on the drive."));
        assert_eq!(problem(&v, "p/0.jpg"), None, "the others are as they were");
        drop(v);
        let _ = fs::remove_dir_all(&root);
    }
}

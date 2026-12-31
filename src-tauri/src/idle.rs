//! Idle: a vault that is still open, so what runs in Activity can finish, but shut to whoever sits at
//! the computer until its passphrase, recovery code or quick unlock is given again.
//!
//! The page that was open covers itself and stays, since its jobs run in it: it may go on calling the
//! backend for them, except for what hands out keys or takes the vault apart. Every other page gets
//! nothing of the library: a board's window, and the app's own once it is loaded again (the cover
//! went with the page before it). To those the vault is locked.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

struct Idle {
    root: PathBuf,
    /// The page that went idle is still there. Loaded again, it is a page like any other.
    page_stands: bool,
}

/// The vaults idle now: one at most in the app; by vault, as tests open many at once.
static IDLE: Mutex<Vec<Idle>> = Mutex::new(Vec::new());

fn all() -> std::sync::MutexGuard<'static, Vec<Idle>> {
    IDLE.lock().unwrap_or_else(|p| p.into_inner())
}

/// What a command refused meanwhile says.
pub(crate) const IS_IDLE: &str = "The vault is idle: unlock it first.";

/// What the page that went idle has no call to begin: new keys, or the library out of its vault.
const NOT_WHILE_IDLE: [&str; 7] = ["vault_create", "vault_remember", "vault_change_passphrase", "vault_new_recovery_code", "vault_export", "vault_remove", "wipe_drive"];

/// All that a page loaded since may ask for: unlocking or locking, what runs (its title, to pause or
/// stop it), and what the start card shows of the app itself. Nothing here reads the library.
const TO_A_NEW_PAGE: [&str; 24] = [
    "vault_status",
    "vault_unlock",
    "vault_unlock_recovery",
    "vault_unlock_quick",
    "vault_lock",
    "job_list",
    "job_pause",
    "job_stop",
    "quit_now",
    "initial_root",
    "dev_passphrase",
    "library_claim",
    "library_adopt_names",
    "library_release",
    "drive_kind",
    "app_build",
    "set_app_icon",
    "plugin_list",
    "plugin_settings_get",
    "plugin_storage_get",
    "plugin_log",
    "engine_models",
    "hardware",
    "github_status",
];

pub(crate) fn begin(root: &Path) {
    let mut g = all();
    g.retain(|i| i.root != root);
    g.push(Idle { root: root.to_path_buf(), page_stands: true });
}

pub(crate) fn end(root: &Path) {
    all().retain(|i| i.root != root);
}

pub(crate) fn is(root: &Path) -> bool {
    all().iter().any(|i| i.root == root)
}

pub(crate) fn any() -> bool {
    !all().is_empty()
}

/// Whether `root` is idle and the page asking came after: it is told the vault is locked.
pub(crate) fn hidden(root: &Path) -> bool {
    all().iter().any(|i| i.root == root && !i.page_stands)
}

/// The app's page is being loaded again.
pub(crate) fn page_loads() {
    for i in all().iter_mut() {
        i.page_stands = false;
    }
}

/// Whether the window `label` gets nothing of the library now.
pub(crate) fn shut_out(label: &str) -> bool {
    all().iter().any(|i| label != "main" || !i.page_stands)
}

/// Whether `command` may run now for the window `label`.
pub(crate) fn may(label: &str, command: &str) -> bool {
    if shut_out(label) {
        label == "main" && TO_A_NEW_PAGE.contains(&command)
    } else {
        !any() || !NOT_WHILE_IDLE.contains(&command)
    }
}

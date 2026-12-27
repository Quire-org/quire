//! The vault's log of who got in: each unlock, new passphrase and new recovery code, with its time,
//! the device and how it was done. It is kept inside the vault, encrypted with the rest, and nowhere
//! else: a library without a vault keeps none, and taking a vault apart drops it (see `libdocs`).
//!
//! Wrong tries can't be written into a locked vault. Each device counts its own, in its data folder,
//! and they go into the log with that device's next unlock.

use crate::vault::Vault;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The vault's document the log is kept in.
pub(crate) const DOC: &str = "unlocks";
/// The most it keeps, newest first: past that the oldest unlocks go, never a new passphrase or recovery code.
const KEEP: usize = 100;
/// An unlock this soon after the one before, from the same device and the same way, is folded into
/// that one: a phone opened again with Face ID each time it comes back would push everything else out.
const FOLD_MS: u64 = 30 * 60 * 1000;

/// What happened.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum What {
    Unlock,
    Passphrase,
    RecoveryCode,
}

/// How the person showed it was theirs.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum By {
    Passphrase,
    Recovery,
    /// The key this device keeps for the vault (Touch ID, Face ID, Windows Hello, the keyring).
    Device,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Event {
    /// Unix time in milliseconds.
    pub(crate) at: u64,
    pub(crate) what: What,
    pub(crate) by: By,
    /// For `By::Device`: "touchid", "faceid", "hello" or "none" (see `quick::method`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) how: String,
    /// The name the device gives itself.
    pub(crate) device: String,
    /// "mac", "iphone", "ipad", "windows" or "linux".
    pub(crate) kind: String,
    /// Wrong passphrases or recovery codes typed on this device since its last unlock.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub(crate) wrong_before: u32,
    /// How many unlocks this one stands for (see `FOLD_MS`); `at` is the latest.
    #[serde(default = "one", skip_serializing_if = "is_one")]
    pub(crate) times: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

fn one() -> u32 {
    1
}

fn is_one(n: &u32) -> bool {
    *n == 1
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The log, newest first, for showing: one that won't read says so (none yet is empty).
pub(crate) fn load(v: &Vault) -> Result<Vec<Event>, String> {
    match v.read_meta(DOC).map_err(|e| format!("the log of unlocks couldn't be read: {e}"))? {
        None => Ok(Vec::new()),
        Some(b) => serde_json::from_slice(&b).map_err(|e| format!("the log of unlocks couldn't be read: {e}")),
    }
}

/// The log, newest first, to add to. One that won't read is begun afresh: it only tells, it guards nothing.
pub(crate) fn read(v: &Vault) -> Vec<Event> {
    load(v).unwrap_or_default()
}

/// Note what just happened in the open vault, with this device's wrong tries since its last unlock;
/// those come back, to be said. One that can't be written (the drive read-only, say) is let go: it
/// never keeps the vault shut.
pub(crate) fn record(v: &Vault, what: What, by: By) -> u32 {
    let (device, kind) = device();
    let wrong_before = if what == What::Unlock { take_wrong(&v.root) } else { 0 };
    let how = if by == By::Device { crate::quick::method().to_string() } else { String::new() };
    let e = Event { at: now(), what, by, how, device, kind: kind.to_string(), wrong_before, times: 1 };
    if let Err(err) = write(v, e) {
        eprintln!("[unlocks] {err}");
    }
    wrong_before
}

fn write(v: &Vault, e: Event) -> Result<(), String> {
    let mut log = read(v);
    add(&mut log, e);
    v.write_meta(DOC, &serde_json::to_vec(&log).map_err(|e| e.to_string())?)
}

/// `e` at the top of the log, or folded into the unlock there (see `FOLD_MS`) unless wrong tries came
/// before it; past `KEEP`, the oldest unlocks go.
fn add(log: &mut Vec<Event>, e: Event) {
    if let Some(last) = log.first_mut()
        && e.what == What::Unlock
        && last.what == What::Unlock
        && e.wrong_before == 0
        && (last.by, &last.how, &last.device, &last.kind) == (e.by, &e.how, &e.device, &e.kind)
        && e.at.saturating_sub(last.at) < FOLD_MS
    {
        last.at = e.at;
        last.times += 1;
        return;
    }
    log.insert(0, e);
    while log.len() > KEEP {
        let Some(oldest) = log.iter().rposition(|e| e.what == What::Unlock) else { break };
        log.remove(oldest);
    }
}

/* ---------- wrong tries, on this device ---------- */

#[derive(Serialize, Deserialize, Default)]
struct Wrong {
    count: u32,
}

fn wrong_file() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = crate::local_data_dir();
    #[cfg(not(windows))]
    let base = crate::data_dir();
    base.map(|d| d.join("wrong-tries.json"))
}

/// By the library's name in the quick-unlock store (a hash: no path shows in the file).
fn wrong_counts(file: &Path) -> BTreeMap<String, Wrong> {
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// A wrong passphrase or recovery code typed here for the vault at `root`.
pub(crate) fn wrong_try(root: &Path) {
    if let Some(f) = wrong_file() {
        wrong_try_in(&f, root);
    }
}

fn wrong_try_in(file: &Path, root: &Path) {
    let mut all = wrong_counts(file);
    all.entry(crate::quick::root_name(root)).or_default().count += 1;
    if let Ok(b) = serde_json::to_vec(&all) {
        let _ = crate::fsx::write_atomic(file, &b);
    }
}

/// The wrong tries counted here for `root`, and the count cleared.
fn take_wrong(root: &Path) -> u32 {
    wrong_file().map(|f| take_wrong_in(&f, root)).unwrap_or(0)
}

fn take_wrong_in(file: &Path, root: &Path) -> u32 {
    let mut all = wrong_counts(file);
    let Some(w) = all.remove(&crate::quick::root_name(root)) else { return 0 };
    if let Ok(b) = serde_json::to_vec(&all) {
        let _ = crate::fsx::write_atomic(file, &b);
    }
    w.count
}

/* ---------- this device ---------- */

/// The name this device gives itself, and its kind.
pub(crate) fn device() -> (String, &'static str) {
    #[cfg(target_os = "macos")]
    {
        // The name Finder and Sharing show ("Kim's MacBook Air"), not the network's host name.
        let name = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|n| !n.is_empty());
        (name.or_else(host_name).unwrap_or_else(|| "Mac".into()), "mac")
    }
    #[cfg(target_os = "ios")]
    {
        // Apps are told only "iPhone" or "iPad" since iOS 16, not the name given in Settings.
        if ios_model().starts_with("iPad") { ("iPad".into(), "ipad") } else { ("iPhone".into(), "iphone") }
    }
    #[cfg(target_os = "windows")]
    {
        (std::env::var("COMPUTERNAME").ok().filter(|n| !n.is_empty()).or_else(host_name).unwrap_or_else(|| "Windows".into()), "windows")
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "windows")))]
    {
        (host_name().unwrap_or_else(|| "Linux".into()), "linux")
    }
}

#[cfg(not(target_os = "ios"))]
fn host_name() -> Option<String> {
    sysinfo::System::host_name().map(|n| n.trim_end_matches(".local").to_string()).filter(|n| !n.is_empty())
}

/// The model ("iPhone15,2", "iPad13,4"); in the Simulator, the one it plays.
#[cfg(target_os = "ios")]
fn ios_model() -> String {
    if let Ok(m) = std::env::var("SIMULATOR_MODEL_IDENTIFIER") {
        return m;
    }
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    // SAFETY: a NUL-terminated name, a buffer of `len` bytes and its length, as sysctlbyname asks.
    let ok = unsafe { libc::sysctlbyname(c"hw.machine".as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) } == 0;
    if !ok {
        return String::new();
    }
    String::from_utf8_lossy(&buf[..len]).trim_end_matches('\0').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("quire-unlocks-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn unlock(at: u64, by: By) -> Event {
        Event { at, what: What::Unlock, by, how: String::new(), device: "Test Mac".into(), kind: "mac".into(), wrong_before: 0, times: 1 }
    }

    #[test]
    fn unlocks_close_together_fold_into_one_and_changes_are_never_dropped() {
        let mut log = vec![];
        // Face ID each time the phone comes back, every ten minutes for a day: one line a gap of half an hour apart.
        for i in 0..6 * 24 {
            add(&mut log, Event { how: "faceid".into(), ..unlock(i * 10 * 60 * 1000, By::Device) });
        }
        assert_eq!((log.len(), log[0].times, log[0].at), (1, 144, 143 * 10 * 60 * 1000));
        // Another way, wrong tries before it, or a change in between: a line of its own.
        let t = log[0].at;
        add(&mut log, unlock(t + 1, By::Passphrase));
        add(&mut log, Event { wrong_before: 2, ..unlock(t + 2, By::Passphrase) });
        add(&mut log, Event { what: What::Passphrase, ..unlock(t + 3, By::Passphrase) });
        add(&mut log, unlock(t + 4, By::Passphrase));
        assert_eq!(log.iter().map(|e| e.times).collect::<Vec<_>>(), [1, 1, 1, 1, 144]);
        // Full: the oldest unlocks go, the change stays however old.
        for i in 1..=KEEP as u64 * 2 {
            add(&mut log, unlock(t + i * FOLD_MS, By::Passphrase));
        }
        assert_eq!(log.len(), KEEP);
        assert_eq!(log.iter().filter(|e| e.what == What::Passphrase).count(), 1);
        // Written as before this came: read as one unlock each.
        let old: Event = serde_json::from_str(r#"{"at":1,"what":"unlock","by":"passphrase","device":"Mac","kind":"mac"}"#).unwrap();
        assert_eq!(old.times, 1);
        assert!(!serde_json::to_string(&old).unwrap().contains("times"));
    }

    #[test]
    fn a_log_that_wont_read_says_so() {
        let root = tmp("unreadable");
        let v = Vault::create(&root, "a long enough passphrase").unwrap();
        assert!(load(&v).unwrap().is_empty(), "none yet is empty");
        v.write_meta(DOC, b"not a log").unwrap();
        assert!(load(&v).is_err());
        // Begun afresh by the next unlock, rather than keeping the vault shut.
        assert_eq!(record(&v, What::Unlock, By::Passphrase), 0);
        assert_eq!(load(&v).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn wrong_tries_are_counted_per_vault_and_taken_once() {
        let d = tmp("wrong");
        let f = d.join("wrong-tries.json");
        let (a, b) = (d.join("a"), d.join("b"));
        wrong_try_in(&f, &a);
        wrong_try_in(&f, &a);
        wrong_try_in(&f, &b);
        assert_eq!(take_wrong_in(&f, &a), 2);
        assert_eq!(take_wrong_in(&f, &a), 0, "cleared once taken");
        assert_eq!(take_wrong_in(&f, &b), 1);
        assert!(!std::fs::read_to_string(&f).unwrap().contains(&*a.to_string_lossy()), "no path in the file");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_log_is_kept_in_the_vault_newest_first_and_capped() {
        let root = tmp("log");
        let v = Vault::create(&root, "a long enough passphrase").unwrap();
        assert!(read(&v).is_empty());
        for i in 0..KEEP as u64 + 5 {
            write(&v, unlock(i * FOLD_MS, By::Passphrase)).unwrap();
        }
        record(&v, What::Passphrase, By::Device);
        let log = load(&v).unwrap();
        assert_eq!(log.len(), KEEP);
        assert_eq!((log[0].what, log[0].by), (What::Passphrase, By::Device));
        assert_eq!(log[1].at, (KEEP as u64 + 4) * FOLD_MS, "newest first");
        // Encrypted with the rest: the device's name shows nowhere in the clear.
        for e in std::fs::read_dir(root.join(".vault/meta")).unwrap().flatten() {
            assert!(std::fs::read(e.path()).unwrap().windows(8).all(|w| w != b"Test Mac"));
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}

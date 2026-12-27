//! Quick unlock: the vault's data key is kept on this computer, and the app asks
//! the user to confirm before it reads it.
//!
//! - macOS: a generic password in the user's Keychain (another app reading it is
//!   asked about by the system); the app's own prompt before it reads it is Touch
//!   ID or the login password, through LocalAuthentication.
//! - iOS: a Keychain item for this device alone, which the system itself only
//!   gives out after Face ID or the passcode.
//! - Windows: a file under the app's Local AppData folder (it stays on this
//!   computer), the key sealed by Windows to this user's account (DPAPI): other
//!   users, and the file copied elsewhere, can't read it; a program running as
//!   this user could ask Windows to open it. The app's prompt before it reads it
//!   is Windows Hello (UserConsentVerifier), a check the app makes, not part of
//!   the sealing.
//! - Linux: a file only this user can read (0600) in the app's data folder, the
//!   key in hex; there is no standard prompt, so any program running as this
//!   user can read it: "unlock without passphrase on this computer", gated by the
//!   login session alone.
//!
//! The passphrase and recovery code stay valid; this is a convenience slot
//! that lives only on this computer. As a proof that the open vault is the person's (before its
//! passphrase or recovery code changes) the key is let out after Touch ID or Face ID alone, never the
//! login password or the passcode, and not at all on Windows or Linux (`proves_owner`).

use std::path::Path;
#[cfg(not(target_os = "ios"))]
use std::path::PathBuf;
use zeroize::Zeroizing;

/// Where remembered keys live on Linux and Windows (`quick-unlock`): the app's data folder (0700, its
/// files 0600) on Linux, its Local AppData folder on Windows. On macOS this is only where earlier
/// versions kept them: a key found here is moved into the Keychain the next time it is used, and the
/// file deleted.
#[cfg(not(target_os = "ios"))]
fn store_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let base = crate::local_data_dir();
    #[cfg(not(windows))]
    let base = crate::data_dir();
    let dir = base.ok_or("the app's data folder isn't known yet")?.join("quick-unlock");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// What a library is known by in the store: on iOS a drive's path changes between times it is
/// plugged in; the folder's name doesn't.
fn named(root: &Path) -> String {
    #[cfg(target_os = "ios")]
    let root = Path::new(root.file_name().unwrap_or(root.as_os_str()));
    root.to_string_lossy().into_owned()
}

/// A library's name in the store: a hash of its path, so the path itself shows nowhere (not in a file
/// name, not in Keychain Access). SHA-256, the same from one build of the app to the next.
pub(crate) fn root_name(root: &Path) -> String {
    use sha2::Digest;
    format!("vault-{}", hex::encode(&sha2::Sha256::digest(named(root).as_bytes())[..8]))
}

/// The name 1.0.0 and earlier gave a library: Rust's own hasher, which a newer compiler may change.
/// A key kept under it moves to `root_name` as it is next used.
fn old_root_name(root: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    named(root).hash(&mut h);
    format!("vault-{:016x}", h.finish())
}

/// The key file; one under the name from before is renamed to it first. On Windows, one 1.0.0 kept
/// in the clear under Roaming AppData comes here, sealed, and the old one goes.
#[cfg(not(target_os = "ios"))]
fn key_file(root: &Path) -> Result<PathBuf, String> {
    let dir = store_dir()?;
    let p = dir.join(format!("{}.key", root_name(root)));
    let old = dir.join(format!("{}.key", old_root_name(root)));
    if !p.exists() && old.is_file() {
        let _ = std::fs::rename(&old, &p);
    }
    #[cfg(windows)]
    if !p.exists()
        && let Some(roaming) = crate::data_dir().map(|d| d.join("quick-unlock"))
    {
        for from in [roaming.join(format!("{}.key", root_name(root))), roaming.join(format!("{}.key", old_root_name(root)))] {
            let Ok(plain) = std::fs::read(&from).map(Zeroizing::new) else { continue };
            // One that won't move stays where it was (never in the way of remembering afresh).
            match decode_key(plain.trim_ascii()).map(Zeroizing::new).and_then(|key| write_key_file(&p, &key)) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&from);
                }
                Err(e) => eprintln!("[quick unlock] {e}"),
            }
            break;
        }
    }
    Ok(p)
}

/// The key a file holds, hex-encoded as `remember_in_file` wrote it.
#[cfg(not(any(target_os = "ios", windows)))]
fn read_key_file(p: &Path) -> Result<[u8; 32], String> {
    let hex_key = Zeroizing::new(std::fs::read_to_string(p).map_err(|e| e.to_string())?);
    decode_key(hex_key.trim().as_bytes())
}

/// The key a file holds, sealed by Windows to this user. One 1.0.0 wrote in the clear (hex) is read
/// once and sealed in its place.
#[cfg(windows)]
fn read_key_file(p: &Path) -> Result<[u8; 32], String> {
    let stored = Zeroizing::new(std::fs::read(p).map_err(|e| e.to_string())?);
    if let Ok(key) = decode_key(stored.trim_ascii()) {
        if let Err(e) = write_key_file(p, &key) {
            eprintln!("[quick unlock] {e}");
        }
        return Ok(key);
    }
    let opened = crate::dpapi::unprotect(&stored)?;
    let mut key = [0u8; 32];
    if opened.len() != key.len() {
        return Err("stored key is corrupted".into());
    }
    key.copy_from_slice(&opened);
    Ok(key)
}

/// A key into its file: sealed by Windows to this user (DPAPI) on Windows, its hex elsewhere; for this
/// user alone either way (`fsx::write_private`).
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn write_key_file(p: &Path, key: &[u8; 32]) -> Result<(), String> {
    #[cfg(windows)]
    let stored = Zeroizing::new(crate::dpapi::protect(key)?);
    #[cfg(not(windows))]
    let stored = Zeroizing::new(hex::encode(key).into_bytes());
    crate::fsx::write_private(p, &stored).map_err(|e| format!("could not store the key: {e}"))
}

/// The key from its hex; what held it on the way is wiped.
fn decode_key(hex_key: &[u8]) -> Result<[u8; 32], String> {
    let bytes = Zeroizing::new(hex::decode(hex_key).map_err(|_| "stored key is corrupted".to_string())?);
    if bytes.len() != 32 {
        return Err("stored key is corrupted".into());
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes);
    Ok(key)
}

/// The key into its file (`write_key_file`).
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn remember_in_file(root: &Path, key: &[u8; 32]) -> Result<(), String> {
    write_key_file(&key_file(root)?, key)
}

/// The key file gone, if there was one.
#[cfg(not(target_os = "ios"))]
fn forget_file(root: &Path) -> Result<(), String> {
    let p = key_file(root)?;
    match std::fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// What the current platform can offer, for the UI.
pub fn method() -> &'static str {
    if cfg!(target_os = "macos") {
        "touchid"
    } else if cfg!(target_os = "ios") {
        "faceid"
    } else if cfg!(target_os = "windows") {
        "hello"
    } else {
        "none"
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn is_remembered(root: &Path) -> bool {
    key_file(root).map(|p| p.is_file()).unwrap_or(false)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn remember(root: &Path, key: &[u8; 32]) -> Result<(), String> {
    remember_in_file(root, key)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn forget(root: &Path) -> Result<(), String> {
    forget_file(root)
}

/// Prompt the user, then return the stored key.
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn unlock(root: &Path, reason: &str) -> Result<[u8; 32], String> {
    let p = key_file(root)?;
    if !p.is_file() {
        return Err("this folder is not remembered on this computer".into());
    }
    authenticate(reason)?;
    read_key_file(&p)
}

/// The Keychain item a library's key is kept under: one service for the app, the account naming the
/// library as the key file did. The item is only read after the authentication prompt; whether it is
/// there is asked without reading it, which the Keychain allows without asking anything.
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "Quire quick unlock";

/// The Keychain's "no such item" status.
#[cfg(target_os = "macos")]
const ITEM_NOT_FOUND: i32 = -25300;

#[cfg(target_os = "macos")]
fn in_service(service: &str, account: &str) -> bool {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    // Attributes only: the secret itself is read in `unlock`, after the prompt.
    ItemSearchOptions::new().class(ItemClass::generic_password()).service(service).account(account).load_attributes(true).limit(Limit::Max(1)).search().is_ok_and(|found| !found.is_empty())
}

/// Where a library's key may be in the Keychain: Quire's service, then Media Sorter's from before the
/// rename, each under the library's name and the one from before (all moved on the next unlock).
#[cfg(target_os = "macos")]
fn keychain_places(root: &Path) -> [(&'static str, String); 4] {
    let (new, old) = (root_name(root), old_root_name(root));
    [(KEYCHAIN_SERVICE, new.clone()), (KEYCHAIN_SERVICE, old.clone()), (crate::formerly::KEYCHAIN_SERVICE, new), (crate::formerly::KEYCHAIN_SERVICE, old)]
}

#[cfg(target_os = "macos")]
fn in_keychain(root: &Path) -> Option<(&'static str, String)> {
    keychain_places(root).into_iter().find(|(service, account)| in_service(service, account))
}

/// Remove an item; one that isn't there is fine.
#[cfg(target_os = "macos")]
fn delete_item(service: &str, account: &str) -> Result<(), String> {
    match security_framework::passwords::delete_generic_password(service, account) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ITEM_NOT_FOUND => Ok(()),
        Err(e) => Err(format!("could not remove the key from the Keychain: {e}")),
    }
}

#[cfg(target_os = "macos")]
pub fn is_remembered(root: &Path) -> bool {
    in_keychain(root).is_some() || key_file(root).map(|p| p.is_file()).unwrap_or(false)
}

#[cfg(target_os = "macos")]
pub fn remember(root: &Path, key: &[u8; 32]) -> Result<(), String> {
    // Hex, as the file held it: what Keychain Access shows is a plain string.
    security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, &root_name(root), Zeroizing::new(hex::encode(key)).as_bytes()).map_err(|e| format!("could not store the key in the Keychain: {e}"))?;
    // Any key from before (a file, Media Sorter's item, one under the old name): Quire's item holds it now.
    for (service, account) in keychain_places(root).into_iter().skip(1) {
        if let Err(e) = delete_item(service, &account) {
            eprintln!("[quick unlock] {e}");
        }
    }
    forget_file(root)
}

#[cfg(target_os = "macos")]
pub fn forget(root: &Path) -> Result<(), String> {
    for (service, account) in keychain_places(root) {
        delete_item(service, &account)?;
    }
    forget_file(root)
}

/// Prompt the user, then return the stored key.
#[cfg(target_os = "macos")]
pub fn unlock(root: &Path, reason: &str) -> Result<[u8; 32], String> {
    key_after(root, || authenticate(reason))
}

/// The stored key once `check` lets it out. A key an earlier version kept in a file, or under Media
/// Sorter's Keychain service, goes into Quire's Keychain item here and the old one is deleted, so a
/// library remembered before stays remembered.
#[cfg(target_os = "macos")]
fn key_after(root: &Path, check: impl FnOnce() -> Result<(), String>) -> Result<[u8; 32], String> {
    let old_file = key_file(root)?;
    let found = in_keychain(root);
    if found.is_none() && !old_file.is_file() {
        return Err("this folder is not remembered on this computer".into());
    }
    check()?;
    if old_file.is_file() {
        let key = read_key_file(&old_file)?;
        // The move into the Keychain failing is no reason to keep the user out: the file stays, and
        // the move is tried again next time.
        if let Err(e) = remember(root, &key) {
            eprintln!("[quick unlock] {e}");
        }
        return Ok(key);
    }
    let Some((service, account)) = found else { return Err("this folder is not remembered on this computer".into()) };
    let stored = Zeroizing::new(security_framework::passwords::get_generic_password(service, &account).map_err(|e| format!("could not read the key from the Keychain: {e}"))?);
    let key = decode_key(&stored)?;
    // From before (Media Sorter's service, the old name): moved, and a move that fails is tried
    // again next time, as with the file.
    if (service, account.as_str()) != (KEYCHAIN_SERVICE, root_name(root).as_str())
        && let Err(e) = remember(root, &key)
    {
        eprintln!("[quick unlock] {e}");
    }
    Ok(key)
}

#[cfg(target_os = "ios")]
const KEYCHAIN_SERVICE: &str = "Quire quick unlock";

/// The Keychain's "no such item" status.
#[cfg(target_os = "ios")]
const ITEM_NOT_FOUND: i32 = -25300;

/// The Keychain's "it would have to ask" status: the item is there.
#[cfg(target_os = "ios")]
const WOULD_ASK: i32 = -25308;

#[cfg(target_os = "ios")]
pub fn is_remembered(root: &Path) -> bool {
    use core_foundation::base::{CFType, TCFType};
    use objc2_local_authentication::LAContext;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    // Asked each time the vault is looked at: this context may not bring up Face ID, only unlocking does.
    // SAFETY: an LAContext made here; an Objective-C object is a CFType, retained by `wrap_under_get_rule` for the search.
    let quiet = unsafe {
        let ctx = LAContext::new();
        ctx.setInteractionNotAllowed(true);
        CFType::wrap_under_get_rule((&*ctx as *const LAContext).cast())
    };
    [root_name(root), old_root_name(root)].iter().any(|account| match ItemSearchOptions::new().class(ItemClass::generic_password()).service(KEYCHAIN_SERVICE).account(account).load_attributes(true).limit(Limit::Max(1)).local_authentication_context(Some(quiet.clone())).search() {
        Ok(found) => !found.is_empty(),
        Err(e) => e.code() == WOULD_ASK,
    })
}

/// For this device alone (never in a backup), and only while it has a passcode.
#[cfg(target_os = "ios")]
pub fn remember(root: &Path, key: &[u8; 32]) -> Result<(), String> {
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::passwords::{AccessControlOptions, PasswordOptions, set_generic_password_options};
    forget(root)?;
    let mut options = PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, &root_name(root));
    options.set_access_control(SecAccessControl::create_with_protection(Some(ProtectionMode::AccessibleWhenPasscodeSetThisDeviceOnly), AccessControlOptions::USER_PRESENCE.bits()).map_err(|e| e.to_string())?);
    set_generic_password_options(Zeroizing::new(hex::encode(key)).as_bytes(), options).map_err(|e| format!("could not store the key in the Keychain: {e}"))
}

/// Under the library's name and the one from before.
#[cfg(target_os = "ios")]
pub fn forget(root: &Path) -> Result<(), String> {
    for account in [root_name(root), old_root_name(root)] {
        match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, &account) {
            Ok(()) => {}
            Err(e) if e.code() == ITEM_NOT_FOUND => {}
            Err(e) => return Err(format!("could not remove the key from the Keychain: {e}")),
        }
    }
    Ok(())
}

/// The system asks for Face ID or the passcode as the item is read. One kept under the name from
/// before moves to the library's name (a move that fails is tried again next time).
#[cfg(target_os = "ios")]
pub fn unlock(root: &Path, _reason: &str) -> Result<[u8; 32], String> {
    use security_framework::passwords::{PasswordOptions, generic_password};
    let read = |account: &str| generic_password(PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, account)).map(Zeroizing::new);
    let stored = match read(&root_name(root)) {
        Err(e) if e.code() == ITEM_NOT_FOUND => {
            let stored = read(&old_root_name(root)).map_err(|e| format!("could not read the key from the Keychain: {e}"))?;
            let key = decode_key(&stored)?;
            if let Err(e) = remember(root, &key) {
                eprintln!("[quick unlock] {e}");
            }
            return Ok(key);
        }
        stored => stored.map_err(|e| format!("could not read the key from the Keychain: {e}"))?,
    };
    decode_key(&stored)
}

/// Confirm the user before storing a key (same prompt as unlocking).
pub fn authenticate_for_setup() -> Result<(), String> {
    authenticate("remember this vault on this computer")
}


/// Biometrics or the account password: the system picks the available one.
#[cfg(target_os = "macos")]
fn authenticate(reason: &str) -> Result<(), String> {
    use objc2_local_authentication::LAPolicy;
    evaluate(LAPolicy::DeviceOwnerAuthentication, reason, "Use passphrase", "this Mac cannot authenticate the user").map(drop)
}

/// The system's prompt for `policy`, waited for (two minutes at most). The context comes back once it
/// is answered: it was kept alive the while, as the system cancels a prompt whose context goes.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn evaluate(policy: objc2_local_authentication::LAPolicy, reason: &str, cancel: &str, cannot: &str) -> Result<objc2::rc::Retained<objc2_local_authentication::LAContext>, String> {
    use block2::RcBlock;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc::channel;

    let (tx, rx) = channel::<Result<(), String>>();
    // SAFETY: LocalAuthentication's calls on an LAContext made here and kept alive for them; the reply
    // block is a heap block the system retains until it calls it, and it reads `error` only after
    // checking it isn't null (the framework passes a valid NSError or null).
    let ctx = unsafe {
        let ctx = LAContext::new();
        ctx.setLocalizedCancelTitle(Some(&NSString::from_str(cancel)));
        if policy == LAPolicy::DeviceOwnerAuthenticationWithBiometrics {
            // A finger or a face alone: no "Use Password…" button on the prompt.
            ctx.setLocalizedFallbackTitle(Some(&NSString::from_str("")));
        }
        if let Err(e) = ctx.canEvaluatePolicy_error(policy) {
            return Err(format!("{cannot}: {}", e.localizedDescription()));
        }
        let block = RcBlock::new(move |ok: objc2::runtime::Bool, error: *mut NSError| {
            let res = if ok.as_bool() {
                Ok(())
            } else if error.is_null() {
                Err("authentication failed".to_string())
            } else {
                Err((*error).localizedDescription().to_string())
            };
            let _ = tx.send(res);
        });
        ctx.evaluatePolicy_localizedReason_reply(policy, &NSString::from_str(reason), &block);
        ctx
    };
    rx.recv_timeout(std::time::Duration::from_secs(120)).map_err(|_| "authentication timed out".to_string())??;
    Ok(ctx)
}

/// Whether this device's key may show the vault is the person's before its passphrase or recovery code
/// changes: only where the system can ask for a finger or a face alone (Touch ID, Face ID). A login
/// password or a phone's passcode, which someone may have watched being typed, is not enough for that.
/// So not on Windows (Windows Hello always takes the PIN as well), nor on Linux (nothing is asked at
/// all): the passphrase or the recovery code shows it there.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn proves_owner() -> bool {
    use objc2_local_authentication::{LAContext, LAPolicy};
    // SAFETY: an LAContext made here, only asked whether it could; nothing is shown.
    unsafe { LAContext::new().canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics).is_ok() }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn proves_owner() -> bool {
    false
}

/// The prompt for a finger or a face alone, never a password or passcode instead.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn biometrics(reason: &str) -> Result<objc2::rc::Retained<objc2_local_authentication::LAContext>, String> {
    use objc2_local_authentication::LAPolicy;
    let cannot = if cfg!(target_os = "ios") { "Face ID can't be used for this" } else { "Touch ID can't be used for this on this Mac" };
    evaluate(LAPolicy::DeviceOwnerAuthenticationWithBiometrics, reason, "Cancel", cannot)
}

/// The stored key, as a proof that the open vault is the person's (see `proves_owner`): after Touch ID
/// alone.
#[cfg(target_os = "macos")]
pub fn key_for_proof(root: &Path, reason: &str) -> Result<[u8; 32], String> {
    key_after(root, || biometrics(reason).map(drop))
}

/// The stored key, as a proof that the open vault is the person's (see `proves_owner`): Face ID is
/// asked first, and the item is read with the context it was answered in, which may ask nothing more
/// (the Keychain alone would take the passcode too).
#[cfg(target_os = "ios")]
pub fn key_for_proof(root: &Path, reason: &str) -> Result<[u8; 32], String> {
    use core_foundation::base::{CFType, TCFType};
    use objc2_local_authentication::LAContext;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit, SearchResult};
    let ctx = biometrics(reason)?;
    // SAFETY: the LAContext Face ID was answered in, kept alive by `ctx`; an Objective-C object is a
    // CFType, retained by `wrap_under_get_rule` for the search.
    let answered = unsafe {
        ctx.setInteractionNotAllowed(true);
        CFType::wrap_under_get_rule((&*ctx as *const LAContext).cast())
    };
    for account in [root_name(root), old_root_name(root)] {
        let found = ItemSearchOptions::new().class(ItemClass::generic_password()).service(KEYCHAIN_SERVICE).account(&account).load_data(true).limit(Limit::Max(1)).local_authentication_context(Some(answered.clone())).search();
        match found {
            Ok(found) => {
                if let Some(SearchResult::Data(stored)) = found.into_iter().next() {
                    return decode_key(&Zeroizing::new(stored));
                }
            }
            Err(e) if e.code() == ITEM_NOT_FOUND => {}
            Err(e) if e.code() == WOULD_ASK => return Err("the Keychain asked for more than Face ID: use the passphrase or the recovery code".into()),
            Err(e) => return Err(format!("could not read the key from the Keychain: {e}")),
        }
    }
    Err("this folder is not remembered on this device".into())
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn key_for_proof(_root: &Path, _reason: &str) -> Result<[u8; 32], String> {
    Err("only Touch ID or Face ID can show it's you this way: use the passphrase or the recovery code".into())
}

#[cfg(target_os = "windows")]
fn authenticate(reason: &str) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability};
    let avail = UserConsentVerifier::CheckAvailabilityAsync().map_err(|e| e.to_string())?.join().map_err(|e| e.to_string())?;
    if avail != UserConsentVerifierAvailability::Available {
        return Err("Windows Hello is not set up on this computer".into());
    }
    let res = UserConsentVerifier::RequestVerificationAsync(&HSTRING::from(reason)).map_err(|e| e.to_string())?.join().map_err(|e| e.to_string())?;
    if res == UserConsentVerificationResult::Verified {
        Ok(())
    } else {
        Err("Windows Hello did not verify".into())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn authenticate(_reason: &str) -> Result<(), String> {
    // No portable local-authentication API on Linux desktops; the login session is the gate. On iOS
    // the Keychain asks, as the key is read.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn a_librarys_name_in_the_store_stays_the_same_and_shows_no_path() {
        let root = Path::new("/Volumes/Drive/Library");
        let name = root_name(root);
        // Fixed: a newer build of the app finds the key under the same name.
        assert_eq!(name, "vault-1a6ee4f8ceda13a1");
        assert!(!name.contains("Library") && name != old_root_name(root));
        assert_ne!(name, root_name(Path::new("/Volumes/Drive/Other")));
    }

    #[test]
    fn a_stored_key_comes_back_whole_and_a_broken_one_is_refused() {
        let key = [7u8; 32];
        assert_eq!(decode_key(hex::encode(key).as_bytes()).unwrap(), key);
        assert!(decode_key(b"abcd").is_err() && decode_key(b"not hex").is_err());
    }
}

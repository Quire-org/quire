//! Signing in to GitHub, so a plugin in a private repository can be installed and updated. GitHub's
//! device flow: the app shows a short code, the user approves it on github.com, and the app is
//! told. The sign-in is read-only and only reaches the repositories the user chose for the GitHub App.
//! Its token is renewed as it runs out (`token`); one GitHub won't take or renew any more is forgotten,
//! and the user is asked to sign in again (`signed_in`).
//! Kept in the Keychain on Apple's systems (on iOS for this device alone); on Linux in a file only this
//! user can read (0600, so any program running as this user can); on Windows in a file under the app's
//! Local AppData folder, which stays on this computer, sealed by Windows to this user's account (see
//! `dpapi`).

use serde::{Deserialize, Serialize};

/// The GitHub App Quire signs in with (its client ID, which isn't a secret).
const CLIENT_ID: &str = "Iv23liMXz4pdUWz35abv";

/// What the sign-in is kept as. A GitHub App's sign-in runs out (after 8 hours, when the app is set up
/// so): it then comes with a token to get a new one with, good for months. Times in seconds since 1970.
#[derive(Serialize, Deserialize)]
struct Kept {
    token: String,
    login: String,
    /// When `token` runs out; none when it doesn't.
    #[serde(default)]
    expires: Option<u64>,
    #[serde(default)]
    refresh: Option<String>,
    /// When `refresh` runs out; none when it doesn't (or isn't known).
    #[serde(default)]
    refresh_expires: Option<u64>,
}

/// What GitHub's answer to a request made with the sign-in's token is turned into when it refuses the
/// token (HTTP 401), and what is said once a new one can't be had: the sign-in is forgotten then.
pub const SIGN_IN_AGAIN: &str = "GitHub no longer accepts the sign-in: sign in to GitHub again (Settings → Plugins)";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub login: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    #[serde(alias = "user_code")]
    pub user_code: String,
    #[serde(alias = "verification_uri")]
    pub verification_uri: String,
    #[serde(alias = "device_code")]
    pub device_code: String,
    /// Seconds to wait between asking whether it was approved.
    pub interval: u64,
    #[serde(alias = "expires_in")]
    pub expires_in: u64,
}

/// How the sign-in stands, when asked.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Checked {
    Waiting,
    /// Asked too soon: wait longer between asking.
    Slower,
    Done,
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().user_agent(concat!("Quire/", env!("CARGO_PKG_VERSION"))).timeout(std::time::Duration::from_secs(30)).build().map_err(|e| e.to_string())
}

/// Signed in as whom, judged here without asking GitHub: a sign-in whose token ran out with no way to a
/// new one is no sign-in.
pub fn status() -> Status {
    Status { login: read().filter(|k| standing(k, now()) != Standing::Over).map(|k| k.login) }
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// How long before its end a token is renewed, so one doesn't run out on the way.
const RENEW_BEFORE: u64 = 5 * 60;

#[derive(Debug, PartialEq)]
enum Standing {
    Good,
    /// Run out, or about to: a new one is to be had.
    Renew,
    /// Run out, and no new one to be had.
    Over,
}

fn standing(k: &Kept, now: u64) -> Standing {
    match k.expires {
        Some(at) if now + RENEW_BEFORE >= at => match (&k.refresh, k.refresh_expires) {
            (Some(_), Some(until)) if now >= until => Standing::Over,
            (Some(_), _) => Standing::Renew,
            (None, _) if now >= at => Standing::Over,
            (None, _) => Standing::Good,
        },
        _ => Standing::Good,
    }
}

/// Held while the sign-in is read, renewed or changed: a token is renewed with a code good for one use,
/// so two requests renewing at once would leave the second refused, and the reader signed out.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn turn() -> std::sync::MutexGuard<'static, ()> {
    TURN.lock().unwrap_or_else(|p| p.into_inner())
}

/// The sign-in's token, renewed first when it has run out or is about to; none when there is no sign-in
/// (or one GitHub has said no to renewing, which is forgotten).
fn token() -> Option<String> {
    let _turn = turn();
    let kept = read()?;
    match standing(&kept, now()) {
        Standing::Good => Some(kept.token),
        Standing::Over => {
            let _ = forget();
            None
        }
        // Not renewed for now (GitHub out of reach): the old one is tried, and GitHub says.
        Standing::Renew => match renew(&kept) {
            Renewed::Token(t) => Some(t),
            Renewed::Refused => None,
            Renewed::NotNow => Some(kept.token),
        },
    }
}

/// A token in place of one GitHub refused: the one another request has renewed it to meanwhile, or a new one.
fn instead_of(refused: &str) -> Renewed {
    let _turn = turn();
    match read() {
        Some(k) if k.token != refused => Renewed::Token(k.token),
        Some(k) => renew(&k),
        None => Renewed::Refused,
    }
}

enum Renewed {
    Token(String),
    /// GitHub won't give a new one: the sign-in is forgotten.
    Refused,
    /// GitHub is out of reach, or has trouble of its own: the sign-in stays.
    NotNow,
}

/// A new token for the sign-in, with the token it came with for that, kept in place of the old. Called
/// with the turn taken.
fn renew(kept: &Kept) -> Renewed {
    let Some(refresh) = kept.refresh.as_deref() else {
        let _ = forget();
        return Renewed::Refused;
    };
    let sent = client().and_then(|http| {
        http.post("https://github.com/login/oauth/access_token")
            .header("Accept", "application/json")
            .form(&[("client_id", CLIENT_ID), ("grant_type", "refresh_token"), ("refresh_token", refresh)])
            .send()
            .map_err(|e| e.to_string())
    });
    let answer: TokenAnswer = match sent.and_then(|r| r.json().map_err(|e| e.to_string())) {
        Ok(a) => a,
        Err(_) => return Renewed::NotNow,
    };
    let refused = says_no(&answer);
    match kept_from(answer, kept.login.clone(), now()) {
        Some(new) => {
            // Used now even when it couldn't be kept: the next time renews again.
            if let Err(e) = write(&new) {
                eprintln!("[github] {e}");
            }
            Renewed::Token(new.token)
        }
        None if refused => {
            let _ = forget();
            Renewed::Refused
        }
        None => Renewed::NotNow,
    }
}

/// Whether GitHub's answer says the sign-in can't be renewed any more, rather than that something went
/// wrong this time.
fn says_no(answer: &TokenAnswer) -> bool {
    answer.access_token.is_none() && matches!(answer.error.as_deref(), Some("bad_refresh_token" | "invalid_grant"))
}

/// What to keep from GitHub's answer with a token, for `login`; none when it gave no token.
fn kept_from(answer: TokenAnswer, login: String, now: u64) -> Option<Kept> {
    Some(Kept {
        token: answer.access_token?,
        login,
        expires: answer.expires_in.map(|s| now + s),
        refresh: answer.refresh_token,
        refresh_expires: answer.refresh_token_expires_in.map(|s| now + s),
    })
}

/// `ask` with the sign-in's token; none when there is no sign-in. When GitHub refuses the token
/// (`ask` gives `SIGN_IN_AGAIN`), a new one is had and asked with once; when none can be had, or that
/// is refused too, the sign-in is forgotten, and Settings shows it signed out.
pub fn signed_in<T>(ask: impl Fn(&str) -> Result<T, String>) -> Option<Result<T, String>> {
    let token = token()?;
    Some(match ask(&token) {
        Err(e) if e == SIGN_IN_AGAIN => match instead_of(&token) {
            Renewed::Token(t) => ask(&t).inspect_err(|e| {
                if e == SIGN_IN_AGAIN {
                    let _turn = turn();
                    if read().is_some_and(|k| k.token == t) {
                        let _ = forget();
                    }
                }
            }),
            Renewed::NotNow => Err("could not reach GitHub to renew the sign-in".into()),
            Renewed::Refused => Err(e),
        },
        other => other,
    })
}

pub fn start() -> Result<Started, String> {
    let resp = client()?.post("https://github.com/login/device/code").header("Accept", "application/json").form(&[("client_id", CLIENT_ID)]).send().map_err(|e| format!("could not reach GitHub: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub answered HTTP {}", resp.status().as_u16()));
    }
    resp.json().map_err(|e| format!("GitHub's answer: {e}"))
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: Option<String>,
    /// Seconds: given when the GitHub App's sign-ins run out, with the token to renew them with.
    expires_in: Option<u64>,
    refresh_token: Option<String>,
    refresh_token_expires_in: Option<u64>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct User {
    login: String,
}

pub fn check(device_code: &str) -> Result<Checked, String> {
    let http = client()?;
    let answer: TokenAnswer = http
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .form(&[("client_id", CLIENT_ID), ("device_code", device_code), ("grant_type", "urn:ietf:params:oauth:grant-type:device_code")])
        .send()
        .map_err(|e| format!("could not reach GitHub: {e}"))?
        .json()
        .map_err(|e| format!("GitHub's answer: {e}"))?;
    match (answer.access_token.clone(), answer.error.as_deref()) {
        (Some(token), _) => {
            let user: User = http.get("https://api.github.com/user").header("Accept", "application/vnd.github+json").bearer_auth(&token).send().map_err(|e| format!("could not reach GitHub: {e}"))?.json().map_err(|e| format!("GitHub's answer: {e}"))?;
            let _turn = turn();
            write(&kept_from(answer, user.login, now()).expect("it has a token"))?;
            Ok(Checked::Done)
        }
        (None, Some("authorization_pending")) => Ok(Checked::Waiting),
        (None, Some("slow_down")) => Ok(Checked::Slower),
        (None, Some("expired_token")) => Err("the code ran out before it was approved: start again".into()),
        (None, Some("access_denied")) => Err("the sign-in was turned down on GitHub".into()),
        (None, other) => Err(format!("GitHub refused the sign-in: {}", other.unwrap_or("no reason given"))),
    }
}

/// A repository a plugin could be added from.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    #[serde(alias = "full_name")]
    pub full_name: String,
    pub private: bool,
    pub description: Option<String>,
    #[serde(alias = "html_url")]
    pub html_url: String,
}

#[derive(Deserialize)]
struct Installations {
    installations: Vec<Installation>,
}

#[derive(Deserialize)]
struct Installation {
    id: u64,
}

#[derive(Deserialize)]
struct InstalledRepos {
    repositories: Vec<Repo>,
}

#[derive(Deserialize)]
struct Found {
    items: Vec<Repo>,
}

/// How many repositories GitHub gives to the page, and how many pages of an account's are read at most.
const PER_PAGE: usize = 100;
const MOST_PAGES: usize = 10;

fn ask<T: serde::de::DeserializeOwned>(http: &reqwest::blocking::Client, token: &str, path: &str, query: &[(&str, String)]) -> Result<T, String> {
    let resp = http.get(format!("https://api.github.com{path}")).header("Accept", "application/vnd.github+json").bearer_auth(token).query(query).send().map_err(|e| format!("could not reach GitHub: {e}"))?;
    match resp.status().as_u16() {
        401 => Err(SIGN_IN_AGAIN.into()),
        403 | 429 => Err("GitHub asks to wait a moment before searching again".into()),
        code if !(200..300).contains(&code) => Err(format!("GitHub answered HTTP {code}")),
        _ => resp.json().map_err(|e| format!("GitHub's answer: {e}")),
    }
}

/// Every repository the sign-in reaches, private ones too: those of the accounts the GitHub App is installed on.
pub fn my_repos() -> Result<Vec<Repo>, String> {
    let http = client()?;
    signed_in(|token| {
        let accounts: Installations = ask(&http, token, "/user/installations", &[("per_page", PER_PAGE.to_string())])?;
        let mut all = Vec::new();
        for account in accounts.installations {
            for page in 1..=MOST_PAGES {
                let got: InstalledRepos = ask(&http, token, &format!("/user/installations/{}/repositories", account.id), &[("per_page", PER_PAGE.to_string()), ("page", page.to_string())])?;
                let last = got.repositories.len() < PER_PAGE;
                all.extend(got.repositories);
                if last {
                    break;
                }
            }
        }
        Ok(all)
    })
    .unwrap_or_else(|| Err(NOT_SIGNED_IN.into()))
}

/// GitHub's search by name: public repositories, and private ones the sign-in reaches.
pub fn search_repos(words: &str) -> Result<Vec<Repo>, String> {
    let http = client()?;
    let found: Found = signed_in(|token| ask(&http, token, "/search/repositories", &[("q", format!("{words} in:name")), ("per_page", "30".to_string())])).unwrap_or_else(|| Err(NOT_SIGNED_IN.into()))?;
    Ok(found.items)
}

/// Signed out: the sign-in is no longer kept here.
pub fn sign_out() -> Result<(), String> {
    let _turn = turn();
    forget()
}

const NOT_SIGNED_IN: &str = "not signed in to GitHub (Settings → Plugins)";

fn read() -> Option<Kept> {
    serde_json::from_slice(&load()?).ok()
}

fn write(kept: &Kept) -> Result<(), String> {
    save(&serde_json::to_vec(kept).map_err(|e| e.to_string())?)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
const SERVICE: &str = "Quire GitHub sign-in";
#[cfg(any(target_os = "macos", target_os = "ios"))]
const ACCOUNT: &str = "github";
/// The Keychain's "no such item" status.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const ITEM_NOT_FOUND: i32 = -25300;

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn load() -> Option<Vec<u8>> {
    security_framework::passwords::get_generic_password(SERVICE, ACCOUNT).ok()
}

#[cfg(target_os = "macos")]
fn save(bytes: &[u8]) -> Result<(), String> {
    security_framework::passwords::set_generic_password(SERVICE, ACCOUNT, bytes).map_err(|e| format!("could not keep the sign-in in the Keychain: {e}"))
}

/// For this device alone: not in a backup, and only while it is unlocked.
#[cfg(target_os = "ios")]
fn save(bytes: &[u8]) -> Result<(), String> {
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::passwords::{PasswordOptions, set_generic_password_options};
    forget()?;
    let mut options = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
    options.set_access_control(SecAccessControl::create_with_protection(Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly), 0).map_err(|e| e.to_string())?);
    set_generic_password_options(bytes, options).map_err(|e| format!("could not keep the sign-in in the Keychain: {e}"))
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn forget() -> Result<(), String> {
    match security_framework::passwords::delete_generic_password(SERVICE, ACCOUNT) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ITEM_NOT_FOUND => Ok(()),
        Err(e) => Err(format!("could not remove the sign-in from the Keychain: {e}")),
    }
}

/// The sign-in's file, on Linux and Windows.
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
const FILE: &str = "github-sign-in.json";

/// Where the sign-in is kept: the app's data folder on Linux; on Windows its Local AppData folder, which
/// stays on this computer (the data folder is under Roaming, which may follow the user to others).
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn file() -> Result<std::path::PathBuf, String> {
    #[cfg(windows)]
    let base = crate::local_data_dir();
    #[cfg(not(windows))]
    let base = crate::data_dir();
    Ok(base.ok_or("the app's data folder isn't known yet")?.join(FILE))
}

#[cfg(not(any(target_os = "macos", target_os = "ios", windows)))]
fn load() -> Option<Vec<u8>> {
    std::fs::read(file().ok()?).ok()
}

/// Sealed by Windows to this user; one 1.0.0 kept in the clear under Roaming AppData is read once,
/// sealed here, and goes.
#[cfg(windows)]
fn load() -> Option<Vec<u8>> {
    let old = crate::data_dir().map(|d| d.join(FILE));
    load_moving(&file().ok()?, old.as_deref(), |b| crate::dpapi::unprotect(b).map(|o| o.to_vec()), save)
}

/// The sign-in from `p`, opened by `open`. When there is none there, one kept before in the clear at
/// `old` is read, kept again through `keep` (which seals it to `p`), and deleted; one that won't move
/// stays where it was and is still used.
#[cfg(any(windows, test))]
fn load_moving(p: &std::path::Path, old: Option<&std::path::Path>, open: impl Fn(&[u8]) -> Result<Vec<u8>, String>, keep: impl Fn(&[u8]) -> Result<(), String>) -> Option<Vec<u8>> {
    if let Ok(sealed) = std::fs::read(p) {
        return open(&sealed).map_err(|e| eprintln!("[github] {e}")).ok();
    }
    let old = old?;
    let plain = std::fs::read(old).ok()?;
    match keep(&plain) {
        Ok(()) => {
            let _ = std::fs::remove_file(old);
        }
        Err(e) => eprintln!("[github] {e}"),
    }
    Some(plain)
}

/// For this user alone: on Linux a file made 0600 from the start; on Windows sealed to this user's
/// account (DPAPI) first.
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn save(bytes: &[u8]) -> Result<(), String> {
    let p = file()?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not keep the sign-in: {e}"))?;
    }
    #[cfg(windows)]
    let bytes = &crate::dpapi::protect(bytes)?;
    crate::fsx::write_private(&p, bytes).map_err(|e| format!("could not keep the sign-in: {e}"))
}

/// The sign-in's file gone; on Windows one 1.0.0 left in the clear under Roaming AppData too.
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn forget() -> Result<(), String> {
    #[cfg(windows)]
    if let Some(old) = crate::data_dir().map(|d| d.join(FILE)) {
        remove(&old)?;
    }
    remove(&file()?)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn remove(p: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_found_repositories_and_hands_the_frontend_camel_case() {
        let found: Found = serde_json::from_str(r#"{"total_count":1,"incomplete_results":false,"items":[{"id":7,"full_name":"ann/ms","private":true,"description":null,"html_url":"https://github.com/ann/ms"}]}"#).unwrap();
        assert_eq!((found.items[0].full_name.as_str(), found.items[0].private, found.items[0].description.is_none()), ("ann/ms", true, true));
        let out = serde_json::to_value(&found.items[0]).unwrap();
        assert_eq!(out["fullName"], "ann/ms");
        assert_eq!(out["htmlUrl"], "https://github.com/ann/ms");
    }

    #[test]
    fn reads_github_s_answer_and_hands_the_frontend_camel_case() {
        let got: Started = serde_json::from_str(r#"{"device_code":"d","user_code":"WDJB-MJHT","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#).unwrap();
        assert_eq!((got.user_code.as_str(), got.device_code.as_str(), got.interval, got.expires_in), ("WDJB-MJHT", "d", 5, 900));
        let out = serde_json::to_value(&got).unwrap();
        assert_eq!(out["userCode"], "WDJB-MJHT");
        assert_eq!(out["verificationUri"], "https://github.com/login/device");
    }

    #[test]
    fn only_a_refused_renewal_ends_the_sign_in() {
        let says = |json: &str| says_no(&serde_json::from_str(json).unwrap());
        assert!(says(r#"{"error":"bad_refresh_token","error_description":"The refresh token passed is incorrect or expired."}"#));
        // GitHub having trouble, or asking to slow down, is not a no; nor is a token.
        for other in [r#"{"message":"Server Error"}"#, r#"{"error":"slow_down"}"#, r#"{"error":"server_error"}"#, r#"{"access_token":"ghu_a"}"#] {
            assert!(!says(other), "{other}");
        }
    }

    #[test]
    fn a_sign_in_is_renewed_as_it_runs_out_and_over_when_it_cant_be() {
        let answer: TokenAnswer = serde_json::from_str(r#"{"access_token":"ghu_a","expires_in":28800,"refresh_token":"ghr_b","refresh_token_expires_in":15897600,"token_type":"bearer","scope":""}"#).unwrap();
        let k = kept_from(answer, "ann".into(), 1000).unwrap();
        assert_eq!((k.token.as_str(), k.expires, k.refresh.as_deref(), k.refresh_expires), ("ghu_a", Some(29_800), Some("ghr_b"), Some(15_898_600)));
        assert_eq!(standing(&k, 1000), Standing::Good);
        // A few minutes before it runs out, and after: renewed.
        assert_eq!(standing(&k, 29_800 - RENEW_BEFORE), Standing::Renew);
        assert_eq!(standing(&k, 40_000), Standing::Renew);
        // The renewing token run out too: over.
        assert_eq!(standing(&k, 15_898_600), Standing::Over);
        // A token that runs out with nothing to renew it: good until then, over after.
        let lone = Kept { refresh: None, refresh_expires: None, ..kept_from(serde_json::from_str(r#"{"access_token":"t","expires_in":100}"#).unwrap(), "ann".into(), 0).unwrap() };
        assert_eq!(standing(&lone, 50), Standing::Good);
        assert_eq!(standing(&lone, 100), Standing::Over);
        // One that doesn't run out, and one kept before any of this was: good, until GitHub says no.
        let old: Kept = serde_json::from_str(r#"{"token":"t","login":"ann"}"#).unwrap();
        assert_eq!(standing(&old, u64::MAX / 2), Standing::Good);
        // No token in the answer (a refused renewal): nothing to keep.
        assert!(kept_from(serde_json::from_str(r#"{"error":"bad_refresh_token"}"#).unwrap(), "ann".into(), 0).is_none());
    }

    /// Windows' move of a sign-in 1.0.0 kept in the clear (here with a stand-in for its sealing): read
    /// once, kept sealed in its new place, the old file gone; after that only the sealed one is read.
    #[test]
    fn a_sign_in_kept_in_the_clear_is_sealed_in_its_new_place_and_the_old_goes() {
        let dir = std::env::temp_dir().join(format!("quire-github-move-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (new, old) = (dir.join("local.json"), dir.join("roaming.json"));
        let seal = |b: &[u8]| b.iter().map(|x| x ^ 0x5a).collect::<Vec<u8>>();
        let keep = |b: &[u8]| std::fs::write(&new, seal(b)).map_err(|e| e.to_string());
        let open = |b: &[u8]| Ok(seal(b));
        assert_eq!(load_moving(&new, Some(&old), open, keep), None, "nothing kept, nothing read");
        std::fs::write(&old, b"{\"token\":\"t\"}").unwrap();
        assert_eq!(load_moving(&new, Some(&old), open, keep).as_deref(), Some(&b"{\"token\":\"t\"}"[..]));
        assert!(!old.exists(), "the plain file is gone");
        assert_ne!(std::fs::read(&new).unwrap(), b"{\"token\":\"t\"}", "kept sealed");
        assert_eq!(load_moving(&new, Some(&old), open, keep).as_deref(), Some(&b"{\"token\":\"t\"}"[..]));
        // One that can't be kept anew is still read, and stays where it was.
        std::fs::remove_file(&new).unwrap();
        std::fs::write(&old, b"plain").unwrap();
        assert_eq!(load_moving(&new, Some(&old), open, |_| Err("full".to_string())).as_deref(), Some(&b"plain"[..]));
        assert!(old.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

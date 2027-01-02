//! A plugin's windows onto a site: signing in, passing its browser check, and reading pages through
//! the site's session, kept per plugin and site.

use crate::plugincmds::registry;
use crate::{blocking, plugins};
use tauri::Manager;

/// Where a sign-in ended, and the cookies the plugin asked to keep (`name=value; …` for each address).
#[derive(serde::Serialize)]
pub(crate) struct LoginBack {
    url: String,
    cookies: std::collections::BTreeMap<String, String>,
}

/// The cookies of a window a request to `url` would carry, as `name=value; …`: its host's, and
/// those set for a domain the host is in. (wry's `cookies_for_url` keeps only the host's own, which
/// leaves out a site's sign-in set for all of it, `.example.com`.)
fn cookies_for(w: &tauri::WebviewWindow, url: &tauri::Url) -> String {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let https = url.scheme() == "https";
    w.cookies()
        .unwrap_or_default()
        .iter()
        .filter(|c| {
            let Some(domain) = c.domain() else { return false };
            let domain = domain.trim_start_matches('.').to_ascii_lowercase();
            (host == domain || host.ends_with(&format!(".{domain}"))) && (https || !c.secure().unwrap_or(false))
        })
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect::<Vec<_>>()
        .join("; ")
}

/// A platform's sign-in page in a window of its own, for a plugin granted `login:<host>`. Gives the
/// address it went to that starts with one of `until` (where the platform sends the sign-in back),
/// or nothing when the window is closed first. With `cookies` (addresses on hosts the plugin may
/// reach), the window's cookies for them come back too, read just before it closes: the website's own
/// sign-in, for a plugin that also asks the website. The window keeps nothing on this computer.
#[tauri::command]
pub(crate) async fn plugin_login(app: tauri::AppHandle, id: String, url: String, until: Vec<String>, title: String, cookies: Option<Vec<String>>, load: Option<bool>) -> Result<Option<LoginBack>, String> {
    // A sign-in is kept with the library: made on a computer, a phone has it too. A window of its own
    // here would cover the app with no way to close it.
    if cfg!(mobile) {
        return Err("Sign in to this platform on your computer: the sign-in is kept with the library, so this device has it too.".into());
    }
    let reg = registry(&app)?;
    let granted = reg.effective_permissions(&id);
    let url = plugins::login_allowed(&granted, &url)?;
    if until.is_empty() || until.iter().any(|p| p.len() < 8 || !p.contains("://")) {
        return Err("say where the sign-in ends: addresses like https://example.org/callback".into());
    }
    let keep = cookies.unwrap_or_default().into_iter().take(4).map(|c| plugins::url_allowed(&granted, &c).map(|u| (c, u))).collect::<Result<Vec<_>, _>>()?;
    let label = format!("login-{id}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.destroy();
    }
    let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
    let back = tx.clone();
    // With `load`, the page it ends on loads first: a site that stores its sign-in as it goes on to
    // that page has it stored by then, wherever a redirect takes it (another of the site's domains).
    // Otherwise it ends as it is asked for (an address that mustn't load: a callback whose code is for
    // the plugin, or an app's own scheme).
    let load = load.unwrap_or(false);
    let reached = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let on_the_way = reached.clone();
    let loaded = tx.clone();
    let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url))
        .title(format!("Sign in to {}", title.chars().take(40).collect::<String>()))
        .inner_size(520.0, 760.0)
        .incognito(true)
        .on_navigation(move |to| {
            let at = to.as_str();
            if !until.iter().any(|p| at.starts_with(p.as_str())) {
                return true;
            }
            if load {
                on_the_way.store(true, std::sync::atomic::Ordering::SeqCst);
                return true;
            }
            let _ = back.send(Some(at.to_string()));
            false
        })
        .on_page_load(move |_, page| {
            if page.event() == tauri::webview::PageLoadEvent::Finished && reached.load(std::sync::atomic::Ordering::SeqCst) {
                let _ = loaded.send(Some(page.url().to_string()));
            }
        })
        .build()
        .map_err(|e| format!("could not open the sign-in window: {e}"))?;
    window.on_window_event(move |e| {
        if let tauri::WindowEvent::Destroyed = e {
            let _ = tx.send(None);
        }
    });
    blocking(move || {
        let Some(at) = rx.recv().ok().flatten() else { return Ok(None) };
        // The cookies first (off the main thread, as reading them needs), then the window goes.
        let mut cookies = std::collections::BTreeMap::new();
        if let Some(w) = app.get_webview_window(&label) {
            for (address, u) in keep {
                let line = cookies_for(&w, &u);
                if !line.is_empty() {
                    cookies.insert(address, line);
                }
            }
            let (app2, label2) = (app.clone(), label.clone());
            let _ = app.run_on_main_thread(move || {
                if let Some(w) = app2.get_webview_window(&label2) {
                    let _ = w.destroy();
                }
            });
        }
        Ok(Some(LoginBack { url: at, cookies }))
    })
    .await
}

/// What a site's browser check gave: its cookies (`name=value; …`) and the browser it saw, which
/// requests must say they are for the cookies to be taken.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckPassed {
    pub(crate) cookies: String,
    pub(crate) user_agent: String,
}

/// The browser the check window says it is (and requests after it then say too).
#[cfg(not(target_os = "ios"))]
const CHECK_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

/// The bar the check window shows at the foot of the site's pages: what to do, and Done (a visit to
/// an address the window stops at, so the page itself never goes anywhere).
#[cfg(not(target_os = "ios"))]
const CHECK_BAR: &str = r#"(function () {
  if (window.top !== window) return;
  var add = function () {
    if (!document.body || document.getElementById("quire-check-bar")) return;
    var bar = document.createElement("div");
    bar.id = "quire-check-bar";
    bar.setAttribute("style", "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 14px;background:#16161a;color:#f2f2f2;font:14px -apple-system,system-ui,sans-serif;box-shadow:0 -2px 10px rgba(0,0,0,.45)");
    var say = document.createElement("span");
    say.textContent = "Quire: answer what the site asks (its check, an age question), then press Done.";
    var done = document.createElement("button");
    done.textContent = "Done";
    done.setAttribute("style", "flex:none;padding:6px 18px;border:0;border-radius:4px;background:#4f8cff;color:#fff;font:600 14px -apple-system,system-ui,sans-serif;cursor:pointer");
    done.onclick = function () { location.href = location.origin + "/?quire-check=done"; };
    bar.appendChild(say);
    bar.appendChild(done);
    document.body.appendChild(bar);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
  else add();
  setInterval(add, 1000);
})();"#;

/// A site's browser check (Cloudflare's "Just a moment…") and anything else it asks first (an age
/// question) answered in a window of the app's own, for a plugin that may open the site (`login:`,
/// or a site the reader allowed it). The window stays on the site (`stay_on`). The reader presses
/// Done on the bar at the foot of the page, or closes the window: the window's cookies for the site
/// then (its clearance, the answers it keeps) go to the plugin. Done, the window stays, hidden, as
/// the site's browser session (`plugin_browse`). None when there were no cookies, or after ten
/// minutes. Each check its own window. (On iOS, `ios::plugin_check`.)
#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub(crate) async fn plugin_check(app: tauri::AppHandle, id: String, url: String, name: String) -> Result<Option<CheckPassed>, String> {
    let reg = registry(&app)?;
    let granted = reg.effective_permissions(&id);
    let url = plugins::login_allowed(&granted, &url)?;
    static CHECKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let label = format!("check-{id}-{}", CHECKS.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let pressed = done.clone();
    let site = site_of(&url);
    let stay = stay_on(site.clone());
    let builder = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url.clone()))
        .title(format!("{}: answer what it asks, then press Done", name.chars().take(40).collect::<String>()))
        .inner_size(560.0, 760.0);
    #[cfg(desktop)]
    let builder = builder.center().focused(true);
    let window = builder
        .incognito(true)
        .user_agent(CHECK_AGENT)
        .initialization_script(CHECK_BAR)
        .on_navigation(move |to| {
            if to.query().is_some_and(|q| q.contains("quire-check=done")) {
                pressed.store(true, std::sync::atomic::Ordering::Relaxed);
                return false;
            }
            stay(to)
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|e| format!("could not open the check window: {e}"))?;
    let gone = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = gone.clone();
    window.on_window_event(move |e| {
        if let tauri::WindowEvent::Destroyed = e {
            flag.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    });
    blocking(move || {
        let started = std::time::Instant::now();
        // The cookies as last seen: a window closed by the reader can't be asked any more.
        let mut last: Option<String> = None;
        loop {
            let finished = done.load(std::sync::atomic::Ordering::Relaxed);
            if gone.load(std::sync::atomic::Ordering::Relaxed) || started.elapsed() > std::time::Duration::from_secs(600) {
                break;
            }
            let Some(w) = app.get_webview_window(&label) else { break };
            let line = cookies_for(&w, &url);
            if !line.is_empty() {
                last = Some(line);
            }
            if finished {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        let (app2, label2) = (app.clone(), label.clone());
        let pressed = done.load(std::sync::atomic::Ordering::Relaxed);
        let quiet = quiet_page(&url);
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = app2.get_webview_window(&label2) {
                // Done: it is the site's session from now on, out of sight, on a page of the site
                // that runs nothing (no ads, no tracking); else it goes.
                if pressed {
                    let _ = w.hide();
                    if let Some(q) = quiet {
                        let _ = w.navigate(q);
                    }
                } else {
                    let _ = w.destroy();
                }
            }
        });
        if pressed && last.is_some() {
            keep_session(&app, &id, &site, label);
        }
        Ok(last.map(|cookies| CheckPassed { cookies, user_agent: CHECK_AGENT.into() }))
    })
    .await
}

/// Where a site's session window waits: a page of the site with no scripts (its robots.txt), so it
/// runs none of the site's ads or tracking, and its requests are still the site's own.
#[cfg(not(target_os = "ios"))]
fn quiet_page(url: &reqwest::Url) -> Option<reqwest::Url> {
    url.join("/robots.txt").ok()
}

/// A site's domain, as sessions are kept by: its host without "www.".
pub(crate) fn site_of(url: &reqwest::Url) -> String {
    url.host_str().unwrap_or_default().trim_start_matches("www.").to_ascii_lowercase()
}

/// Where a site's window may go: the site and its subdomains, and Cloudflare's check; never where
/// an ad would send it.
#[cfg(not(target_os = "ios"))]
fn stay_on(site: String) -> impl Fn(&reqwest::Url) -> bool + Send + 'static {
    move |to| match to.scheme() {
        "about" | "data" | "blob" => true,
        _ => {
            let host = to.host_str().unwrap_or_default().to_ascii_lowercase();
            host == site || host.ends_with(&format!(".{site}")) || host == "challenges.cloudflare.com"
        }
    }
}

/// Sites' browser sessions: "<plugin>|<site>" → the hidden window that fetches its pages.
#[cfg(not(target_os = "ios"))]
static SESSIONS: std::sync::Mutex<Option<std::collections::HashMap<String, String>>> = std::sync::Mutex::new(None);

/// A window as the session of a plugin's site, in place of any before it (which goes).
#[cfg(not(target_os = "ios"))]
fn keep_session(app: &tauri::AppHandle, id: &str, site: &str, label: String) {
    let old = SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(Default::default).insert(format!("{id}|{site}"), label.clone());
    if let Some(old) = old.filter(|o| *o != label) {
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = app2.get_webview_window(&old) {
                let _ = w.destroy();
            }
        });
    }
}

/// The plugin a window onto a site belongs to, by the window's label.
#[cfg(not(target_os = "ios"))]
fn plugin_of(label: &str) -> Option<&str> {
    label.strip_prefix("login-").or_else(|| label.strip_prefix("check-").or_else(|| label.strip_prefix("browse-")).and_then(|l| l.rsplit_once('-')).map(|(id, _)| id))
}

/// Sites' windows closed, and the sessions in them gone: one plugin's (turned off or removed), or every
/// one (the library closed, or its vault locked: a site signed in to for it isn't the next one's).
#[cfg(not(target_os = "ios"))]
pub(crate) fn drop_sites(app: &tauri::AppHandle, plugin: Option<&str>) {
    let whose = |id: &str| plugin.is_none_or(|p| p == id);
    if let Some(s) = SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        s.retain(|key, _| !key.split_once('|').is_some_and(|(id, _)| whose(id)));
    }
    let gone: Vec<String> = app.webview_windows().into_keys().filter(|l| plugin_of(l).is_some_and(whose)).collect();
    if gone.is_empty() {
        return;
    }
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        for label in gone {
            if let Some(w) = app2.get_webview_window(&label) {
                let _ = w.destroy();
            }
        }
    });
}

/// On iOS a site opens again with the cookies its plugin kept: all of them go together.
#[cfg(target_os = "ios")]
pub(crate) fn drop_sites(_app: &tauri::AppHandle, _plugin: Option<&str>) {
    crate::ios::drop_sites();
}

/// A page as a site's browser session fetched it. `truncated`: it was longer than `BROWSE_BODY_CAP`
/// and only that much came back.
#[derive(serde::Serialize)]
pub(crate) struct Browsed {
    status: u16,
    body: String,
    truncated: bool,
}

/// The most of a page `plugin_browse` hands back, in UTF-16 units (what a JavaScript string counts): a
/// page is read in the site's own window, which a hostile site could fill with hundreds of megabytes
/// that would then cross into the app and on to the plugin whole. The pages plugins read (listings,
/// a work's page) are a few hundred kilobytes.
pub(crate) const BROWSE_BODY_CAP: usize = 8 * 1024 * 1024;

/// Script run in a session window, its answer back: a string, or None (null, or no answer: a window
/// still on its first page runs scripts only once it has loaded, and answers none of them).
#[cfg(not(target_os = "ios"))]
fn eval_in(window: &tauri::WebviewWindow, js: String) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    window
        .eval_with_callback(js, move |out| {
            let _ = tx.send(out);
        })
        .map_err(|e| e.to_string())?;
    // The script's value, as JSON: a string (what it said), or null.
    Ok(rx.recv_timeout(std::time::Duration::from_secs(4)).ok().and_then(|out| serde_json::from_str::<Option<String>>(&out).ok().flatten()))
}

/// A page of a site fetched by its browser session: a hidden window of the app's own, on the site,
/// that its check let in, so the request is the browser's own (some checks turn the app's own
/// requests away, whatever cookies they carry). The window passed the check in `plugin_check`; one
/// gone (the app restarted) is opened again, hidden, with the site's cookies the plugin kept
/// (`cookies`). For a plugin that may open the site; only its pages, as text. (On iOS, `ios::plugin_browse`.)
#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub(crate) async fn plugin_browse(app: tauri::AppHandle, id: String, url: String, cookies: Option<String>) -> Result<Browsed, String> {
    let reg = registry(&app)?;
    let granted = reg.effective_permissions(&id);
    let url = plugins::login_allowed(&granted, &url)?;
    let site = site_of(&url);
    let key = format!("{id}|{site}");
    let known = SESSIONS.lock().unwrap_or_else(|p| p.into_inner()).as_ref().and_then(|s| s.get(&key).cloned());
    let label = match known.filter(|l| app.get_webview_window(l).is_some()) {
        Some(l) => l,
        None => {
            let Some(line) = cookies.filter(|c| !c.trim().is_empty()) else {
                return Err(format!("no browser session for {site}: its check comes first"));
            };
            static OPENED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let label = format!("browse-{id}-{}", OPENED.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
            let home = quiet_page(&url).ok_or_else(|| format!("{site} has no page to wait on"))?;
            let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External("about:blank".parse().map_err(|e| format!("{e}"))?))
                .title(format!("{site}, for Quire"))
                .visible(false)
                .incognito(true)
                .user_agent(CHECK_AGENT)
                .on_navigation(stay_on(site.clone()))
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()
                .map_err(|e| format!("could not open {site}'s window: {e}"))?;
            for pair in line.split(';') {
                let Some((name, value)) = pair.trim().split_once('=') else { continue };
                let c = tauri::webview::cookie::Cookie::build((name.trim().to_string(), value.trim().to_string())).domain(format!(".{site}")).path("/").secure(true).build();
                let _ = window.set_cookie(c);
            }
            window.navigate(home).map_err(|e| e.to_string())?;
            keep_session(&app, &id, &site, label.clone());
            label
        }
    };
    blocking(move || {
        let window = app.get_webview_window(&label).ok_or_else(|| format!("{site}'s window is gone"))?;
        // A window just opened loads the site first.
        let started = std::time::Instant::now();
        while eval_in(&window, "(function(){return document.readyState === 'complete' && location.protocol === 'https:' ? 'ready' : null;})()".into())?.is_none() {
            if started.elapsed() > std::time::Duration::from_secs(30) {
                return Err(format!("{site} didn't load in its window"));
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        let slot = format!("__ms{:016x}", rand_u64());
        let start = format!(
            r#"(function(){{var k={slot};var u=new URL({url},location.href);
if(u.host!==location.host&&u.host.replace(/^www\./,"")===location.host.replace(/^www\./,""))u.host=location.host;
window[k]=null;
fetch(u.href,{{credentials:"include",headers:{{Accept:"text/html,application/xhtml+xml"}}}}).then(function(r){{return r.text().then(function(t){{var cap={cap};window[k]=JSON.stringify({{status:r.status,body:t.length>cap?t.slice(0,cap):t,truncated:t.length>cap}});}});}}).catch(function(e){{window[k]=JSON.stringify({{error:String(e)}});}});
return "started";}})()"#,
            slot = serde_json::to_string(&slot).unwrap_or_default(),
            url = serde_json::to_string(url.as_str()).unwrap_or_default(),
            cap = BROWSE_BODY_CAP,
        );
        eval_in(&window, start)?;
        let read = format!("(function(){{var k={};var v=window[k];if(!v)return null;delete window[k];return v;}})()", serde_json::to_string(&slot).unwrap_or_default());
        let started = std::time::Instant::now();
        loop {
            if let Some(out) = eval_in(&window, read.clone())? {
                return browsed_from(&out, &site);
            }
            if started.elapsed() > std::time::Duration::from_secs(60) {
                return Err(format!("{site} took too long to answer"));
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    })
    .await
}

/// What a session's fetch said, as a page. The cap is applied in the script that fetched it; checked
/// here too, since a window's script runs in the site's page, where the site's scripts could have
/// replaced what it uses.
pub(crate) fn browsed_from(out: &str, site: &str) -> Result<Browsed, String> {
    let v: serde_json::Value = serde_json::from_str(out).map_err(|e| e.to_string())?;
    if let Some(e) = v["error"].as_str() {
        return Err(format!("{site}'s window couldn't fetch it: {e}"));
    }
    let body = v["body"].as_str().unwrap_or_default();
    let cut = body.char_indices().map(|(i, _)| i).nth(BROWSE_BODY_CAP);
    Ok(Browsed { status: v["status"].as_u64().unwrap_or(0) as u16, body: body[..cut.unwrap_or(body.len())].to_string(), truncated: v["truncated"].as_bool().unwrap_or(false) || cut.is_some() })
}

#[cfg(test)]
mod browsed_tests {
    use super::*;

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn a_window_onto_a_site_says_whose_it_is() {
        for (label, id) in [("login-my-site", Some("my-site")), ("check-my-site-3", Some("my-site")), ("browse-a1-0", Some("a1")), ("board-x", None), ("main", None)] {
            assert_eq!(plugin_of(label), id, "{label}");
        }
    }

    #[test]
    fn a_session_s_answer_becomes_a_page_within_the_cap() {
        let page = browsed_from(r#"{"status":200,"body":"hello","truncated":false}"#, "x.org").unwrap();
        assert_eq!((page.status, page.body.as_str(), page.truncated), (200, "hello", false));
        let long = format!(r#"{{"status":200,"body":"{}","truncated":false}}"#, "a".repeat(BROWSE_BODY_CAP + 1));
        let cut = browsed_from(&long, "x.org").unwrap();
        assert_eq!((cut.body.len(), cut.truncated), (BROWSE_BODY_CAP, true));
        assert!(browsed_from(r#"{"error":"refused"}"#, "x.org").err().unwrap().contains("refused"));
        assert!(browsed_from("not json", "x.org").is_err());
    }
}

/// A random number, for names a site's own scripts can't guess.
#[cfg(not(target_os = "ios"))]
fn rand_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    h.finish()
}

/// Close a plugin's sign-in window (signing in another way, or not now).
#[tauri::command]
pub(crate) fn plugin_login_close(app: tauri::AppHandle, id: String) {
    if let Some(w) = app.get_webview_window(&format!("login-{id}")) {
        let _ = w.destroy();
    }
}

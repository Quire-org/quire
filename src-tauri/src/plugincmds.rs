//! Plugins as the window manages them: listing, installing, updating and removing, their settings,
//! storage and documents in the library, fetching for them, their log, and the GitHub sign-in that
//! reaches plugins in private repositories.

use crate::fsx::Ctx;
use crate::jobs::control;
use crate::{blocking, github, plugins, vault, with_ctx, VS, VaultLock};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/* ---------------- plugins ---------------- */

pub struct PluginsState(pub(crate) PathBuf);

/// The models installed plugins bring, for the engine's catalogue (none when the plugins can't be read).
pub(crate) fn own_models(app: &tauri::AppHandle) -> Vec<serde_json::Value> {
    registry(app).map(|r| r.own_models()).unwrap_or_default()
}

pub(crate) fn registry(app: &tauri::AppHandle) -> Result<plugins::Registry, String> {
    let st = app.try_state::<PluginsState>().ok_or("plugins are not ready yet")?;
    Ok(plugins::Registry::new(st.0.clone()))
}

pub(crate) fn plugin_base(app: &tauri::App) -> PathBuf {
    if let Some(dir) = std::env::var_os("QUIRE_PLUGIN_DIR") {
        return PathBuf::from(dir);
    }
    app.path().app_data_dir().map(|d| d.join("plugins")).unwrap_or_else(|_| std::env::temp_dir().join("quire-plugins"))
}

#[tauri::command]
pub(crate) async fn plugin_list(app: tauri::AppHandle) -> Result<Vec<plugins::PluginInfo>, String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        Ok(registry(&app)?.list())
    })
    .await
}

/// Look at a GitHub link or folder path before installing it, for the permission prompt.
#[tauri::command]
pub(crate) async fn plugin_inspect(app: tauri::AppHandle, source: String) -> Result<plugins::Inspected, String> {
    let reg = registry(&app)?;
    blocking(move || reg.inspect(&source)).await
}

/// Install from a GitHub link (downloaded) or a folder (used in place), as Activity job `job`: the plugin
/// `id` at `commit`, as `plugin_inspect` showed them. `drop_data`: in place of one from somewhere else,
/// without what that one kept on this computer.
#[tauri::command]
pub(crate) async fn plugin_install(app: tauri::AppHandle, source: String, granted: Vec<String>, id: String, commit: Option<String>, drop_data: bool, job: Option<String>) -> Result<plugins::Manifest, String> {
    let reg = registry(&app)?;
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Installing a plugin", "Plugins");
        let m = reg.install(&source, plugins::Agreed { granted, id: Some(id), commit, drop_data }, &ctl)?;
        // A session of the one it replaces isn't its own.
        crate::pluginweb::drop_sites(&app, Some(&m.id));
        Ok(m)
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_set_state(app: tauri::AppHandle, id: String, enabled: Option<bool>, allow_vault: Option<bool>, granted: Option<Vec<String>>) -> Result<plugins::PluginState, String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        let st = registry(&app)?.set_state(&id, enabled, allow_vault, granted)?;
        if !st.enabled {
            crate::pluginweb::drop_sites(&app, Some(&id));
        }
        Ok(st)
    })
    .await
}

/// The sites the reader allowed a plugin, for the library open (kept with it): what it may
/// contact and open now, until another library opens. Checked; what is kept.
#[tauri::command]
pub(crate) fn plugin_sites_set(id: String, sites: Vec<String>) -> Result<Vec<String>, String> {
    plugins::set_sites(&id, sites)
}

#[tauri::command]
pub(crate) async fn plugin_uninstall(app: tauri::AppHandle, id: String, keep_data: bool) -> Result<(), String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        registry(&app)?.uninstall(&id, keep_data)?;
        crate::pluginweb::drop_sites(&app, Some(&id));
        Ok(())
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheck {
    id: String,
    update: Option<plugins::UpdateInfo>,
    error: Option<String>,
}

#[tauri::command]
pub(crate) async fn plugin_check_updates(app: tauri::AppHandle) -> Result<Vec<UpdateCheck>, String> {
    let reg = registry(&app)?;
    blocking(move || {
        Ok(reg
            .list()
            .into_iter()
            .map(|p| match reg.check_update(&p.id) {
                Ok(update) => UpdateCheck { id: p.id, update, error: None },
                Err(e) => UpdateCheck { id: p.id, update: None, error: Some(e) },
            })
            .collect())
    })
    .await
}

/// The update the reader looked at (`commit`, from `plugin_check_updates`), with the new permissions
/// they agreed to (`accept`), as Activity job `job`: refused when the update has changed since.
#[tauri::command]
pub(crate) async fn plugin_update(app: tauri::AppHandle, id: String, commit: String, accept: Vec<String>, job: Option<String>) -> Result<plugins::Manifest, String> {
    let reg = registry(&app)?;
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Updating a plugin", "Plugins");
        reg.apply_update(&id, &commit, &accept, &ctl)
    })
    .await
}

pub(crate) fn require(reg: &plugins::Registry, id: &str, perm: &str) -> Result<(), String> {
    if reg.effective_permissions(id).iter().any(|p| p == perm) {
        Ok(())
    } else {
        Err(format!("this plugin does not have the \"{perm}\" permission"))
    }
}

#[tauri::command]
pub(crate) async fn plugin_storage_get(app: tauri::AppHandle, id: String) -> Result<serde_json::Value, String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        let reg = registry(&app)?;
        require(&reg, &id, "storage")?;
        Ok(reg.storage_get(&id))
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_storage_set(app: tauri::AppHandle, id: String, key: String, value: serde_json::Value) -> Result<(), String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        let reg = registry(&app)?;
        require(&reg, &id, "storage")?;
        reg.storage_set(&id, &key, value)
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_settings_get(app: tauri::AppHandle, id: String) -> Result<serde_json::Value, String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        Ok(registry(&app)?.settings_get(&id))
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_settings_set(app: tauri::AppHandle, id: String, values: serde_json::Value) -> Result<(), String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        registry(&app)?.settings_set(&id, values)
    })
    .await
}

/// Network for plugins: only https, only to hosts the user granted.
#[tauri::command]
pub(crate) async fn plugin_fetch(app: tauri::AppHandle, id: String, request: plugins::FetchRequest) -> Result<plugins::FetchResponse, String> {
    let reg = registry(&app)?;
    let granted = reg.effective_permissions(&id);
    if std::env::var_os("QUIRE_DEBUG").is_some() {
        eprintln!("[plugin:{id}] fetch {} {}", request.method, request.url);
    }
    blocking(move || plugins::plugin_fetch(&granted, &request)).await
}

/* ---------------- Find: what a plugin needs to search a platform and bring picks in ---------------- */

const MAX_LIBRARY_DOC: usize = 1024 * 1024;

/// A plugin's data kept with the library, in its state on the drive (in the vault when it has one).
fn plugin_doc(id: &str) -> String {
    format!("plugin-{id}")
}

/// A library with a locked vault: nothing of a plugin's is read or written, so it never lands in plain sight.
pub(crate) fn vault_open_for(ctx: &Ctx, root: &Path) -> Result<(), String> {
    if vault::exists(root) && ctx.vault.is_none() {
        return Err("this library's vault is locked: unlock it first".into());
    }
    Ok(())
}

fn plugin_doc_load(vs: &VaultLock, root: &Path, id: &str) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let name = plugin_doc(id);
    let text = with_ctx(vs, root, |ctx| {
        vault_open_for(ctx, root)?;
        ctx.load_meta(&name)
    })?;
    let Some(text) = text else { return Ok(Default::default()) };
    match serde_json::from_str(&text) {
        Ok(v) => Ok(v),
        Err(e) => {
            with_ctx(vs, root, |ctx| ctx.set_aside_meta(&name));
            Err(format!("the plugin's data couldn't be read ({e}); it was set aside and a new one starts"))
        }
    }
}

#[tauri::command]
pub(crate) async fn plugin_library_get(app: tauri::AppHandle, vs: VS<'_>, id: String, root: String, key: String) -> Result<serde_json::Value, String> {
    let vs = vs.share();
    blocking(move || {
        require(&registry(&app)?, &id, "library:storage")?;
        Ok(plugin_doc_load(&vs, Path::new(&root), &id)?.remove(&key).unwrap_or(serde_json::Value::Null))
    })
    .await
}

/// A plugin removed with its data: what it kept with the open library goes too (its sign-ins, the
/// sites allowed it). Other libraries keep theirs until it is removed while they are open.
#[tauri::command]
pub(crate) async fn plugin_library_forget(vs: VS<'_>, id: String, root: String) -> Result<(), String> {
    if !plugins::valid_id(&id) {
        return Err("bad id".into());
    }
    let vs = vs.share();
    blocking(move || with_ctx(&vs, Path::new(&root), |ctx| ctx.remove_meta(&format!("plugin-{id}")))).await
}

/// Set (or with null, remove) one of a plugin's values kept with the library.
#[tauri::command]
pub(crate) async fn plugin_library_set(app: tauri::AppHandle, vs: VS<'_>, id: String, root: String, key: String, value: serde_json::Value) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        require(&registry(&app)?, &id, "library:storage")?;
        if key.is_empty() || key.len() > 200 {
            return Err("keys are 1-200 characters".into());
        }
        let root = PathBuf::from(root);
        // Read, changed and written as one: two values set at once each keep the other.
        static CHANGING: Mutex<()> = Mutex::new(());
        let _one = CHANGING.lock().unwrap_or_else(|p| p.into_inner());
        let mut doc = plugin_doc_load(&vs, &root, &id)?;
        if value.is_null() {
            doc.remove(&key);
        } else {
            doc.insert(key, value);
        }
        let text = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
        if text.len() > MAX_LIBRARY_DOC {
            return Err("a plugin keeps at most 1 MB with a library".into());
        }
        with_ctx(&vs, &root, |ctx| {
            vault_open_for(ctx, &root)?;
            if doc.is_empty() { ctx.remove_meta(&plugin_doc(&id)) } else { ctx.save_meta(&plugin_doc(&id), &text) }
        })
    })
    .await
}

/// Who is signed in to GitHub.
#[tauri::command]
pub(crate) async fn github_status() -> Result<github::Status, String> {
    blocking(|| Ok(github::status())).await
}

/// A sign-in begun: the code to approve on GitHub, and where.
#[tauri::command]
pub(crate) async fn github_sign_in() -> Result<github::Started, String> {
    blocking(github::start).await
}

/// Has the code been approved yet?
#[tauri::command]
pub(crate) async fn github_sign_in_check(device_code: String) -> Result<github::Checked, String> {
    blocking(move || github::check(&device_code)).await
}

#[tauri::command]
pub(crate) async fn github_sign_out() -> Result<(), String> {
    blocking(github::sign_out).await
}

#[tauri::command]
pub(crate) async fn github_my_repos() -> Result<Vec<github::Repo>, String> {
    blocking(github::my_repos).await
}

#[tauri::command]
pub(crate) async fn github_search_repos(words: String) -> Result<Vec<github::Repo>, String> {
    blocking(move || github::search_repos(&words)).await
}

#[tauri::command]
pub(crate) fn plugin_log(id: String, level: String, message: String) {
    if std::env::var_os("QUIRE_DEBUG").is_some() {
        eprintln!("[plugin:{id}] {level}: {message}");
    }
}

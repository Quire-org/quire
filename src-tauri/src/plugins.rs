//! Plugin registry: install, update, state, storage, settings, and the
//! permission-checked network proxy. Plugins are folders with a
//! `plugin.json` manifest and JavaScript that runs in a sandboxed iframe in
//! the webview; this module never executes plugin code.
//!
//! A plugin comes from a GitHub link (downloaded at a pinned commit, updated
//! from the same repository) or a local folder (used in place).
//!
//! Layout under the base folder (app data dir, or QUIRE_PLUGIN_DIR):
//!   installed/<id>/...   files of plugins installed from GitHub
//!   data/<id>/storage.json, settings.json
//!   state.json           enabled, granted permissions, source, vault flag

use crate::jobctl::Control;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_ZIP: u64 = 50 * 1024 * 1024;
const MAX_ENTRY: u64 = 25 * 1024 * 1024;
/// What a plugin archive may unpack to in all, counted as written (an archive can declare any size).
const MAX_UNPACKED: u64 = 2 * MAX_ZIP;
/// Files and folders in a plugin archive: a plugin is a few dozen; tens of thousands of empty ones
/// would only fill the disk's folder tables.
const MAX_ENTRIES: usize = 5000;
const MAX_STORAGE: usize = 5 * 1024 * 1024;
const MAX_FETCH_BODY: usize = 20 * 1024 * 1024;

const MAX_FIND_IMAGE: usize = 20 * 1024 * 1024;
/// The most an animation's frames (their zip) may weigh to be played in Find.
const MAX_FIND_FRAMES: usize = 100 * 1024 * 1024;

/// Permissions a plugin can ask for, besides `network:<host>` and `login:<host>`.
pub const KNOWN_PERMISSIONS: &[&str] = &["media:read", "media:write", "overlay", "viewer", "storage", "engine", "find", "library:storage", "sites"];
/// How many sites the reader may allow a plugin (`sites`).
pub const MAX_SITES: usize = 24;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub homepage: Option<String>,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    /// Settings form: [{ key, type: text|secret|select|boolean|number, label, options?, default?, help? }]
    #[serde(default)]
    pub settings: Vec<serde_json::Value>,
    #[serde(default)]
    pub min_app_version: Option<String>,
    /// Ids of the local engine's models the plugin uses, shown under it in Local models.
    #[serde(default)]
    pub models: Vec<String>,
    /// The plugin's own pipeline: a WebAssembly module in its folder (built with the engine's SDK),
    /// run by the local engine on a picture when the plugin asks (`ms.engine.run`, permission `engine`).
    #[serde(default)]
    pub engine: Option<String>,
    /// Models the plugin brings (not the engine's own): `{ id, name, note, runtimes, files: [{
    /// repository, revision, name, size }] }`, files on Hugging Face (or, while unpublished, put in
    /// the model store's `local/<id>/`). Listed in Local models under the plugin; `models` names them.
    #[serde(default)]
    pub own_models: Vec<serde_json::Value>,
    /// The plugin's logo: a picture in its folder (see `ICON_KINDS`, at most `MAX_ICON`), shown with
    /// its name. A square one shows best.
    #[serde(default)]
    pub icon: Option<String>,
}

/// The kinds of picture a plugin's logo may be, by its file's ending, and how each is served.
const ICON_KINDS: &[(&str, &str)] = &[("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("webp", "image/webp"), ("gif", "image/gif"), ("svg", "image/svg+xml")];
const MAX_ICON: u64 = 256 * 1024;

fn icon_kind(rel: &str) -> Option<&'static str> {
    let ext = rel.rsplit_once('.')?.1.to_ascii_lowercase();
    ICON_KINDS.iter().find(|(e, _)| *e == ext).map(|(_, mime)| *mime)
}

/// A plugin's logo as a `data:` picture: read from its folder, when it is there and small enough.
fn icon_data(dir: &Path, rel: &str) -> Option<String> {
    use base64::Engine;
    let mime = icon_kind(rel)?;
    let path = dir.join(rel);
    if fs::metadata(&path).ok()?.len() > MAX_ICON {
        return None;
    }
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(fs::read(path).ok()?)))
}

fn default_entry() -> String {
    "index.js".into()
}

fn safe_rel(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
        && p.split('/').all(|c| !c.is_empty() && c != "." && c != "..")
}

pub fn valid_host(h: &str) -> bool {
    let bare = h.strip_prefix("*.").unwrap_or(h);
    !bare.is_empty()
        && bare.len() <= 253
        && bare.contains('.')
        && !bare.starts_with('.')
        && !bare.ends_with('.')
        && bare.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
}

pub fn valid_id(id: &str) -> bool {
    (2..=48).contains(&id.len()) && !id.starts_with('-') && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Where a plugin's own model file comes from: `owner/name` on Hugging Face (letters, digits, `.`,
/// `_`, `-`, no `.` or `..` part: the engine makes a folder of it) at a commit, so the file can't
/// change under it. No repository: not published yet, looked for on this computer instead (the
/// revision then means nothing, and is empty or a commit).
fn pinned_on_hugging_face(repository: &str, revision: &str) -> bool {
    let commit = revision.len() == 40 && revision.chars().all(|c| c.is_ascii_hexdigit());
    if repository.is_empty() {
        return revision.is_empty() || commit;
    }
    let part = |p: &str| !p.is_empty() && p.len() <= 96 && p != "." && !p.contains("..") && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    let mut parts = repository.split('/');
    let two = matches!((parts.next(), parts.next(), parts.next()), (Some(owner), Some(name), None) if part(owner) && part(name));
    two && commit
}

/// The ids of the engine's own models (`engine/src/models.rs`), and the word that means every model:
/// not for a plugin's.
const ENGINE_MODELS: &[&str] = &["base", "manga-ocr", "hayai-ocr", "qwen3.5-4b", "gemma4-e4b-it", "gemma4-12b-it", "siglip2", "pixai", "cutout", "faces", "characters", "all"];

/// What the engine couldn't read of a model a plugin brings: a field of another kind than it takes.
fn misread(om: &serde_json::Value) -> Option<&'static str> {
    let text = |v: &serde_json::Value| v.is_null() || v.is_string();
    let yes_no = |v: &serde_json::Value| v.is_null() || v.is_boolean();
    // Left out is fine; null isn't.
    let null = |o: &serde_json::Value| o.as_object().is_none_or(|o| o.values().any(|v| v.is_null()));
    let files = om["files"].as_array().into_iter().flatten();
    if null(om) || files.clone().any(null) {
        Some("leave out what has no value, rather than null")
    } else if !text(&om["note"]) || files.clone().any(|f| !text(&f["repository"]) || !text(&f["revision"])) {
        Some("note, repository and revision are text")
    } else if !yes_no(&om["runtimes"]) || files.clone().any(|f| !yes_no(&f["dataset"])) {
        Some("runtimes and dataset are true or false")
    } else if files.clone().any(|f| !f["size"].is_null() && f["size"].as_u64().is_none()) {
        Some("a file's size is a whole number of bytes")
    } else {
        None
    }
}

pub fn validate(m: &Manifest) -> Result<(), String> {
    if !valid_id(&m.id) {
        return Err(format!("invalid plugin id \"{}\" (use 2-48 of a-z, 0-9 and -)", m.id));
    }
    if m.name.trim().is_empty() || m.name.len() > 60 {
        return Err("plugin name must be 1-60 characters".into());
    }
    semver::Version::parse(&m.version).map_err(|e| format!("version \"{}\" is not semver: {e}", m.version))?;
    if !safe_rel(&m.entry) || !m.entry.ends_with(".js") {
        return Err(format!("entry \"{}\" must be a relative .js path inside the plugin", m.entry));
    }
    for p in &m.permissions {
        match p.strip_prefix("network:").or_else(|| p.strip_prefix("login:")) {
            Some(host) if valid_host(host) => {}
            Some(host) => return Err(format!("invalid host \"{host}\" in \"{p}\"")),
            None if KNOWN_PERMISSIONS.contains(&p.as_str()) => {}
            None => return Err(format!("unknown permission \"{p}\"")),
        }
    }
    if m.own_models.len() > 10 {
        return Err("a plugin brings at most 10 models of its own".into());
    }
    for om in &m.own_models {
        let id = om["id"].as_str().unwrap_or("");
        if !valid_id(id) || om["name"].as_str().is_none_or(|n| n.trim().is_empty()) || !om["files"].as_array().is_some_and(|f| !f.is_empty() && f.len() <= 20 && f.iter().all(|f| f["name"].as_str().is_some_and(safe_rel))) {
            return Err(format!("each of ownModels needs an id (a-z, 0-9, -), a name and 1 to 20 files with relative names (\"{id}\")"));
        }
        if ENGINE_MODELS.contains(&id) {
            return Err(format!("ownModels' \"{id}\" is the engine's own: give the model another id"));
        }
        if let Some(why) = misread(om) {
            return Err(format!("ownModels' \"{id}\": {why}"));
        }
        if !m.models.iter().any(|x| x == id) {
            return Err(format!("ownModels' \"{id}\" must be named in models too"));
        }
        if let Some(f) = om["files"].as_array().into_iter().flatten().find(|f| !pinned_on_hugging_face(f["repository"].as_str().unwrap_or(""), f["revision"].as_str().unwrap_or(""))) {
            return Err(format!("each file of ownModels' \"{id}\" needs a Hugging Face repository (owner/name) and its revision as a full commit (40 hex characters), or no repository while unpublished: {f}"));
        }
    }
    if let Some(engine) = &m.engine
        && (!safe_rel(engine) || !engine.ends_with(".wasm"))
    {
        return Err(format!("engine \"{engine}\" must be a relative .wasm path inside the plugin"));
    }
    if let Some(icon) = &m.icon
        && (!safe_rel(icon) || icon_kind(icon).is_none())
    {
        return Err(format!("icon \"{icon}\" must be a relative path inside the plugin to a PNG, JPEG, WebP, GIF or SVG picture"));
    }
    if let Some(min) = &m.min_app_version {
        let min = semver::Version::parse(min).map_err(|e| format!("minAppVersion: {e}"))?;
        let app = semver::Version::parse(APP_VERSION).expect("app version is semver");
        if app < min {
            return Err(format!("needs Quire {min} or newer (this is {app})"));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginState {
    pub enabled: bool,
    /// Off by default: the plugin gets nothing from encrypted folders.
    #[serde(default)]
    pub allow_vault: bool,
    /// Permissions the user approved (a subset of the manifest's).
    #[serde(default)]
    pub granted: Vec<String>,
    /// What the user entered, normalised: a GitHub URL or a folder path.
    #[serde(default)]
    pub source: String,
    /// Local plugins: files are served live from this folder.
    #[serde(default)]
    pub linked: Option<String>,
    /// GitHub plugins: the repository updates come from, and the installed commit.
    #[serde(default)]
    pub github: Option<GitHubRef>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub installed_at: u64,
}

/// Sites the reader allowed each plugin (with `sites`), each a domain it may contact with its
/// subdomains and open in a window of its own: the open library's, kept with it (in its vault when
/// it has one) and told here when it opens, never written on this computer.
static SITES: std::sync::Mutex<Option<HashMap<String, Vec<String>>>> = std::sync::Mutex::new(None);

/// A plugin's sites for the library open, checked: domains (no patterns), at most MAX_SITES.
pub fn set_sites(id: &str, list: Vec<String>) -> Result<Vec<String>, String> {
    let mut clean: Vec<String> = Vec::new();
    for d in list {
        let d = d.trim().to_ascii_lowercase();
        if !valid_host(&d) || d.starts_with("*.") {
            return Err(format!("\"{d}\" isn't a site's domain"));
        }
        if !clean.contains(&d) {
            clean.push(d);
        }
    }
    if clean.len() > MAX_SITES {
        return Err(format!("a plugin may have at most {MAX_SITES} sites"));
    }
    SITES.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).insert(id.to_string(), clean.clone());
    Ok(clean)
}

fn sites_of(id: &str) -> Vec<String> {
    SITES.lock().unwrap_or_else(|p| p.into_inner()).as_ref().and_then(|s| s.get(id).cloned()).unwrap_or_default()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub manifest: Option<Manifest>,
    pub id: String,
    pub state: PluginState,
    pub dir: String,
    pub error: Option<String>,
    /// Its logo (plugin.json's `icon`) as a `data:` picture, ready to show.
    pub icon: Option<String>,
    /// Models it brings whose ids another plugin's have already: what is wrong, one line each. Those
    /// models aren't in Local models (the other plugin's are).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub clashes: Vec<String>,
}

/// A model declaration as the engine is given it: with the plugin it is of (the engine keys them by
/// plugin, and refuses an id another plugin has).
fn whose(mut model: serde_json::Value, plugin: &str) -> serde_json::Value {
    if let Some(o) = model.as_object_mut() {
        o.insert("plugin".into(), serde_json::Value::String(plugin.to_string()));
    }
    model
}

/// The models the plugins listed bring, each with its plugin, the first (by plugin id) to name an id
/// having it; and per plugin, its models whose ids were taken already.
fn declared(plugins: &[PluginInfo]) -> (Vec<serde_json::Value>, BTreeMap<String, Vec<String>>) {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut clashes: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for p in plugins {
        for om in p.manifest.as_ref().map(|m| m.own_models.clone()).unwrap_or_default() {
            match out.iter().find(|o| o["id"] == om["id"]) {
                Some(first) => clashes.entry(p.id.clone()).or_default().push(format!(
                    "its model \"{}\" has the id of one plugin \"{}\" brings: only that one is in Local models, and this plugin can't use its own",
                    om["id"].as_str().unwrap_or_default(),
                    first["plugin"].as_str().unwrap_or_default()
                )),
                None => out.push(whose(om, &p.id)),
            }
        }
    }
    (out, clashes)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub id: String,
    pub current: String,
    pub latest: String,
    /// Permissions the new version asks for that are not granted yet.
    pub new_permissions: Vec<String>,
    pub manifest: Manifest,
    /// The commit that will be installed.
    pub commit: String,
}

/// Result of looking at a source before installing it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspected {
    pub manifest: Manifest,
    /// "github" or "local"
    pub kind: String,
    /// Normalised link or path, shown to the user.
    pub location: String,
    /// The commit looked at (GitHub): the one installed then.
    pub commit: Option<String>,
    /// Where the plugin installed with this id comes from, when that is somewhere else: installing
    /// puts this one in its place.
    pub replaces: Option<String>,
}

/// What the reader agreed to install, as `Registry::inspect` showed it.
#[derive(Debug, Clone, Default)]
pub struct Agreed {
    pub granted: Vec<String>,
    /// The plugin it was.
    pub id: Option<String>,
    /// The commit it was at.
    pub commit: Option<String>,
    /// Put in place of a plugin with its id from somewhere else, without what that one kept.
    pub drop_data: bool,
}

/// Base URLs for GitHub; tests point them at a local server.
#[derive(Debug, Clone)]
pub struct GitHubHosts {
    pub api: String,
    pub raw: String,
}

impl Default for GitHubHosts {
    fn default() -> Self {
        GitHubHosts { api: "https://api.github.com".into(), raw: "https://raw.githubusercontent.com".into() }
    }
}

pub struct Registry {
    pub base: PathBuf,
    pub gh: GitHubHosts,
}

/* ---------------- sources ---------------- */

/// A plugin in a GitHub repository: `https://github.com/owner/repo`, optionally
/// `/tree/<branch or tag>/<folder>` for a branch, tag or a plugin in a subfolder.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRef {
    pub owner: String,
    pub repo: String,
    /// Branch, tag or commit; None follows the default branch.
    #[serde(default)]
    pub git_ref: Option<String>,
    /// Folder inside the repository that holds plugin.json.
    #[serde(default)]
    pub path: Option<String>,
}

impl GitHubRef {
    pub fn url(&self) -> String {
        let mut u = format!("https://github.com/{}/{}", self.owner, self.repo);
        if self.git_ref.is_some() || self.path.is_some() {
            u.push_str(&format!("/tree/{}", self.git_ref.as_deref().unwrap_or("HEAD")));
        }
        if let Some(p) = &self.path {
            u.push('/');
            u.push_str(p);
        }
        u
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Source {
    GitHub(GitHubRef),
    Local(PathBuf),
}

fn gh_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

/// Read what the user pasted: a GitHub link or a folder path.
pub fn parse_source(input: &str) -> Result<Source, String> {
    let t = input.trim().trim_matches(|c| c == '"' || c == '\'');
    if t.is_empty() {
        return Err("Paste a GitHub link or a folder path.".into());
    }
    // Folder paths: absolute, home-relative, file:// or a Windows drive.
    let win_drive = t.len() > 2 && t.as_bytes()[1] == b':' && t.as_bytes()[0].is_ascii_alphabetic() && (t.as_bytes()[2] == b'\\' || t.as_bytes()[2] == b'/');
    if t.starts_with('/') || t.starts_with("~/") || t == "~" || t.starts_with("file://") || t.starts_with("\\\\") || win_drive {
        let raw = t.strip_prefix("file://").unwrap_or(t);
        let raw = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned();
        let path = match raw.strip_prefix('~') {
            Some(rest) => PathBuf::from(std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).map_err(|_| "no home folder")?).join(rest.trim_start_matches(['/', '\\'])),
            None => PathBuf::from(raw),
        };
        // A path to plugin.json itself means its folder.
        let path = if path.file_name().map(|n| n == "plugin.json").unwrap_or(false) { path.parent().map(Path::to_path_buf).unwrap_or(path) } else { path };
        return Ok(Source::Local(path));
    }
    let rest = t
        .strip_prefix("https://")
        .or_else(|| t.strip_prefix("http://"))
        .unwrap_or(t);
    let rest = rest.strip_prefix("www.").unwrap_or(rest);
    let rest = rest
        .strip_prefix("github.com/")
        .or_else(|| rest.strip_prefix("git@github.com:"))
        .ok_or("That is not a GitHub link or a folder path. Use https://github.com/owner/repo or a full path such as /Users/you/my-plugin.")?;
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        return Err("A GitHub link needs the owner and repository: https://github.com/owner/repo".into());
    }
    let owner = segs[0].to_string();
    let repo = segs[1].trim_end_matches(".git").to_string();
    if !gh_name(&owner) || !gh_name(&repo) {
        return Err("That GitHub link has an unusual owner or repository name.".into());
    }
    let mut git_ref = None;
    let mut path = None;
    if segs.len() > 2 {
        if !matches!(segs[2], "tree" | "blob") || segs.len() < 4 {
            return Err("Use a link to the repository or to a folder in it (…/tree/main/folder).".into());
        }
        let r = segs[3];
        if !r.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
            return Err("That branch or tag name is not supported.".into());
        }
        if r != "HEAD" {
            git_ref = Some(r.to_string());
        }
        let mut p: Vec<&str> = segs[4..].to_vec();
        if p.last() == Some(&"plugin.json") {
            p.pop();
        }
        if !p.is_empty() {
            let joined = p.join("/");
            let decoded = percent_encoding::percent_decode_str(&joined).decode_utf8_lossy().into_owned();
            if !safe_rel(&decoded) {
                return Err("That folder path in the link is not supported.".into());
            }
            path = Some(decoded);
        }
    }
    Ok(Source::GitHub(GitHubRef { owner, repo, git_ref, path }))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Held while what is kept of the plugins (what is installed, a plugin's storage and settings) is read,
/// changed and written, as one: two changes at once each keep the other.
static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn changing() -> std::sync::MutexGuard<'static, ()> {
    CHANGING.lock().unwrap_or_else(|p| p.into_inner())
}

fn write_kept(p: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(d) = p.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    crate::fsx::write_private(p, bytes)
}

/// A file of those, to be changed: empty when there is none yet. One that is damaged is set aside
/// beside it (`….damaged`), and a new one starts; one that can't be read is an error, never written over.
fn read_to_change<T: serde::de::DeserializeOwned + Default>(p: &Path) -> Result<T, String> {
    let bytes = match fs::read(p) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(format!("{} couldn't be read: {e}", p.display())),
    };
    match serde_json::from_slice(&bytes) {
        Ok(v) => Ok(v),
        Err(_) => {
            let mut aside = p.as_os_str().to_owned();
            aside.push(".damaged");
            fs::rename(p, aside).map_err(|e| format!("{} is damaged and couldn't be set aside: {e}", p.display()))?;
            Ok(T::default())
        }
    }
}

fn copy_tree(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        let to = dst.join(&name);
        if ft.is_dir() {
            copy_tree(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Extract a plugin archive into `dest`. Rejects absolute paths, `..`, symlinks
/// and oversized entries. Returns the folder that holds plugin.json: `sub`
/// inside the archive's root (or its single top-level folder, as GitHub
/// archives have).
pub fn extract_zip(bytes: &[u8], dest: &Path, sub: Option<&str>) -> Result<PathBuf, String> {
    if bytes.len() as u64 > MAX_ZIP {
        return Err("plugin archive is larger than 50 MB".into());
    }
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("not a zip archive: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!("plugin archive holds more than {MAX_ENTRIES} files"));
    }
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
        // Its name as the archive wrote it (zip 9 refuses one that isn't valid text).
        let name = f.name().map_err(|e| format!("a file in the archive has an unreadable name: {e}"))?.into_owned();
        let rel = f.enclosed_name().ok_or_else(|| format!("unsafe path in archive: {name}"))?;
        if f.is_symlink() {
            return Err(format!("symlinks are not allowed in plugins: {name}"));
        }
        let out = dest.join(&rel);
        if f.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if f.size() > MAX_ENTRY {
            return Err(format!("{name} is larger than 25 MB"));
        }
        if let Some(p) = out.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        // The sizes the archive declares are only its word: what is read out is what counts.
        let mut buf = Vec::new();
        f.by_ref().take(MAX_ENTRY + 1).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        if buf.len() as u64 > MAX_ENTRY {
            return Err(format!("{name} is larger than 25 MB"));
        }
        total += buf.len() as u64;
        if total > MAX_UNPACKED {
            return Err("plugin archive expands to more than 100 MB".into());
        }
        fs::write(&out, buf).map_err(|e| e.to_string())?;
    }
    let at = |d: &Path| match sub {
        Some(s) => d.join(s),
        None => d.to_path_buf(),
    };
    if at(dest).join("plugin.json").is_file() {
        return Ok(at(dest));
    }
    let dirs: Vec<PathBuf> = fs::read_dir(dest)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false) && !e.file_name().to_string_lossy().starts_with("__MACOSX"))
        .map(|e| e.path())
        .collect();
    match dirs.as_slice() {
        [one] if at(one).join("plugin.json").is_file() => Ok(at(one)),
        _ => Err(match sub {
            Some(s) => format!("no plugin.json in the folder {s}"),
            None => "no plugin.json at the top of the repository. Link to the folder that holds it (…/tree/main/folder).".into(),
        }),
    }
}

/* ---------------- HTTP ---------------- */

fn client() -> Result<reqwest::blocking::Client, String> {
    client_with_timeout(120)
}

/// Plugin requests get longer: a vision request with thinking can take minutes.
fn client_with_timeout(secs: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(format!("Quire/{APP_VERSION}"))
        .timeout(std::time::Duration::from_secs(secs))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| e.to_string())
}

/// Downloads for install/update: https anywhere, plain http only to this machine (tests).
fn check_download_url(url: &str) -> Result<reqwest::Url, String> {
    let u = reqwest::Url::parse(url).map_err(|e| format!("bad URL: {e}"))?;
    let local = matches!(u.host_str(), Some("127.0.0.1") | Some("localhost") | Some("[::1]"));
    match u.scheme() {
        "https" => Ok(u),
        "http" if local => Ok(u),
        _ => Err("plugin downloads must use https".into()),
    }
}

fn http_get(url: &str, accept: Option<&str>, token: Option<&str>, ctl: &Control) -> Result<Vec<u8>, String> {
    let u = check_download_url(url)?;
    let mut req = client()?.get(u);
    if let Some(a) = accept {
        req = req.header("Accept", a);
    }
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let resp = req.send().map_err(|e| format!("could not reach GitHub: {e}"))?;
    let status = resp.status().as_u16();
    if status == 401 && token.is_some() {
        return Err(crate::github::SIGN_IN_AGAIN.into());
    }
    if status == 404 {
        return Err("not found on GitHub. Check the link; for a private repository, sign in to GitHub first (Settings → Plugins).".into());
    }
    if status == 403 || status == 429 {
        return Err("GitHub is limiting requests from this network. Try again in a while.".into());
    }
    if !resp.status().is_success() {
        return Err(format!("GitHub answered HTTP {status}"));
    }
    read_capped(resp, MAX_ZIP as usize, "the download is larger than 50 MB", ctl)
}

/// Asked of GitHub as anyone first, so nothing ties a public plugin to an account; not found, then
/// as the user signed in, for a private repository.
fn gh_get(url: &str, accept: Option<&str>, ctl: &Control) -> Result<Vec<u8>, String> {
    match http_get(url, accept, None, ctl) {
        Err(e) if e.starts_with("not found") => crate::github::signed_in(|token| http_get(url, accept, Some(token), ctl)).unwrap_or(Err(e)),
        other => other,
    }
}

/// A response body read up to `cap` bytes, and refused past it, rather than taken whole first. Ends
/// ("stopped") when the job it is for is stopped.
fn read_capped(mut resp: reqwest::blocking::Response, cap: usize, over: &str, ctl: &Control) -> Result<Vec<u8>, String> {
    if resp.content_length().is_some_and(|n| n > cap as u64) {
        return Err(over.into());
    }
    let mut buf = Vec::new();
    let mut piece = vec![0u8; 64 * 1024];
    loop {
        if ctl.stopped() {
            return Err("stopped".into());
        }
        let n = resp.read(&mut piece).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(buf);
        }
        buf.extend_from_slice(&piece[..n]);
        if buf.len() > cap {
            return Err(over.into());
        }
    }
}

impl Registry {
    /// The commit a link points at right now. Installs and updates use exactly
    /// this commit, so the manifest that was approved is the code that runs.
    fn gh_commit(&self, r: &GitHubRef) -> Result<String, String> {
        let url = format!("{}/repos/{}/{}/commits/{}", self.gh.api, r.owner, r.repo, r.git_ref.as_deref().unwrap_or("HEAD"));
        let body = gh_get(&url, Some("application/vnd.github.sha"), &Control::default())?;
        let sha = String::from_utf8_lossy(&body).trim().to_ascii_lowercase();
        if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("GitHub did not return a commit for that link".into());
        }
        Ok(sha)
    }

    fn gh_manifest(&self, r: &GitHubRef, commit: &str) -> Result<Manifest, String> {
        let sub = r.path.as_ref().map(|p| format!("{p}/")).unwrap_or_default();
        let url = format!("{}/{}/{}/{}/{}plugin.json", self.gh.raw, r.owner, r.repo, commit, sub);
        // raw.githubusercontent.com is for public files: a private repository's comes from the API.
        let nothing_stops_it = Control::default();
        let bytes = http_get(&url, None, None, &nothing_stops_it)
            .or_else(|e| {
                if !e.starts_with("not found") {
                    return Err(e);
                }
                let url = format!("{}/repos/{}/{}/contents/{}plugin.json?ref={}", self.gh.api, r.owner, r.repo, sub, commit);
                crate::github::signed_in(|token| http_get(&url, Some("application/vnd.github.raw+json"), Some(token), &nothing_stops_it)).unwrap_or(Err(e))
            })
            .map_err(|e| if e.starts_with("not found") { format!("no plugin.json in {}", r.url()) } else { e })?;
        let m: Manifest = serde_json::from_slice(&bytes).map_err(|e| format!("plugin.json: {e}"))?;
        validate(&m)?;
        Ok(m)
    }

    fn gh_archive(&self, r: &GitHubRef, commit: &str, ctl: &Control) -> Result<Vec<u8>, String> {
        gh_get(&format!("{}/repos/{}/{}/zipball/{}", self.gh.api, r.owner, r.repo, commit), None, ctl)
    }
}

const NO_FOLDERS_HERE: &str = "On iPhone and iPad a plugin comes from a GitHub link, not a folder.";

/// On iPhone and iPad only Find's platforms run: a plugin's own pipeline needs the engine, which iOS can't start.
fn runs_here(m: &Manifest) -> Result<(), String> {
    if !cfg!(mobile) {
        Ok(())
    } else if m.engine.is_some() {
        Err(format!("{} needs the engine, so it only runs on a computer.", m.name))
    } else if !m.permissions.iter().any(|p| p == "find") {
        Err(format!("{} isn't a platform for Find: on iPhone and iPad only those can be added for now.", m.name))
    } else {
        Ok(())
    }
}

/// Is `url` allowed for a plugin holding `granted` permissions? https only,
/// host must match a granted `network:<host>` (or `network:*.<domain>`).
pub fn url_allowed(granted: &[String], url: &str) -> Result<reqwest::Url, String> {
    let u = reqwest::Url::parse(url).map_err(|e| format!("bad URL: {e}"))?;
    if u.scheme() != "https" {
        return Err("plugins may only use https".into());
    }
    let host = u.host_str().ok_or("URL has no host")?.to_ascii_lowercase();
    if host_granted(granted, "network:", &host) { Ok(u) } else { Err(format!("this plugin is not allowed to contact {host}")) }
}

/// May a plugin open `url` as a sign-in page? https, on a host it holds `login:<host>` for.
pub fn login_allowed(granted: &[String], url: &str) -> Result<reqwest::Url, String> {
    let u = reqwest::Url::parse(url).map_err(|e| format!("bad URL: {e}"))?;
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    if u.scheme() == "https" && host_granted(granted, "login:", &host) { Ok(u) } else { Err(format!("this plugin may not open a sign-in page on {host}")) }
}

fn host_granted(granted: &[String], kind: &str, host: &str) -> bool {
    granted.iter().filter_map(|p| p.strip_prefix(kind)).any(|h| match h.strip_prefix("*.") {
        Some(domain) => host == domain || host.ends_with(&format!(".{domain}")),
        None => host == h,
    })
}

/// A client for Find's images and downloads: each redirect is checked against the plugin's hosts too.
fn find_client(granted: &[String], secs: u64) -> Result<reqwest::blocking::Client, String> {
    let granted = granted.to_vec();
    reqwest::blocking::Client::builder()
        .user_agent(format!("Quire/{APP_VERSION}"))
        .timeout(std::time::Duration::from_secs(secs))
        .redirect(reqwest::redirect::Policy::custom(move |a| {
            if a.previous().len() >= 5 || url_allowed(&granted, a.url().as_str()).is_err() { a.stop() } else { a.follow() }
        }))
        .build()
        .map_err(|e| e.to_string())
}

fn with_headers(mut b: reqwest::blocking::RequestBuilder, headers: &BTreeMap<String, String>) -> reqwest::blocking::RequestBuilder {
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if ["cookie", "host", "connection", "content-length", "authorization"].contains(&lk.as_str()) {
            continue;
        }
        b = b.header(k, v);
    }
    b
}

/// An image for Find's grid or preview, with the headers its plugin says the host wants (a Referer).
pub fn find_image(granted: &[String], url: &str, headers: &BTreeMap<String, String>) -> Result<Vec<u8>, String> {
    read_capped(find_response(granted, url, headers, 60)?, MAX_FIND_IMAGE, "the image is larger than 20 MB", &Control::default())
}

/// An animation's frames, in their zip, to play in Find. `more(bytes so far)` is asked after each
/// piece, as in `download_to`.
pub fn find_frames(granted: &[String], url: &str, headers: &BTreeMap<String, String>, mut more: impl FnMut(u64) -> bool) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut resp = find_response(granted, url, headers, 300)?;
    let (mut out, mut buf) = (Vec::new(), vec![0u8; 256 * 1024]);
    loop {
        let n = resp.read(&mut buf).map_err(|e| format!("the download broke off: {e}"))?;
        if n == 0 {
            return Ok(out);
        }
        out.extend_from_slice(&buf[..n]);
        if out.len() > MAX_FIND_FRAMES {
            return Err("the animation is larger than 100 MB: import it to see it".into());
        }
        if !more(out.len() as u64) {
            return Err("stopped".into());
        }
    }
}

fn find_response(granted: &[String], url: &str, headers: &BTreeMap<String, String>, secs: u64) -> Result<reqwest::blocking::Response, String> {
    let u = url_allowed(granted, url)?;
    let resp = with_headers(find_client(granted, secs)?.get(u), headers).send().map_err(|e| format!("could not load it: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("it was refused (status {})", resp.status().as_u16()));
    }
    Ok(resp)
}

/// Download `url` to `dest` in pieces (a temporary file, renamed when whole). `more(bytes so far)`
/// is asked after each piece: false stops it (paused jobs wait inside it).
pub fn download_to(granted: &[String], url: &str, headers: &BTreeMap<String, String>, dest: &Path, mut more: impl FnMut(u64) -> bool) -> Result<u64, String> {
    use std::io::{Read, Write};
    let u = url_allowed(granted, url)?;
    let mut resp = with_headers(find_client(granted, 600)?.get(u), headers).send().map_err(|e| format!("could not download: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("the download was refused (status {})", resp.status().as_u16()));
    }
    // Encrypted as it comes (see staged.rs): nothing of it in the clear on this computer.
    let mut out = crate::staged::Writer::create(dest)?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut got = 0u64;
    let result = loop {
        let n = match resp.read(&mut buf) {
            Ok(n) => n,
            Err(e) => break Err(format!("the download broke off: {e}")),
        };
        if n == 0 {
            break Ok(());
        }
        if let Err(e) = out.write_all(&buf[..n]) {
            break Err(e.to_string());
        }
        got += n as u64;
        if !more(got) {
            break Err("stopped".to_string());
        }
    };
    match result {
        Ok(()) => out.finish().map(|_| got),
        Err(e) => {
            out.discard();
            Err(e)
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Request body as text (JSON etc.).
    #[serde(default)]
    pub body: Option<String>,
    /// Or as bytes, in base64 (a picture in a form, say).
    #[serde(default)]
    pub body_base64: Option<String>,
}

fn default_method() -> String {
    "GET".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    /// UTF-8 body, or None when the body is binary (then see body_base64).
    pub body: Option<String>,
    pub body_base64: Option<String>,
}

pub fn plugin_fetch(granted: &[String], req: &FetchRequest) -> Result<FetchResponse, String> {
    use base64::Engine;
    let u = url_allowed(granted, &req.url)?;
    let method = reqwest::Method::from_bytes(req.method.to_ascii_uppercase().as_bytes()).map_err(|_| "bad HTTP method")?;
    // Each redirect is checked against the plugin's hosts too: an allowed host answering with a
    // redirect must not carry the request (and its headers) elsewhere.
    let mut b = find_client(granted, 300)?.request(method, u);
    for (k, v) in &req.headers {
        // Hop-by-hop headers are not the plugin's business. A cookie (its own sign-in on a website,
        // kept from its sign-in window) only ever goes to its own hosts: the address is checked above.
        let lk = k.to_ascii_lowercase();
        if ["host", "connection", "content-length"].contains(&lk.as_str()) {
            continue;
        }
        b = b.header(k, v);
    }
    if let Some(bytes) = &req.body_base64 {
        b = b.body(base64::engine::general_purpose::STANDARD.decode(bytes).map_err(|_| "the body isn't base64")?);
    } else if let Some(body) = &req.body {
        b = b.body(body.clone());
    }
    let resp = b.send().map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status().as_u16();
    let headers = resp.headers().iter().filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string()))).collect();
    let bytes = read_capped(resp, MAX_FETCH_BODY, "response is larger than 20 MB", &Control::default())?;
    Ok(match String::from_utf8(bytes.to_vec()) {
        Ok(s) => FetchResponse { status, headers, body: Some(s), body_base64: None },
        Err(_) => FetchResponse { status, headers, body: None, body_base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)) },
    })
}

/* ---------------- registry ---------------- */

impl Registry {
    pub fn new(base: PathBuf) -> Registry {
        let _ = fs::create_dir_all(base.join("installed"));
        let _ = fs::create_dir_all(base.join("data"));
        Registry { base, gh: GitHubHosts::default() }
    }

    fn state_path(&self) -> PathBuf {
        self.base.join("state.json")
    }
    pub fn load_state(&self) -> BTreeMap<String, PluginState> {
        fs::read(self.state_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    /// What is installed, to be changed (see `read_to_change`).
    fn state_to_change(&self) -> Result<BTreeMap<String, PluginState>, String> {
        read_to_change(&self.state_path())
    }
    fn save_state(&self, s: &BTreeMap<String, PluginState>) -> Result<(), String> {
        write_kept(&self.state_path(), &serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?)
    }
    pub fn installed_dir(&self, id: &str) -> PathBuf {
        self.base.join("installed").join(id)
    }
    pub fn data_dir(&self, id: &str) -> PathBuf {
        self.base.join("data").join(id)
    }

    /// Folder the plugin's files are served from (linked folder in dev mode).
    pub fn root_of(&self, id: &str) -> Option<PathBuf> {
        if !valid_id(id) {
            return None;
        }
        let st = self.load_state();
        let s = st.get(id)?;
        let dir = s.linked.as_ref().map(PathBuf::from).unwrap_or_else(|| self.installed_dir(id));
        dir.is_dir().then_some(dir)
    }

    pub fn read_manifest(dir: &Path) -> Result<Manifest, String> {
        let bytes = fs::read(dir.join("plugin.json")).map_err(|_| format!("no plugin.json in {}", dir.display()))?;
        let m: Manifest = serde_json::from_slice(&bytes).map_err(|e| format!("plugin.json: {e}"))?;
        validate(&m)?;
        if let Some(icon) = &m.icon {
            match fs::metadata(dir.join(icon)) {
                Ok(meta) if meta.is_file() && meta.len() <= MAX_ICON => {}
                Ok(meta) if meta.is_file() => return Err(format!("icon \"{icon}\" is over {} KB", MAX_ICON / 1024)),
                _ => return Err(format!("plugin.json names the icon \"{icon}\", which isn't in the plugin")),
            }
        }
        if !dir.join(&m.entry).is_file() {
            return Err(format!("entry file {} is missing", m.entry));
        }
        Ok(m)
    }

    pub fn manifest(&self, id: &str) -> Result<Manifest, String> {
        Self::read_manifest(&self.root_of(id).ok_or("plugin is not installed")?)
    }

    /// The plugin's pipeline (its WebAssembly module, inside its folder), the models it uses, and the
    /// ones it brings (`ownModels`).
    pub fn engine_of(&self, id: &str) -> Result<(PathBuf, Vec<String>, Vec<serde_json::Value>), String> {
        let root = self.root_of(id).ok_or("plugin is not installed")?;
        let m = Self::read_manifest(&root)?;
        let rel = m.engine.ok_or("this plugin has no pipeline of its own (\"engine\" in its plugin.json)")?;
        let module = root.join(&rel);
        if !module.is_file() {
            return Err(format!("the plugin's pipeline {rel} is missing from its folder"));
        }
        Ok((module, m.models, m.own_models.into_iter().map(|om| whose(om, id)).collect()))
    }

    /// The models installed plugins bring, for the engine's catalogue (Local models lists and downloads
    /// them), each with the plugin it is of. A model id another plugin has taken already is not handed
    /// on: that plugin's `clashes` say so.
    pub fn own_models(&self) -> Vec<serde_json::Value> {
        declared(&self.list()).0
    }

    pub fn list(&self) -> Vec<PluginInfo> {
        let mut infos: Vec<PluginInfo> = self
            .load_state()
            .into_iter()
            .map(|(id, state)| {
                let dir = state.linked.clone().map(PathBuf::from).unwrap_or_else(|| self.installed_dir(&id));
                let (manifest, error) = match Self::read_manifest(&dir) {
                    Ok(m) => (Some(m), None),
                    Err(e) => (None, Some(e)),
                };
                let icon = manifest.as_ref().and_then(|m| icon_data(&dir, m.icon.as_deref()?));
                PluginInfo { manifest, id, state, dir: dir.to_string_lossy().into_owned(), error, icon, clashes: Vec::new() }
            })
            .collect();
        let mut clashes = declared(&infos).1;
        for info in &mut infos {
            info.clashes = clashes.remove(&info.id).unwrap_or_default();
        }
        infos
    }

    /// Granted permissions intersected with what the current manifest asks for.
    pub fn effective_permissions(&self, id: &str) -> Vec<String> {
        let st = self.load_state();
        let Some(s) = st.get(id) else { return vec![] };
        let Ok(m) = self.manifest(id) else { return vec![] };
        if !s.enabled {
            return vec![];
        }
        let mut out: Vec<String> = s.granted.iter().filter(|p| m.permissions.contains(p)).cloned().collect();
        // Each site the reader allowed: it and its subdomains, to contact and to open in a window.
        if out.iter().any(|p| p == "sites") {
            for d in &sites_of(id) {
                out.push(format!("network:*.{d}"));
                out.push(format!("login:*.{d}"));
            }
        }
        out
    }

    /// What an install or update cut short left: a plugin whose files were on their way out gets them
    /// back, and what was on its way in goes. Called as the app starts.
    pub fn tidy(&self) {
        let names = |dir: &Path| fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
        for name in names(&self.base).iter().filter(|n| n.starts_with(".extract-")) {
            let _ = fs::remove_dir_all(self.base.join(name));
        }
        let installed = self.base.join("installed");
        for name in names(&installed) {
            let Some((id, what)) = name.strip_prefix('.').and_then(|n| n.rsplit_once('.')) else { continue };
            if what == "old" && valid_id(id) && !installed.join(id).exists() {
                let _ = fs::rename(installed.join(&name), installed.join(id));
            } else if what == "old" || what == "new" {
                let _ = fs::remove_dir_all(installed.join(&name));
            }
        }
    }

    /// Where the plugin installed with this id comes from, when that isn't `source` (a repository, or a
    /// folder in place).
    fn from_elsewhere(prev: Option<&PluginState>, github: Option<&GitHubRef>, folder: &Path) -> Option<String> {
        let p = prev?;
        let same = match (&p.github, github) {
            (Some(a), Some(b)) => a.owner.eq_ignore_ascii_case(&b.owner) && a.repo.eq_ignore_ascii_case(&b.repo),
            (None, None) => p.linked.as_deref().map(Path::new) == Some(folder),
            _ => false,
        };
        (!same).then(|| p.source.clone())
    }

    fn commit_install(&self, m: &Manifest, files: &Path, source: String, agreed: Agreed, github: Option<(GitHubRef, String)>) -> Result<(), String> {
        let Agreed { granted, drop_data, .. } = agreed;
        let link = github.is_none();
        let _changing = changing();
        let mut st = self.state_to_change()?;
        let prev = st.get(&m.id).cloned();
        let elsewhere = Self::from_elsewhere(prev.as_ref(), github.as_ref().map(|(r, _)| r), files).is_some();
        if let Some(p) = &prev {
            // Same id from somewhere else: replace it, but never delete a linked folder.
            if p.linked.is_none() && link {
                let _ = fs::remove_dir_all(self.installed_dir(&m.id));
            }
        }
        if !link {
            let target = self.installed_dir(&m.id);
            let staging = self.base.join("installed").join(format!(".{}.new", m.id));
            let backup = self.base.join("installed").join(format!(".{}.old", m.id));
            let _ = fs::remove_dir_all(&staging);
            let _ = fs::remove_dir_all(&backup);
            copy_tree(files, &staging)?;
            if target.exists() {
                fs::rename(&target, &backup).map_err(|e| e.to_string())?;
            }
            if let Err(e) = fs::rename(&staging, &target) {
                let _ = fs::rename(&backup, &target);
                return Err(e.to_string());
            }
            let _ = fs::remove_dir_all(&backup);
        }
        let granted: Vec<String> = granted.into_iter().filter(|p| m.permissions.contains(p)).collect();
        let (github, commit) = match github {
            Some((r, c)) => (Some(r), Some(c)),
            None => (None, None),
        };
        st.insert(
            m.id.clone(),
            PluginState {
                enabled: prev.as_ref().map(|p| p.enabled).unwrap_or(true),
                // The vault was opened to the plugin from there, not to whatever has its id.
                allow_vault: !elsewhere && prev.as_ref().is_some_and(|p| p.allow_vault),
                granted,
                source,
                linked: link.then(|| files.to_string_lossy().into_owned()),
                github,
                commit,
                installed_at: now_ms(),
            },
        );
        self.save_state(&st)?;
        if elsewhere && drop_data {
            let _ = fs::remove_dir_all(self.data_dir(&m.id));
        }
        Ok(())
    }

    /// Look at a GitHub link or folder without installing anything.
    pub fn inspect(&self, input: &str) -> Result<Inspected, String> {
        match parse_source(input)? {
            Source::Local(_) if cfg!(mobile) => Err(NO_FOLDERS_HERE.into()),
            Source::Local(dir) => {
                let m = Self::read_manifest(&dir)?;
                let replaces = Self::from_elsewhere(self.load_state().get(&m.id), None, &dir);
                Ok(Inspected { manifest: m, kind: "local".into(), location: dir.to_string_lossy().into_owned(), commit: None, replaces })
            }
            Source::GitHub(r) => {
                let commit = self.gh_commit(&r)?;
                let m = self.gh_manifest(&r, &commit)?;
                runs_here(&m)?;
                let replaces = Self::from_elsewhere(self.load_state().get(&m.id), Some(&r), Path::new(""));
                Ok(Inspected { manifest: m, kind: "github".into(), location: r.url(), commit: Some(commit), replaces })
            }
        }
    }

    /// Install from a GitHub link (downloaded) or a folder (used in place): the plugin and the commit
    /// the reader looked at, when `agreed` names them, whatever was pushed since.
    pub fn install(&self, input: &str, agreed: Agreed, ctl: &Control) -> Result<Manifest, String> {
        match parse_source(input)? {
            Source::Local(_) if cfg!(mobile) => Err(NO_FOLDERS_HERE.into()),
            Source::Local(dir) => {
                let m = Self::read_manifest(&dir)?;
                check_id(&m, agreed.id.as_deref())?;
                self.commit_install(&m, &dir, dir.to_string_lossy().into_owned(), agreed, None)?;
                Ok(m)
            }
            Source::GitHub(r) => {
                let commit = match &agreed.commit {
                    Some(c) if c.len() == 40 && c.chars().all(|c| c.is_ascii_hexdigit()) => c.clone(),
                    Some(_) => return Err("not a commit".into()),
                    None => self.gh_commit(&r)?,
                };
                self.install_github(&r, &commit, agreed, ctl)
            }
        }
    }

    fn install_github(&self, r: &GitHubRef, commit: &str, agreed: Agreed, ctl: &Control) -> Result<Manifest, String> {
        let bytes = self.gh_archive(r, commit, ctl)?;
        let tmp = self.base.join(format!(".extract-{}", hex::encode(rand_bytes(6))));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let res = (|| {
            let root = extract_zip(&bytes, &tmp, r.path.as_deref())?;
            let m = Self::read_manifest(&root)?;
            check_id(&m, agreed.id.as_deref())?;
            runs_here(&m)?;
            if ctl.stopped() {
                return Err("stopped".into());
            }
            self.commit_install(&m, &root, r.url(), agreed, Some((r.clone(), commit.to_string())))?;
            Ok(m)
        })();
        let _ = fs::remove_dir_all(&tmp);
        res
    }

    /// Is a newer version on GitHub? Local folders are always current.
    /// A new commit counts only when plugin.json has a higher version.
    pub fn check_update(&self, id: &str) -> Result<Option<UpdateInfo>, String> {
        let st = self.load_state();
        let Some(s) = st.get(id) else { return Err("plugin is not installed".into()) };
        let Some(r) = s.github.clone() else { return Ok(None) };
        let commit = self.gh_commit(&r)?;
        if s.commit.as_deref() == Some(commit.as_str()) {
            return Ok(None);
        }
        let current = self.manifest(id)?;
        let remote = self.gh_manifest(&r, &commit)?;
        if remote.id != id {
            return Err(format!("the repository now holds the plugin \"{}\"", remote.id));
        }
        let cur = semver::Version::parse(&current.version).map_err(|e| e.to_string())?;
        let new = semver::Version::parse(&remote.version).map_err(|e| e.to_string())?;
        if new <= cur {
            return Ok(None);
        }
        let new_permissions = remote.permissions.iter().filter(|p| !s.granted.contains(p)).cloned().collect();
        Ok(Some(UpdateInfo { id: id.into(), current: current.version, latest: remote.version.clone(), new_permissions, manifest: remote, commit }))
    }

    /// Install the update the reader looked at: `commit`, the one `check_update` named then. Looked
    /// for again, it must still be that commit (one pushed since asks for what the reader never saw).
    /// Of the permissions it newly asks for, only those in `accept` (the ones shown and agreed to)
    /// are granted; the rest stay denied and the plugin runs without them.
    pub fn apply_update(&self, id: &str, commit: &str, accept: &[String], ctl: &Control) -> Result<Manifest, String> {
        let info = self.check_update(id)?.ok_or("already up to date")?;
        if !info.commit.eq_ignore_ascii_case(commit) {
            return Err("the update changed since you looked: look once more".into());
        }
        let st = self.load_state();
        let prev = st.get(id).cloned().unwrap_or_default();
        let r = prev.github.clone().ok_or("not installed from GitHub")?;
        let mut granted = prev.granted.clone();
        granted.extend(info.new_permissions.iter().filter(|p| accept.contains(p)).cloned());
        self.install_github(&r, &info.commit, Agreed { granted, id: Some(id.into()), ..Default::default() }, ctl)
    }

    pub fn set_state(&self, id: &str, enabled: Option<bool>, allow_vault: Option<bool>, granted: Option<Vec<String>>) -> Result<PluginState, String> {
        let _changing = changing();
        let mut st = self.state_to_change()?;
        let s = st.get_mut(id).ok_or("plugin is not installed")?;
        if let Some(v) = enabled {
            s.enabled = v;
        }
        if let Some(v) = allow_vault {
            s.allow_vault = v;
        }
        if let Some(g) = granted {
            s.granted = g;
        }
        let out = s.clone();
        self.save_state(&st)?;
        Ok(out)
    }

    pub fn uninstall(&self, id: &str, keep_data: bool) -> Result<(), String> {
        if !valid_id(id) {
            return Err("bad id".into());
        }
        let _changing = changing();
        let mut st = self.state_to_change()?;
        let s = st.remove(id).ok_or("plugin is not installed")?;
        if s.linked.is_none() {
            let _ = fs::remove_dir_all(self.installed_dir(id));
        }
        if !keep_data {
            let _ = fs::remove_dir_all(self.data_dir(id));
        }
        self.save_state(&st)
    }

    fn read_json(&self, id: &str, file: &str) -> serde_json::Value {
        fs::read(self.data_dir(id).join(file)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(serde_json::Value::Object(Default::default()))
    }

    pub fn storage_get(&self, id: &str) -> serde_json::Value {
        self.read_json(id, "storage.json")
    }

    pub fn storage_set(&self, id: &str, key: &str, value: serde_json::Value) -> Result<(), String> {
        let p = self.data_dir(id).join("storage.json");
        let _changing = changing();
        let mut obj: serde_json::Map<String, serde_json::Value> = read_to_change(&p)?;
        if value.is_null() {
            obj.remove(key);
        } else {
            obj.insert(key.into(), value);
        }
        let bytes = serde_json::to_vec(&obj).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_STORAGE {
            return Err("plugin storage is limited to 5 MB".into());
        }
        write_kept(&p, &bytes)
    }

    pub fn settings_get(&self, id: &str) -> serde_json::Value {
        self.read_json(id, "settings.json")
    }

    pub fn settings_set(&self, id: &str, values: serde_json::Value) -> Result<(), String> {
        if !values.is_object() {
            return Err("settings must be an object".into());
        }
        let _changing = changing();
        write_kept(&self.data_dir(id).join("settings.json"), &serde_json::to_vec_pretty(&values).map_err(|e| e.to_string())?)
    }
}

fn check_id(m: &Manifest, expect: Option<&str>) -> Result<(), String> {
    match expect {
        Some(id) if m.id != id => Err(format!("found the plugin \"{}\", expected \"{id}\"", m.id)),
        _ => Ok(()),
    }
}

fn rand_bytes(n: usize) -> Vec<u8> {
    use rand::RngCore;
    let mut v = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut v);
    v
}

/* ---------------- serving plugin files ---------------- */

pub const FRAME_HTML: &str = include_str!("plugin_frame.html");
pub const SDK_JS: &str = include_str!("../../src/plugins/sdk.js");

/// The content security policy of one plugin's frame, sent with everything served for that plugin.
/// It is the frame that it binds (the header means nothing on a script or a picture); plugin `id`'s
/// files are only ever shown in its own frame. A plugin's frame is a sandboxed iframe (`allow-scripts`
/// alone), so its origin is opaque and `'self'` would match nothing: its own files are named by where
/// the app serves them, `msplugin://localhost/<id>/` (`http://msplugin.localhost/<id>/` on Windows),
/// the path keeping one plugin's frame from loading another plugin's files.
///
/// What each part allows, and why:
/// - `default-src 'none'`: nothing that isn't named below. The frame is hidden; a plugin's UI (panels,
///   buttons, toasts) is drawn by the app from what the plugin sends by postMessage.
/// - `script-src <own files>`: the frame shell loads the SDK and the plugin's entry script from the
///   plugin's folder; both are files, so no inline script is needed, and none is allowed.
/// - `style-src 'unsafe-inline' <own files>`: a plugin may set styles in its (unseen) document.
/// - `img-src data: blob: <own files>`: pictures a plugin makes in its frame (canvases, decoded bytes
///   the app handed it) and its own assets. No remote hosts: plugins never load pictures from a
///   platform themselves, the app fetches them (`find_image`, `plugin_fetch`) after checking its hosts.
/// - `font-src data: <own files>`: a plugin's own fonts, should it ever draw text on a canvas.
/// - `worker-src blob:`: a plugin may do its heavy work in a worker made from a blob (allowed before
///   this policy was written out, so kept).
/// - `connect-src 'none'`: no fetch, XHR or sockets from the frame; a plugin's network goes through
///   `ms.net.fetch`, which the app checks against the hosts granted to it. The SDK fetches nothing.
/// - `frame-src 'none'`, `object-src 'none'`: no frames or plugins inside the frame.
/// - `base-uri 'none'`, `form-action 'none'`: no re-basing of the relative `__sdk.js` and entry
///   script, and no form can send anything anywhere.
pub fn frame_csp(id: &str) -> String {
    let own = format!("msplugin://localhost/{id}/ http://msplugin.localhost/{id}/");
    format!("default-src 'none'; script-src {own}; style-src 'unsafe-inline' {own}; img-src data: blob: {own}; font-src data: {own}; worker-src blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'")
}

/// WebRTC's peer connections turned off in one of the app's own pages, where the plugins' frames run:
/// they reach the network around the frames' policy (`frame_csp`), and the SDK's taking them away
/// doesn't hold for a blank frame a plugin makes inside its own. Off for the whole page, frames in
/// it included, from the next frame made: in WebKit (macOS, iOS) through its preferences' switch for
/// it, which isn't public, so a system without it is passed by (and says so). WebKitGTK (Linux) has
/// them off unless turned on, which wry doesn't do. WebView2 (Windows) has no such switch: there the
/// SDK's removal is all there is (docs/plugins.md).
pub fn no_peer_connections<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let _ = webview.with_webview(|w| {
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{msg_send, sel};
        objc2::rc::autoreleasepool(|_| {
            // SAFETY: `inner` is the page's WKWebView, alive while this runs on the main thread (where
            // `with_webview` runs it). `configuration` and `preferences` are WKWebView's and
            // WKWebViewConfiguration's own getters, each giving an object or nil (checked); the copy
            // `configuration` gives shares the page's preferences. The switch's setter is sent only when
            // the object answers to it, with the one BOOL it takes.
            unsafe {
                let Some(view) = (w.inner() as *mut AnyObject).as_ref() else { return };
                let config: *mut AnyObject = msg_send![view, configuration];
                let Some(config) = config.as_ref() else { return };
                let prefs: *mut AnyObject = msg_send![config, preferences];
                let Some(prefs) = prefs.as_ref() else { return };
                let can: Bool = msg_send![prefs, respondsToSelector: sel!(_setPeerConnectionEnabled:)];
                if can.as_bool() {
                    let _: () = msg_send![prefs, _setPeerConnectionEnabled: Bool::NO];
                } else {
                    eprintln!("[plugins] this system's web view has no switch for WebRTC: only the SDK takes it from plugins");
                }
            }
        });
    });
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let _ = webview;
}

pub fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}

/// What the msplugin protocol answers: the bytes, their content type, and the plugin's frame policy.
pub struct Served {
    pub body: Vec<u8>,
    pub content_type: &'static str,
    pub csp: String,
}

/// Resolve `/<id>/<path>` to what is served. `None` = not found.
pub fn serve(reg: &Registry, url_path: &str) -> Option<Served> {
    let decoded = percent_encoding::percent_decode_str(url_path).decode_utf8().ok()?;
    let trimmed = decoded.trim_start_matches('/');
    let (id, rest) = trimmed.split_once('/')?;
    let root = reg.root_of(id)?;
    let served = |body: Vec<u8>, content_type: &'static str| Some(Served { body, content_type, csp: frame_csp(id) });
    match rest {
        "__frame.html" => {
            let m = Registry::read_manifest(&root).ok()?;
            served(FRAME_HTML.replace("{{ENTRY}}", &m.entry).replace("{{ID}}", &m.id).into_bytes(), "text/html; charset=utf-8")
        }
        "__sdk.js" => served(SDK_JS.as_bytes().to_vec(), "text/javascript; charset=utf-8"),
        _ if safe_rel(rest) => {
            let p = root.join(rest);
            let canon_root = root.canonicalize().ok()?;
            let canon = p.canonicalize().ok()?;
            if !canon.starts_with(&canon_root) || !canon.is_file() {
                return None;
            }
            served(fs::read(&canon).ok()?, mime_for(rest))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ms-plugins-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn manifest(id: &str, version: &str, perms: &[&str]) -> Manifest {
        Manifest {
            id: id.into(),
            name: "Test".into(),
            version: version.into(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            entry: "index.js".into(),
            permissions: perms.iter().map(|s| s.to_string()).collect(),
            settings: vec![],
            min_app_version: None,
            models: Vec::new(),
            engine: None,
            own_models: Vec::new(),
            icon: None,
        }
    }

    fn none() -> Control {
        Control::default()
    }

    fn allow(perms: &[&str]) -> Agreed {
        Agreed { granted: perms.iter().map(|p| p.to_string()).collect(), ..Default::default() }
    }

    fn make_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            let opt: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
            for (name, data) in files {
                z.start_file(*name, opt).unwrap();
                z.write_all(data).unwrap();
            }
            z.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn validates_manifests() {
        assert!(validate(&manifest("page-reader", "1.2.3", &["media:read", "network:api.example.com", "network:*.example.org"])).is_ok());
        assert!(validate(&manifest("Bad_Id", "1.0.0", &[])).is_err());
        assert!(validate(&manifest("ok", "one", &[])).is_err());
        assert!(validate(&manifest("ok", "1.0.0", &["filesystem"])).is_err());
        assert!(validate(&manifest("ok", "1.0.0", &["network:localhost"])).is_err());
        let mut m = manifest("ok", "1.0.0", &[]);
        m.entry = "../evil.js".into();
        assert!(validate(&m).is_err());
        m.entry = "src/main.js".into();
        assert!(validate(&m).is_ok());
        m.min_app_version = Some("99.0.0".into());
        assert!(validate(&m).unwrap_err().contains("needs Quire"));
    }

    #[test]
    fn models_are_handed_on_with_their_plugin_and_a_taken_id_is_a_clash() {
        let info = |id: &str, models: &[&str]| {
            let mut m = manifest(id, "1.0.0", &["engine"]);
            m.own_models = models.iter().map(|x| serde_json::json!({ "id": x, "name": x, "files": [] })).collect();
            PluginInfo { manifest: Some(m), id: id.into(), state: PluginState::default(), dir: String::new(), error: None, icon: None, clashes: vec![] }
        };
        let (models, clashes) = declared(&[info("aa", &["spot", "own-a"]), info("bb", &["spot", "own-b"])]);
        let got: Vec<(&str, &str)> = models.iter().map(|m| (m["id"].as_str().unwrap(), m["plugin"].as_str().unwrap())).collect();
        assert_eq!(got, [("spot", "aa"), ("own-a", "aa"), ("own-b", "bb")]);
        assert!(!clashes.contains_key("aa"));
        assert_eq!(clashes["bb"].len(), 1);
        assert!(clashes["bb"][0].contains("\"spot\"") && clashes["bb"][0].contains("\"aa\""), "{}", clashes["bb"][0]);
    }

    #[test]
    fn validates_a_pipeline_and_its_own_models() {
        let mut m = manifest("page-cleaner", "2.0.0", &["media:read", "engine"]);
        m.engine = Some("engine.wasm".into());
        assert!(validate(&m).is_ok());
        for bad in ["../engine.wasm", "/abs/engine.wasm", "engine.js"] {
            m.engine = Some(bad.into());
            assert!(validate(&m).unwrap_err().contains(".wasm"), "{bad}");
        }
        m.engine = Some("engine.wasm".into());
        let file = serde_json::json!({ "repository": "", "revision": "", "name": "seg.pt", "size": 1 });
        m.own_models = vec![serde_json::json!({ "id": "my-model", "name": "Spot finder", "files": [file] })];
        assert!(validate(&m).unwrap_err().contains("named in models"), "an own model must be named in models");
        m.models = vec!["my-model".into()];
        assert!(validate(&m).is_ok());
        for bad in [
            serde_json::json!({ "id": "My-Model", "name": "x", "files": [file] }),
            serde_json::json!({ "id": "my-model", "name": " ", "files": [file] }),
            serde_json::json!({ "id": "my-model", "name": "x", "files": [] }),
            serde_json::json!({ "id": "my-model", "name": "x", "files": [{ "name": "../seg.pt" }] }),
        ] {
            m.own_models = vec![bad.clone()];
            assert!(validate(&m).is_err(), "{bad}");
        }
        // Published: a repository on Hugging Face, at a commit.
        let commit = "0123456789abcdef0123456789abcdef01234567";
        for (repository, revision, ok) in [
            ("ann/spot-finder", commit, true),
            ("ann/spot_finder.v2", commit, true),
            ("", commit, true),
            ("ann/spot-finder", "main", false),
            ("ann/spot-finder", "", false),
            ("ann/spot-finder", &commit[1..], false),
            ("ann/spot-finder", "0123456789abcdef0123456789abcdef0123456g", false),
            ("ann", commit, false),
            ("ann/spot/finder", commit, false),
            ("../spot", commit, false),
            ("ann/..", commit, false),
            ("ann/.", commit, false),
            ("/spot", commit, false),
            ("ann/spot finder", commit, false),
            ("ann\\spot", commit, false),
            ("", "main", false),
        ] {
            let file = serde_json::json!({ "repository": repository, "revision": revision, "name": "seg.pt", "size": 1 });
            m.own_models = vec![serde_json::json!({ "id": "my-model", "name": "x", "files": [file] })];
            assert_eq!(validate(&m).is_ok(), ok, "{repository:?} at {revision:?}");
        }
        m.own_models = vec![serde_json::json!({ "id": "my-model", "name": "x", "files": [file] }); 11];
        assert!(validate(&m).unwrap_err().contains("at most 10"));
    }

    #[test]
    fn a_model_the_engine_couldnt_take_is_refused_with_the_plugin() {
        let mut m = manifest("page-cleaner", "2.0.0", &["engine"]);
        let model = |id: &str, more: serde_json::Value, file: serde_json::Value| {
            let mut v = serde_json::json!({ "id": id, "name": "x", "files": [{ "name": "seg.pt" }] });
            v.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            v["files"][0].as_object_mut().unwrap().extend(file.as_object().unwrap().clone());
            v
        };
        let none = || serde_json::json!({});
        let mut ok = |id: &str, more, file| {
            m.models = vec![id.into()];
            m.own_models = vec![model(id, more, file)];
            validate(&m)
        };
        assert!(ok("mine", serde_json::json!({ "note": "n", "runtimes": true }), serde_json::json!({ "size": 5, "dataset": false })).is_ok());
        for bad in [serde_json::json!({ "note": 1 }), serde_json::json!({ "runtimes": "yes" }), serde_json::json!({ "note": null })] {
            assert!(ok("mine", bad.clone(), none()).is_err(), "{bad}");
        }
        for bad in [serde_json::json!({ "size": "5" }), serde_json::json!({ "size": -1 }), serde_json::json!({ "size": 1.5 }), serde_json::json!({ "dataset": 1 }), serde_json::json!({ "size": null })] {
            assert!(ok("mine", none(), bad.clone()).is_err(), "{bad}");
        }
        // Every model the engine lists is one a plugin can't name its own after.
        let engine = include_str!("../../engine/src/models.rs");
        let (_, list) = engine.split_once("static MODELS").expect("the engine's models");
        let ids: Vec<&str> = list.lines().take_while(|l| *l != "];").filter_map(|l| l.trim().strip_prefix("id: \"")?.strip_suffix("\",")).collect();
        assert!(ids.len() >= 11, "{ids:?}");
        for id in ids.into_iter().chain(["all"]) {
            assert!(ENGINE_MODELS.contains(&id), "{id}");
        }
        assert!(ok("all", none(), none()).unwrap_err().contains("engine's own"));
    }

    #[test]
    fn what_a_plugin_keeps_survives_changes_at_once_and_a_damaged_file_is_set_aside() {
        let base = tmp("kept");
        let reg = Registry::new(base.clone());
        std::thread::scope(|s| {
            for n in 0..16 {
                let reg = &reg;
                s.spawn(move || reg.storage_set("demo", &format!("k{n}"), n.into()).unwrap());
            }
        });
        assert_eq!(reg.storage_get("demo").as_object().unwrap().len(), 16);
        let p = reg.data_dir("demo").join("storage.json");
        fs::write(&p, b"{\"k1\": 1, ").unwrap();
        assert_eq!(reg.storage_get("demo"), serde_json::json!({}), "reading leaves it where it is");
        reg.storage_set("demo", "new", 1.into()).unwrap();
        assert_eq!(reg.storage_get("demo"), serde_json::json!({ "new": 1 }));
        assert_eq!(fs::read(reg.data_dir("demo").join("storage.json.damaged")).unwrap(), b"{\"k1\": 1, ");
        // One that can't be read is never written over.
        fs::create_dir_all(reg.state_path()).unwrap();
        assert!(reg.set_state("demo", Some(true), None, None).unwrap_err().contains("couldn't be read"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn what_an_install_cut_short_left_is_tidied() {
        let base = tmp("tidy");
        let reg = Registry::new(base.clone());
        let at = |p: &str| base.join("installed").join(p);
        for p in [".gone.old", ".here.old", "here", ".here.new"] {
            fs::create_dir_all(at(p)).unwrap();
            fs::write(at(p).join("index.js"), p).unwrap();
        }
        fs::create_dir_all(base.join(".extract-00ff")).unwrap();
        reg.tidy();
        let mut left: Vec<_> = fs::read_dir(base.join("installed")).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["gone", "here"]);
        assert_eq!((fs::read(at("gone/index.js")).unwrap(), fs::read(at("here/index.js")).unwrap()), (b".gone.old".to_vec(), b"here".to_vec()));
        assert!(!base.join(".extract-00ff").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn network_permission_matching() {
        let g = vec!["network:api.example.com".to_string(), "network:*.example.net".to_string()];
        assert!(url_allowed(&g, "https://api.example.com/v1/pages").is_ok());
        assert!(url_allowed(&g, "https://api.example.net/v2/read").is_ok());
        assert!(url_allowed(&g, "https://example.net/").is_ok());
        assert!(url_allowed(&g, "https://evil.com/?api.example.com").is_err());
        assert!(url_allowed(&g, "https://api.example.com.evil.com/").is_err());
        assert!(url_allowed(&g, "http://api.example.com/").is_err(), "https only");
        assert!(url_allowed(&[], "https://api.example.com/").is_err());
    }

    #[test]
    fn find_permissions_and_sign_in_hosts() {
        assert!(validate(&manifest("example-find", "0.1.0", &["find", "library:storage", "login:login.example.org", "network:*.img.example.org"])).is_ok());
        assert!(validate(&manifest("bad", "0.1.0", &["login:localhost"])).unwrap_err().contains("invalid host"));
        let g = vec!["login:login.example.org".to_string(), "network:i.img.example.org".to_string()];
        assert!(login_allowed(&g, "https://login.example.org/sign-in?code_challenge=x").is_ok());
        assert!(login_allowed(&g, "http://login.example.org/sign-in").is_err(), "https only");
        assert!(login_allowed(&g, "https://i.img.example.org/").is_err(), "network: doesn't let a plugin open sign-in pages");
        assert!(url_allowed(&g, "https://login.example.org/v1/works").is_err(), "login: doesn't let a plugin fetch");
    }

    #[test]
    fn parses_github_links_and_paths() {
        let gh = |o: &str, r: &str, git_ref: Option<&str>, path: Option<&str>| Source::GitHub(GitHubRef { owner: o.into(), repo: r.into(), git_ref: git_ref.map(Into::into), path: path.map(Into::into) });
        assert_eq!(parse_source("https://github.com/ann/page-reader").unwrap(), gh("ann", "page-reader", None, None));
        assert_eq!(parse_source("  github.com/ann/page-reader.git/ ").unwrap(), gh("ann", "page-reader", None, None));
        assert_eq!(parse_source("git@github.com:ann/mt.git").unwrap(), gh("ann", "mt", None, None));
        assert_eq!(parse_source("https://github.com/ann/ms/tree/main/examples/plugins/page-reader").unwrap(), gh("ann", "ms", Some("main"), Some("examples/plugins/page-reader")));
        assert_eq!(parse_source("https://github.com/ann/ms/blob/v2.0/x/plugin.json").unwrap(), gh("ann", "ms", Some("v2.0"), Some("x")));
        assert_eq!(parse_source("https://github.com/ann/ms?tab=readme").unwrap(), gh("ann", "ms", None, None));
        assert!(parse_source("https://github.com/ann").is_err());
        assert!(parse_source("https://github.com/ann/ms/issues/3").is_err());
        assert!(parse_source("https://github.com/ann/ms/tree/main/../../etc").is_err());
        assert!(parse_source("https://gitlab.com/ann/ms").is_err());
        assert!(parse_source("my-plugin").is_err(), "relative paths are ambiguous");
        assert_eq!(parse_source("/Users/ann/p/plugin.json").unwrap(), Source::Local(PathBuf::from("/Users/ann/p")));
        assert_eq!(parse_source("'/Users/ann/My Plugin'").unwrap(), Source::Local(PathBuf::from("/Users/ann/My Plugin")));
        assert_eq!(parse_source("file:///Users/ann/My%20Plugin").unwrap(), Source::Local(PathBuf::from("/Users/ann/My Plugin")));
        assert!(matches!(parse_source("C:\\plugins\\mt").unwrap(), Source::Local(_)));
        let r = GitHubRef { owner: "ann".into(), repo: "ms".into(), git_ref: None, path: Some("p/x".into()) };
        assert_eq!(r.url(), "https://github.com/ann/ms/tree/HEAD/p/x");
        assert_eq!(parse_source(&r.url()).unwrap(), Source::GitHub(GitHubRef { git_ref: None, ..r }));
    }

    #[test]
    fn archive_extraction_is_safe_and_finds_the_plugin() {
        let base = tmp("zip");
        let good = serde_json::to_vec(&manifest("demo", "1.0.0", &[])).unwrap();
        let x = |z: &[u8], sub: Option<&str>| {
            let d = base.join(format!("x{}", hex::encode(rand_bytes(4))));
            fs::create_dir_all(&d).unwrap();
            extract_zip(z, &d, sub).map(|p| p.strip_prefix(&d).unwrap().to_path_buf())
        };
        // GitHub archives have one top-level folder.
        assert_eq!(x(&make_zip(&[("ann-demo-abc/plugin.json", &good), ("ann-demo-abc/index.js", b"")]), None).unwrap(), PathBuf::from("ann-demo-abc"));
        assert_eq!(x(&make_zip(&[("ann-ms-abc/README.md", b""), ("ann-ms-abc/p/demo/plugin.json", &good)]), Some("p/demo")).unwrap(), PathBuf::from("ann-ms-abc/p/demo"));
        assert!(x(&make_zip(&[("ann-ms-abc/p/demo/plugin.json", &good)]), None).unwrap_err().contains("tree/main/folder"));
        // Path traversal is refused before anything is written outside.
        assert!(x(&make_zip(&[("plugin.json", &good), ("../../escape.js", b"x")]), None).is_err());
        assert!(!base.join("escape.js").exists() && !base.parent().unwrap().join("escape.js").exists());
        // Too many files: refused before any is written.
        let names: Vec<String> = (0..=MAX_ENTRIES).map(|i| format!("p/{i}.js")).collect();
        let many = make_zip(&names.iter().map(|n| (n.as_str(), &b""[..])).collect::<Vec<_>>());
        let d = base.join("many");
        fs::create_dir_all(&d).unwrap();
        assert!(extract_zip(&many, &d, None).unwrap_err().contains("more than"));
        assert!(!d.join("p").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_plugin_shows_its_own_logo_and_one_it_names_must_be_there() {
        let base = tmp("logo");
        let reg = Registry::new(base.join("reg"));
        let src = base.join("Logo Plugin");
        fs::create_dir_all(src.join("art")).unwrap();
        fs::write(src.join("index.js"), b"").unwrap();
        let mut m = manifest("logo", "1.0.0", &[]);
        let write = |m: &Manifest| fs::write(src.join("plugin.json"), serde_json::to_vec(m).unwrap()).unwrap();

        // Named but missing, the wrong kind, outside the plugin, too big: refused, saying why.
        m.icon = Some("art/logo.png".into());
        write(&m);
        assert!(reg.inspect(src.to_str().unwrap()).unwrap_err().contains("isn't in the plugin"));
        for bad in ["art/logo.exe", "../logo.png", "/logo.png"] {
            m.icon = Some(bad.into());
            assert!(validate(&m).is_err(), "{bad}");
        }
        m.icon = Some("art/logo.png".into());
        write(&m);
        fs::write(src.join("art/logo.png"), vec![0u8; MAX_ICON as usize + 1]).unwrap();
        assert!(reg.inspect(src.to_str().unwrap()).unwrap_err().contains("over 256 KB"));

        // There and small: listed with the plugin, ready to show.
        fs::write(src.join("art/logo.png"), b"\x89PNG").unwrap();
        reg.install(src.to_str().unwrap(), Agreed::default(), &none()).unwrap();
        let listed = reg.list().into_iter().find(|p| p.id == "logo").unwrap();
        assert_eq!(listed.icon.as_deref(), Some("data:image/png;base64,iVBORw=="));
        // A plugin naming none has none.
        m.icon = None;
        write(&m);
        assert!(reg.list().into_iter().find(|p| p.id == "logo").unwrap().icon.is_none());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn local_folder_is_used_in_place() {
        let base = tmp("local");
        let reg = Registry::new(base.join("reg"));
        let src = base.join("My Plugin");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("plugin.json"), serde_json::to_vec(&manifest("demo", "1.0.0", &["storage"])).unwrap()).unwrap();
        fs::write(src.join("index.js"), b"ms.log('v1')").unwrap();

        let seen = reg.inspect(src.to_str().unwrap()).unwrap();
        assert_eq!((seen.kind.as_str(), seen.manifest.id.as_str()), ("local", "demo"));
        let m = reg.install(&format!("{}/plugin.json", src.display()), allow(&["storage", "media:read"]), &none()).unwrap();
        assert_eq!(m.id, "demo");
        let st = reg.load_state();
        assert_eq!(st["demo"].granted, vec!["storage".to_string()], "grants are limited to what the manifest asks");
        assert_eq!(st["demo"].linked.as_deref(), Some(src.to_str().unwrap()));
        assert!(!reg.installed_dir("demo").exists(), "nothing is copied");
        assert!(reg.check_update("demo").unwrap().is_none(), "local folders are always current");

        // Edits show up immediately.
        fs::write(src.join("index.js"), b"ms.log('v2')").unwrap();
        assert_eq!(serve(&reg, "/demo/index.js").unwrap().body, b"ms.log('v2')");
        let frame = serve(&reg, "/demo/__frame.html").unwrap();
        assert!(String::from_utf8(frame.body).unwrap().contains("index.js"));
        assert!(frame.content_type.starts_with("text/html"));
        // The frame's policy names this plugin's own files and nothing of the network.
        assert!(frame.csp.contains("script-src msplugin://localhost/demo/ http://msplugin.localhost/demo/;"), "{}", frame.csp);
        assert!(frame.csp.contains("connect-src 'none'"));
        assert!(!frame.csp.contains("'self'"), "a sandboxed frame has no origin for 'self' to name");
        assert!(serve(&reg, "/demo/..%2F..%2Fstate.json").is_none());
        assert!(serve(&reg, "/nope/index.js").is_none());

        reg.storage_set("demo", "k", serde_json::json!({"a": 1})).unwrap();
        assert_eq!(reg.storage_get("demo")["k"]["a"], 1);
        reg.uninstall("demo", false).unwrap();
        assert!(src.join("index.js").is_file(), "uninstall leaves the user's folder alone");
        assert!(!reg.data_dir("demo").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn sites_the_reader_allows_are_its_hosts_with_their_subdomains() {
        let base = tmp("sites");
        let reg = Registry::new(base.join("reg"));
        let src = base.join("Sites");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("plugin.json"), serde_json::to_vec(&manifest("demo", "1.0.0", &["find", "sites"])).unwrap()).unwrap();
        fs::write(src.join("index.js"), b"").unwrap();
        reg.install(&format!("{}/plugin.json", src.display()), allow(&["find", "sites"]), &none()).unwrap();
        assert!(set_sites("demo", vec!["*.example.org".into()]).is_err(), "a domain, not a pattern");
        assert!(set_sites("demo", vec!["not a host".into()]).is_err());
        assert_eq!(set_sites("demo", vec![" Example.ORG ".into(), "example.org".into(), "gallery.example.net".into()]).unwrap(), vec!["example.org".to_string(), "gallery.example.net".to_string()]);
        assert!(!fs::read_to_string(base.join("reg").join("state.json")).unwrap().contains("example.org"), "not written on this computer");
        let granted = reg.effective_permissions("demo");
        assert!(url_allowed(&granted, "https://i3.example.org/1/2.jpg").is_ok(), "its image hosts too");
        assert!(login_allowed(&granted, "https://example.org/").is_ok());
        assert!(url_allowed(&granted, "https://example.com/").is_err());
        // Without `sites` granted, the sites give nothing.
        reg.set_state("demo", None, None, Some(vec!["find".into()])).unwrap();
        assert!(url_allowed(&reg.effective_permissions("demo"), "https://example.org/").is_err());
        let _ = fs::remove_dir_all(&base);
    }

    /// A tiny stand-in for api.github.com and raw.githubusercontent.com.
    fn fake_github(routes: std::sync::Arc<std::sync::Mutex<BTreeMap<String, Vec<u8>>>>) -> String {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                if r.read_line(&mut line).is_err() {
                    continue;
                }
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).is_err() || h == "\r\n" || h.is_empty() {
                        break;
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let body = routes.lock().unwrap().get(&path).cloned();
                match body {
                    Some(body) => {
                        let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                        let _ = s.write_all(&body);
                    }
                    None => {
                        let _ = write!(s, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                }
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn installs_from_github_and_updates_from_the_same_repository() {
        let base = tmp("github");
        let routes = std::sync::Arc::new(std::sync::Mutex::new(BTreeMap::new()));
        let host = fake_github(routes.clone());
        let mut reg = Registry::new(base.join("reg"));
        reg.gh = GitHubHosts { api: host.clone(), raw: format!("{host}/raw") };

        let c1 = "a".repeat(40);
        let c2 = "b".repeat(40);
        let c3 = "c".repeat(40);
        let m1 = serde_json::to_vec(&manifest("upd", "1.0.0", &["storage"])).unwrap();
        let m2 = serde_json::to_vec(&manifest("upd", "1.1.0", &["storage", "overlay"])).unwrap();
        let publish = |commit: &str, manifest: &[u8], js: &[u8]| {
            let mut r = routes.lock().unwrap();
            r.insert("/repos/ann/ms/commits/HEAD".into(), commit.as_bytes().to_vec());
            r.insert(format!("/raw/ann/ms/{commit}/plugins/upd/plugin.json"), manifest.to_vec());
            let top = format!("ann-ms-{}", &commit[..7]);
            r.insert(
                format!("/repos/ann/ms/zipball/{commit}"),
                make_zip(&[(&format!("{top}/README.md"), b"repo"), (&format!("{top}/plugins/upd/plugin.json"), manifest), (&format!("{top}/plugins/upd/index.js"), js)]),
            );
        };
        publish(&c1, &m1, b"v1");
        let link = "https://github.com/ann/ms/tree/HEAD/plugins/upd";

        let seen = reg.inspect(link).unwrap();
        assert_eq!((seen.kind.as_str(), seen.manifest.version.as_str()), ("github", "1.0.0"));
        assert_eq!(seen.location, link);
        // Pushed after the reader looked: what they saw is what is installed.
        publish(&"f".repeat(40), &m1, b"not seen");
        assert!(seen.replaces.is_none());
        let stopped = Control::default();
        stopped.stop();
        assert_eq!(reg.install(link, Agreed { commit: seen.commit.clone(), ..allow(&["storage"]) }, &stopped).unwrap_err(), "stopped");
        assert!(reg.load_state().is_empty());
        reg.install(link, Agreed { id: Some("upd".into()), commit: seen.commit, ..allow(&["storage"]) }, &none()).unwrap();
        publish(&c1, &m1, b"v1");
        assert_eq!(fs::read(reg.installed_dir("upd").join("index.js")).unwrap(), b"v1");
        assert!(!reg.installed_dir("upd").join("README.md").exists(), "only the plugin's folder is kept");
        assert_eq!(reg.load_state()["upd"].commit.as_deref(), Some(c1.as_str()));
        assert!(reg.check_update("upd").unwrap().is_none(), "same commit");

        // A new commit without a version bump is not an update.
        publish(&c3, &m1, b"v1-wip");
        assert!(reg.check_update("upd").unwrap().is_none());

        // A version bump is, with the new permission listed.
        publish(&c2, &m2, b"v2");
        let info = reg.check_update("upd").unwrap().expect("update available");
        assert_eq!((info.latest.as_str(), info.commit.as_str()), ("1.1.0", c2.as_str()));
        assert_eq!(info.new_permissions, vec!["overlay".to_string()]);

        // Declining new permissions still updates, without granting them.
        let m = reg.apply_update("upd", &c2, &[], &none()).unwrap();
        assert_eq!(m.version, "1.1.0");
        assert_eq!(fs::read(reg.installed_dir("upd").join("index.js")).unwrap(), b"v2");
        assert_eq!(reg.effective_permissions("upd"), vec!["storage".to_string()]);
        assert!(reg.check_update("upd").unwrap().is_none(), "now current");

        // An update pushed after the reader looked, asking for more: refused, nothing granted.
        let c4 = "d".repeat(40);
        let c5 = "e".repeat(40);
        let m3 = serde_json::to_vec(&manifest("upd", "1.2.0", &["storage", "overlay", "viewer"])).unwrap();
        let m4 = serde_json::to_vec(&manifest("upd", "1.3.0", &["storage", "overlay", "viewer", "media:read", "media:write"])).unwrap();
        publish(&c4, &m3, b"v3");
        let seen = reg.check_update("upd").unwrap().expect("update available");
        assert_eq!(seen.new_permissions, vec!["overlay".to_string(), "viewer".to_string()]);
        publish(&c5, &m4, b"v4");
        let err = reg.apply_update("upd", &seen.commit, &seen.new_permissions, &none()).unwrap_err();
        assert!(err.contains("changed"), "{err}");
        assert_eq!(fs::read(reg.installed_dir("upd").join("index.js")).unwrap(), b"v2");
        assert_eq!(reg.effective_permissions("upd"), vec!["storage".to_string()]);
        // Looked at again: only what was agreed to is granted, not what else it asks for, nor
        // anything named that it doesn't newly ask for.
        let seen = reg.check_update("upd").unwrap().expect("update available");
        assert_eq!(seen.commit, c5);
        reg.apply_update("upd", &c5, &["viewer".into(), "media:read".into(), "find".into()], &none()).unwrap();
        assert_eq!(fs::read(reg.installed_dir("upd").join("index.js")).unwrap(), b"v4");
        let mut granted = reg.effective_permissions("upd");
        granted.sort();
        assert_eq!(granted, vec!["media:read".to_string(), "storage".to_string(), "viewer".to_string()]);

        // Its id from another place: the vault isn't open to that one, and it has the data only when kept.
        let own = base.join("own");
        fs::create_dir_all(&own).unwrap();
        fs::write(own.join("plugin.json"), &m1).unwrap();
        fs::write(own.join("index.js"), b"mine").unwrap();
        let from = own.to_str().unwrap();
        reg.set_state("upd", None, Some(true), None).unwrap();
        reg.storage_set("upd", "k", 1.into()).unwrap();
        assert_eq!(reg.inspect(from).unwrap().replaces.as_deref(), Some(link));
        assert!(reg.inspect(link).unwrap().replaces.is_none());
        reg.install(from, allow(&["storage"]), &none()).unwrap();
        assert!(!reg.load_state()["upd"].allow_vault);
        assert_eq!(reg.storage_get("upd")["k"], 1);
        reg.set_state("upd", None, Some(true), None).unwrap();
        reg.install(from, allow(&["storage"]), &none()).unwrap();
        assert!(reg.load_state()["upd"].allow_vault, "the same folder again");
        assert_eq!(reg.inspect(link).unwrap().replaces.as_deref(), Some(from));
        reg.install(link, Agreed { drop_data: true, ..allow(&["storage"]) }, &none()).unwrap();
        assert!(!reg.load_state()["upd"].allow_vault);
        assert_eq!(reg.storage_get("upd"), serde_json::json!({}));

        // A missing repository gives a readable error and changes nothing.
        let err = reg.install("https://github.com/ann/missing", Agreed::default(), &none()).unwrap_err();
        assert!(err.contains("not found on GitHub"), "{err}");
        assert_eq!(fs::read(reg.installed_dir("upd").join("index.js")).unwrap(), b"v4");
        let _ = fs::remove_dir_all(&base);
    }
}

//! What the app's own protocols answer and who may ask: `thumb://` (small copies of pictures),
//! `media://` (the library's files as they are on the drive, in ranges), `vault://` (an open vault's
//! files, in ranges), the content types they and `staged://` send, and the checks that only the app's
//! own window reaches them and the backend.

use crate::vault::{self, Vault};
use crate::video::{video_frame_at, video_input, video_thumb};
use crate::{idle, library, media, pdf, thumbs, with_ctx_read, VaultState};
use std::path::{Path, PathBuf};
use tauri::Manager;

/// The thumbnail a thumb:// request asks for: from memory, from the vault's encrypted copies,
/// or made now from the picture.
pub(crate) fn thumb_for(app: &tauri::AppHandle, uri: &tauri::http::Uri) -> Result<std::sync::Arc<thumbs::Thumb>, (u16, String)> {
    let decode = |s: &str| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned();
    let path = PathBuf::from(decode(uri.path().trim_start_matches('/')));
    let mut width = 320;
    let mut root = None;
    // A face cut out of it (People), instead of the whole picture: its box and how much around it.
    let mut face: Option<[f32; 4]> = None;
    let mut around = 1.8f32;
    // A face in a video: the second of the frame it was seen in.
    let mut at: Option<f64> = None;
    for pair in uri.query().unwrap_or("").split('&') {
        match pair.split_once('=') {
            Some(("w", v)) => width = v.parse().unwrap_or(320),
            Some(("at", v)) => at = v.parse::<f64>().ok().filter(|a| a.is_finite() && *a >= 0.0),
            Some(("root", v)) => root = Some(PathBuf::from(decode(v))),
            Some(("face", v)) => {
                let n: Vec<f32> = decode(v).split(',').filter_map(|x| x.parse().ok()).collect();
                face = (n.len() == 4 && n.iter().all(|x| x.is_finite())).then(|| [n[0], n[1], n[2], n[3]]);
            }
            Some(("around", v)) => around = v.parse::<f32>().ok().filter(|a| a.is_finite()).unwrap_or(1.8).clamp(1.0, 4.0),
            _ => {}
        }
    }
    // A PDF's page may be asked for larger than a thumbnail: the viewer shows it from here.
    let page_width = width.clamp(64, 3200);
    let width = if face.is_some() { thumbs::face_side(width) } else { thumbs::bucket(width) };
    // The key a copy is kept under: a face's has its box too.
    let keyed = |k: String| match face {
        Some([a, b, c, d]) => format!("{k}|face {a:.4} {b:.4} {c:.4} {d:.4} {around:.2}{}", at.map(|t| format!(" @{t:.2}")).unwrap_or_default()),
        None => k,
    };
    let root = root.ok_or((400, "no root".to_string()))?;
    let path = library::in_library(&root, &path).map_err(|e| (403, e))?;
    // A PDF album's page (the PDF itself: its first), drawn at that width.
    if let Some((pdf, page)) = pdf::split_page(&path.to_string_lossy()).or_else(|| pdf::is_pdf(&path).then(|| (path.clone(), 1))) {
        let vs = app.state::<VaultState>();
        let (size, modified) = with_ctx_read(&vs, &root, |ctx| ctx.stat(&pdf)).ok_or((404, "no such PDF".to_string()))?;
        let width = if page_width > width { page_width } else { width };
        let key = thumbs::key(&format!("{}#{page}", pdf.to_string_lossy()), size, modified, width);
        if let Some(t) = thumbs::cached(&key) {
            return Ok(t);
        }
        let made = {
            // Its turn first, then the PDF read: those waiting hold nothing of it.
            let _turn = thumbs::Slot::take();
            if let Some(t) = thumbs::cached(&key) {
                return Ok(t);
            }
            let bytes = pdf::bytes_of((&pdf, size, modified), || with_ctx_read(&vs, &root, |ctx| ctx.read_all(&pdf))).map_err(|e| (404, e))?;
            pdf::render(&bytes, page, width).and_then(|img| thumbs::encode(image::DynamicImage::ImageRgb8(img))).map_err(|e| (415, e))?
        };
        let t = std::sync::Arc::new(made);
        thumbs::keep(key, t.clone());
        return Ok(t);
    }
    let kind = media::classify(&path);
    let is_raw = kind == Some(media::MediaKind::Raw);
    if kind == Some(media::MediaKind::Video) {
        // The video's picture for its tile, in an open vault (outside one the window makes its own).
        let Some(bbox) = face else {
            return video_thumb(&app.state::<VaultState>().0, &root, &path, width);
        };
        // A face in a video: cut from the frame at its moment (kept in memory only, like other faces).
        let Some(at) = at else { return Err((415, "not a picture".into())) };
        let vs = app.state::<VaultState>();
        let (size, modified) = with_ctx_read(&vs, &root, |ctx| ctx.stat(&path)).ok_or((404, "no such video".to_string()))?;
        let key = keyed(thumbs::key(&path.to_string_lossy(), size, modified, width));
        if let Some(t) = thumbs::cached(&key) {
            return Ok(t);
        }
        let made = {
            let _turn = thumbs::Slot::take();
            if let Some(t) = thumbs::cached(&key) {
                return Ok(t);
            }
            let input = video_input(&vs, &root, &path).map_err(|e| (500, e))?;
            let png = video_frame_at(&input.arg, at).map_err(|e| (415, e))?;
            thumbs::face(&png, false, bbox, around, width).map_err(|e| (415, e))?
        };
        let t = std::sync::Arc::new(made);
        thumbs::keep(key, t.clone());
        return Ok(t);
    }
    if !matches!(kind, Some(media::MediaKind::Image) | Some(media::MediaKind::Raw)) {
        return Err((415, "not a picture".into()));
    }
    let shown = path.to_string_lossy().into_owned();
    let state = app.state::<VaultState>();
    // In an open vault: the encrypted copy kept from before, else the picture's entry, decrypted once
    // its turn comes.
    let in_vault = {
        let guard = state.0.read().unwrap_or_else(|p| p.into_inner());
        match guard.as_ref().filter(|v| v.root == root) {
            Some(v) => {
                let rel = path.strip_prefix(&root).ok().map(|r| media::rel_key(Path::new(""), r));
                match rel.and_then(|r| v.entry_by_rel(&r).cloned()) {
                    Some(e) => {
                        let key = keyed(thumbs::key(&shown, e.size, e.mtime, width));
                        if let Some(t) = thumbs::cached(&key) {
                            return Ok(t);
                        }
                        // Thumbnails are kept in the vault too; face crops only in memory.
                        let name = face.is_none().then(|| format!("{}-{width}", e.id));
                        if let Some(bytes) = name.as_ref().and_then(|n| v.read_thumb(n)) {
                            let t = std::sync::Arc::new(thumbs::Thumb::from_stored(bytes));
                            thumbs::keep(key, t.clone());
                            return Ok(t);
                        }
                        Some((key, name, e.id))
                    }
                    None => None,
                }
            }
            None => None,
        }
    };
    let (key, vault_name, id) = match in_vault {
        Some((key, name, id)) => (key, name, Some(id)),
        None => {
            let meta = std::fs::metadata(&path).map_err(|e| (404, e.to_string()))?;
            let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            let key = keyed(thumbs::key(&shown, meta.len(), modified, width));
            if let Some(t) = thumbs::cached(&key) {
                return Ok(t);
            }
            (key, None, None)
        }
    };
    let made = {
        // Its turn first, then the picture read: a fling past many tiles doesn't hold all of them in
        // memory while they wait.
        let _turn = thumbs::Slot::take();
        // Another request may have made it while this one waited.
        if let Some(t) = thumbs::cached(&key) {
            return Ok(t);
        }
        let bytes = match &id {
            Some(id) => match state.0.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root) {
                Some(v) => v.read_all(id).map_err(|e| (500, e))?,
                None => return Err((404, "the vault was locked".into())),
            },
            None => std::fs::read(&path).map_err(|e| (404, e.to_string()))?,
        };
        match face {
            Some(bbox) => thumbs::face(&bytes, is_raw, bbox, around, width),
            None => thumbs::make(&bytes, is_raw, width),
        }
        .map_err(|e| (415, e))?
    };
    let t = std::sync::Arc::new(made);
    if let Some(name) = vault_name {
        let guard = state.0.read().unwrap_or_else(|p| p.into_inner());
        if let Some(v) = guard.as_ref().filter(|v| v.root == root) {
            let _ = v.write_thumb(&name, &t.bytes);
        }
    }
    thumbs::keep(key, t.clone());
    Ok(t)
}

pub(crate) fn content_type(rel: &str) -> &'static str {
    match rel.rsplit('.').next().map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("heic" | "heif") => "image/heic",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("tif" | "tiff") => "image/tiff",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("mts" | "m2ts") => "video/mp2t",
        Some("mpg" | "mpeg") => "video/mpeg",
        _ => "application/octet-stream",
    }
}

/// Whether a webview is one of the app's own pages: its window (`main`, on the phone too) or a board's
/// window of its own (`board-…`, Scrapbook). The windows a plugin opens on a site (`login-…`,
/// `check-…`, `browse-…`) are not: what the site runs there may neither call the backend nor have the
/// library's pictures.
pub(crate) fn own_webview(label: &str) -> bool {
    label == "main" || label.starts_with("board-")
}

/// The app's commands, answered only for its own pages (`own_webview`), refused before they run.
/// Tauri already refuses them to a page on a remote address (no capability is for remote pages) and
/// checks plugin commands against the capabilities, which name only these windows; this holds
/// whatever address a site's window ends up on, and whatever the framework does next. While the vault
/// is idle, most are refused to its own pages too (see `idle`).
pub(crate) fn own_pages_only<R: tauri::Runtime>(commands: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if !own_webview(invoke.message.webview_ref().label()) {
            let said = format!("{} is not for this window", invoke.message.command());
            invoke.resolver.reject(said);
            return true;
        }
        if !idle::may(invoke.message.webview_ref().label(), invoke.message.command()) {
            invoke.resolver.reject(idle::IS_IDLE);
            return true;
        }
        commands(invoke)
    }
}

/// Whether a request to the app's own protocols (thumb://, media://, vault://) came from the app's own window.
/// Every webview of the app can reach these protocols: a site's sign-in, check or session window is
/// refused by its label first (`own_webview`). Inside the app's window, a plugin's frame
/// (msplugin://localhost, or http://msplugin.localhost on Windows) may not have the library's pictures
/// either. The Origin and Referer headers say who asked, when they are present:
/// the app's window (tauri://localhost, http://tauri.localhost, or the dev server at
/// http://localhost:<port>, any port) is let through and anyone else is refused. When neither header
/// is present the request is let through: WKWebView leaves both out of some of the main window's own
/// requests (an <img> tag's, say), and thumbnails that never show would be worse than this gap. The
/// plugin frames' own policy (`plugins::frame_csp`) keeps them from asking in the first place.
pub(crate) fn own_window_asked(headers: &tauri::http::HeaderMap) -> bool {
    let present = ["origin", "referer"].into_iter().filter_map(|h| headers.get(h)).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect::<Vec<_>>();
    present.iter().all(|v| own_origin(v))
}

/// Whether an Origin or Referer value names the app's own window.
fn own_origin(value: &str) -> bool {
    let v = value.trim();
    ["tauri://localhost", "http://tauri.localhost", "http://localhost"].iter().any(|own| v.strip_prefix(own).is_some_and(|rest| rest.is_empty() || rest.starts_with('/') || rest.starts_with(':') || rest.starts_with('?')))
}

/// The app's own window, when it asked with its Origin (a cross-origin load): named back to it in
/// `Access-Control-Allow-Origin`, so it may draw what it gets onto a canvas (a video's poster, a frame
/// for the duplicate check, a picture to edit). Anyone else is refused (`own_window_asked`).
pub(crate) fn own_cors(headers: &tauri::http::HeaderMap) -> Option<String> {
    let origin = headers.get("origin")?.to_str().ok()?.trim();
    own_origin(origin).then(|| origin.to_string())
}

/// The most of an object one ranged answer decrypts: a video asks for "from here to the end", and the
/// rest comes with its next request. All of it at once would sit in memory whole.
const VAULT_RANGE_MAX: u64 = 4 * 1024 * 1024;

/// What the vault protocol needs of the vault for object `id` (its entry, and the key to read it with),
/// taken while the vault is held; the reading is done after, holding nothing, so a large object
/// doesn't keep every command that changes the vault waiting. `None`: the vault is locked.
pub(crate) fn vault_object(v: Option<&Vault>, id: &str) -> Option<(Option<vault::Entry>, vault::Keys)> {
    v.map(|v| (v.entry_by_id(id).cloned(), v.keys()))
}

/// The vault protocol's answer for an object (see `vault_object`): decrypted, the range asked for (at
/// most `VAULT_RANGE_MAX` of it, the answer saying how much) or all of it.
pub(crate) fn vault_answer(found: Option<(Option<vault::Entry>, vault::Keys)>, range: Option<&str>, cors: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    let reply = |status: u16, body: Vec<u8>, extra: Vec<(&str, String)>| {
        let mut b = tauri::http::Response::builder().status(status).header("Accept-Ranges", "bytes");
        if let Some(origin) = cors {
            b = b.header("Access-Control-Allow-Origin", origin);
        }
        for (k, v) in extra {
            b = b.header(k, v);
        }
        b.body(body).unwrap()
    };
    let Some((entry, keys)) = found else {
        return reply(423, b"vault is locked".to_vec(), vec![]);
    };
    let Some(entry) = entry else {
        return reply(404, b"no such object".to_vec(), vec![]);
    };
    let ct = content_type(&entry.rel).to_string();
    match vault::parse_range(range, entry.size) {
        Some((start, end)) => {
            let end = end.min(start + VAULT_RANGE_MAX);
            match keys.read_range(&entry, start, end) {
                Ok(bytes) => reply(206, bytes, vec![("Content-Type", ct), ("Content-Range", format!("bytes {start}-{}/{}", end - 1, entry.size)), ("Content-Length", (end - start).to_string())]),
                Err(e) => reply(500, e.into_bytes(), vec![]),
            }
        }
        None if range.is_some() => reply(416, vec![], vec![("Content-Range", format!("bytes */{}", entry.size))]),
        None => match keys.read_range(&entry, 0, entry.size) {
            Ok(bytes) => reply(200, bytes, vec![("Content-Type", ct), ("Content-Length", entry.size.to_string())]),
            Err(e) => reply(500, e.into_bytes(), vec![]),
        },
    }
}

/// The most of a file on the drive one ranged answer reads (`media://`), as `VAULT_RANGE_MAX`.
const FILE_RANGE_MAX: u64 = 4 * 1024 * 1024;

/// The `media://` protocol's answer for a file as it is on the drive, once the app's own window asked
/// (`own_window_asked`): only from the places the library lets in (`assets::allowed`); the range asked
/// for (at most `FILE_RANGE_MAX` of it), all of it, or for `head` only its length.
pub(crate) fn file_answer(path: &Path, range: Option<&str>, head: bool, cors: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let reply = |status: u16, body: Vec<u8>, extra: Vec<(&str, String)>| {
        let mut b = tauri::http::Response::builder().status(status).header("Accept-Ranges", "bytes");
        if let Some(origin) = cors {
            b = b.header("Access-Control-Allow-Origin", origin).header("Access-Control-Expose-Headers", "Content-Range");
        }
        for (k, v) in extra {
            b = b.header(k, v);
        }
        b.body(body).unwrap()
    };
    if !crate::assets::allowed(path) {
        return reply(403, b"not a file of the library".to_vec(), vec![]);
    }
    let opened = std::fs::File::open(path).and_then(|f| f.metadata().map(|m| (f, m.len())));
    let (mut file, len) = match opened {
        Ok(found) => found,
        Err(e) => return reply(404, e.to_string().into_bytes(), vec![]),
    };
    let ct = content_type(&path.to_string_lossy()).to_string();
    match vault::parse_range(range, len) {
        Some((start, end)) => {
            let end = end.min(start + FILE_RANGE_MAX);
            let mut bytes = vec![0; (end - start) as usize];
            match file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut bytes)) {
                Ok(()) => reply(206, bytes, vec![("Content-Type", ct), ("Content-Range", format!("bytes {start}-{}/{len}", end - 1)), ("Content-Length", (end - start).to_string())]),
                Err(e) => reply(500, e.to_string().into_bytes(), vec![]),
            }
        }
        None if range.is_some() => reply(416, vec![], vec![("Content-Range", format!("bytes */{len}"))]),
        None if head => reply(200, vec![], vec![("Content-Type", ct), ("Content-Length", len.to_string())]),
        None => {
            let mut bytes = Vec::with_capacity(len as usize);
            match file.read_to_end(&mut bytes) {
                Ok(_) => reply(200, bytes, vec![("Content-Type", ct)]),
                Err(e) => reply(500, e.to_string().into_bytes(), vec![]),
            }
        }
    }
}

/// The answer to a request from anywhere but the app's own window.
pub(crate) fn refused() -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder().status(403).header("Content-Type", "text/plain").body(b"only the app's own window may ask for this".to_vec()).unwrap()
}

#[cfg(test)]
mod own_protocol_tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> tauri::http::HeaderMap {
        let mut h = tauri::http::HeaderMap::new();
        for (k, v) in pairs {
            h.insert(tauri::http::HeaderName::from_bytes(k.as_bytes()).unwrap(), tauri::http::HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn only_the_apps_own_pages_reach_the_backend() {
        for label in ["main", "board-7f3a", "board-"] {
            assert!(own_webview(label), "{label}");
        }
        // A plugin's windows on a site, whatever its id, and anything else.
        for label in ["login-site", "check-site-3", "browse-site-0", "login-board-x", "Main", "mainx", "", "boards"] {
            assert!(!own_webview(label), "{label}");
        }
    }

    #[test]
    fn only_the_apps_own_window_gets_its_pictures() {
        // The app's window, on each platform and from the dev server.
        assert!(own_window_asked(&headers(&[("origin", "tauri://localhost")])));
        assert!(own_window_asked(&headers(&[("origin", "http://tauri.localhost")])));
        assert!(own_window_asked(&headers(&[("origin", "http://localhost:1420")])));
        assert!(own_window_asked(&headers(&[("referer", "http://localhost:1420/browse?x=1")])));
        assert!(own_window_asked(&headers(&[("referer", "tauri://localhost/")])));
        // Nothing said: let through (the main window's own <img> requests may carry neither).
        assert!(own_window_asked(&headers(&[])));
        // A plugin's frame (opaque origin, or its protocol), a site's window, a look-alike host.
        assert!(!own_window_asked(&headers(&[("origin", "null")])));
        assert!(!own_window_asked(&headers(&[("origin", "msplugin://localhost")])));
        assert!(!own_window_asked(&headers(&[("origin", "http://msplugin.localhost")])));
        assert!(!own_window_asked(&headers(&[("referer", "https://example.org/page")])));
        assert!(!own_window_asked(&headers(&[("origin", "http://localhost.example.org")])));
        assert!(!own_window_asked(&headers(&[("origin", "http://tauri.localhost.example.org")])));
        // One good header does not excuse a bad one.
        assert!(!own_window_asked(&headers(&[("origin", "tauri://localhost"), ("referer", "https://example.org/")])));
    }

    #[test]
    fn the_window_may_draw_what_its_own_protocols_send() {
        // A cross-origin load from the app's window (a video's poster, a frame for the duplicate check,
        // a picture to edit) is told it may read what it gets; without that the webview won't draw it.
        assert_eq!(own_cors(&headers(&[("origin", "tauri://localhost")])).as_deref(), Some("tauri://localhost"));
        assert_eq!(own_cors(&headers(&[("origin", "http://localhost:1420")])).as_deref(), Some("http://localhost:1420"));
        // Nobody else, and nothing to name when the window didn't say.
        assert_eq!(own_cors(&headers(&[("origin", "null")])), None);
        assert_eq!(own_cors(&headers(&[("origin", "msplugin://localhost")])), None);
        assert_eq!(own_cors(&headers(&[("referer", "tauri://localhost/")])), None);
    }

    #[test]
    fn a_video_in_the_vault_comes_in_ranges_the_window_may_draw() {
        let root = std::env::temp_dir().join(format!("quire-vault-answer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let clip: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(root.join("clip.mp4"), &clip).unwrap();
        let mut v = Vault::create(&root, "correct horse battery staple").unwrap();
        let id = v.add_file(&root.join("clip.mp4"), "Clips/clip.mp4").unwrap().id;
        let own = Some("tauri://localhost");
        let header = |r: &tauri::http::Response<Vec<u8>>, k: &str| r.headers().get(k).map(|v| v.to_str().unwrap().to_string());

        // The poster's <video> asks for a range: it gets it, decrypted, and may draw it.
        let answer = |v: &Vault, id: &str, range: Option<&str>, cors: Option<&str>| vault_answer(vault_object(Some(v), id), range, cors);
        let r = answer(&v, &id, Some("bytes=100-199"), own);
        assert_eq!(r.status(), 206);
        assert_eq!(r.body(), &clip[100..200]);
        assert_eq!(header(&r, "Access-Control-Allow-Origin").as_deref(), own);
        assert_eq!(header(&r, "Content-Type").as_deref(), Some("video/mp4"));
        assert_eq!(header(&r, "Content-Range").as_deref(), Some("bytes 100-199/5000"));
        // All of it, as a picture to edit would be.
        let r = answer(&v, &id, None, own);
        assert_eq!((r.status().as_u16(), r.body().len()), (200, clip.len()));
        assert_eq!(header(&r, "Access-Control-Allow-Origin").as_deref(), own);
        // An <img> or <video> without crossorigin names no origin, and none is named back.
        assert_eq!(header(&answer(&v, &id, None, None), "Access-Control-Allow-Origin"), None);
        // Past the end, a missing object, a locked vault.
        assert_eq!(answer(&v, &id, Some("bytes=9000-"), own).status(), 416);
        assert_eq!(answer(&v, "nope", None, own).status(), 404);
        assert_eq!(vault_answer(vault_object(None, &id), None, own).status(), 423);
        // A video asked for from the start to its end: a few MiB of it, the answer saying which.
        let long: Vec<u8> = (0..(VAULT_RANGE_MAX as usize + 70_000)).map(|i| (i % 253) as u8).collect();
        std::fs::write(root.join("long.mp4"), &long).unwrap();
        let long_id = v.add_file(&root.join("long.mp4"), "Clips/long.mp4").unwrap().id;
        let r = answer(&v, &long_id, Some("bytes=0-"), own);
        assert_eq!(r.status(), 206);
        assert_eq!(r.body().len() as u64, VAULT_RANGE_MAX);
        assert_eq!(r.body(), &long[..VAULT_RANGE_MAX as usize]);
        assert_eq!(header(&r, "Content-Range"), Some(format!("bytes 0-{}/{}", VAULT_RANGE_MAX - 1, long.len())));
        // The rest, asked for next.
        let r = answer(&v, &long_id, Some(&format!("bytes={VAULT_RANGE_MAX}-")), own);
        assert_eq!(r.body(), &long[VAULT_RANGE_MAX as usize..]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_file_of_the_library_comes_in_ranges_and_nothing_outside_it() {
        let base = std::env::temp_dir().join(format!("quire-media-answer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("Lib/Clips")).unwrap();
        std::fs::create_dir_all(base.join("Elsewhere")).unwrap();
        let clip: Vec<u8> = (0..(FILE_RANGE_MAX as usize + 5000)).map(|i| (i % 251) as u8).collect();
        let path = base.join("Lib/Clips/clip.mp4");
        std::fs::write(&path, &clip).unwrap();
        std::fs::write(base.join("Elsewhere/secret.jpg"), b"x").unwrap();
        crate::assets::let_in(&crate::assets::for_root(&base.join("Lib")));
        let own = Some("tauri://localhost");
        let header = |r: &tauri::http::Response<Vec<u8>>, k: &str| r.headers().get(k).map(|v| v.to_str().unwrap().to_string());

        // A video seeking: the range asked for, which the window may draw.
        let r = file_answer(&path, Some("bytes=100-199"), false, own);
        assert_eq!(r.status(), 206);
        assert_eq!(r.body(), &clip[100..200]);
        assert_eq!(header(&r, "Content-Type").as_deref(), Some("video/mp4"));
        assert_eq!(header(&r, "Content-Range"), Some(format!("bytes 100-199/{}", clip.len())));
        assert_eq!(header(&r, "Access-Control-Allow-Origin").as_deref(), own);
        // From the start to the end: a few MiB, the answer saying which; the rest next.
        let r = file_answer(&path, Some("bytes=0-"), false, None);
        assert_eq!(r.body().len() as u64, FILE_RANGE_MAX);
        assert_eq!(header(&r, "Content-Range"), Some(format!("bytes 0-{}/{}", FILE_RANGE_MAX - 1, clip.len())));
        assert_eq!(header(&r, "Access-Control-Allow-Origin"), None);
        assert_eq!(file_answer(&path, Some(&format!("bytes={FILE_RANGE_MAX}-")), false, None).body(), &clip[FILE_RANGE_MAX as usize..]);
        // All of it, its length alone, past the end.
        assert_eq!(file_answer(&path, None, false, own).body(), &clip);
        let r = file_answer(&path, None, true, own);
        assert_eq!((r.status().as_u16(), r.body().len(), header(&r, "Content-Length")), (200, 0, Some(clip.len().to_string())));
        assert_eq!(file_answer(&path, Some("bytes=99999999-"), false, own).status(), 416);
        // Missing in the library; anywhere outside it, there or not, is refused alike.
        assert_eq!(file_answer(&base.join("Lib/none.mp4"), None, false, own).status(), 403);
        assert_eq!(file_answer(&base.join("Elsewhere/secret.jpg"), None, false, own).status(), 403);
        assert_eq!(file_answer(&base.join("Elsewhere/none.jpg"), None, false, own).status(), 403);
        assert_eq!(file_answer(&base.join("Lib/../Elsewhere/secret.jpg"), None, false, own).status(), 403);
        let _ = std::fs::remove_dir_all(&base);
    }
}

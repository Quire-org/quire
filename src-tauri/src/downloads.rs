//! Find's downloads: pictures fetched for a plugin (shown, hashed, an artist's picture), works
//! downloaded sealed for Import, animations put together, and the waiting ones cleared.

use crate::documents::blob_name;
use crate::jobs::control;
use crate::plugincmds::{registry, require};
use crate::{blocking, dupes, edit, jobctl, media, plugins, staged, with_ctx, VS};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::ipc::Response;
use tauri::Manager;

/// An artist's icon from the platform they're linked to, kept with the library (in its vault when it
/// has one) as a JPEG of at most 512 px, named `artist-<id>.jpg`: read back like the Scrapbook's files.
#[tauri::command]
pub(crate) async fn artist_avatar_save(app: tauri::AppHandle, vs: VS<'_>, id: String, root: String, name: String, url: String, headers: std::collections::BTreeMap<String, String>) -> Result<(), String> {
    let name = blob_name(&name)?.to_string();
    if !name.starts_with("artist-") || !name.ends_with(".jpg") {
        return Err(format!("not an artist's icon: {name}"));
    }
    let reg = registry(&app)?;
    require(&reg, &id, "find")?;
    let granted = reg.effective_permissions(&id);
    let vs = vs.share();
    blocking(move || {
        let bytes = plugins::find_image(&granted, &url, &headers)?;
        let img = image::load_from_memory(&bytes).map_err(|e| format!("the icon isn't a picture: {e}"))?;
        let img = if img.width().max(img.height()) > 512 { img.thumbnail(512, 512) } else { img };
        let mut out = std::io::Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90).encode_image(&img.to_rgb8()).map_err(|e| e.to_string())?;
        let jpeg = out.into_inner();
        with_ctx(&vs, Path::new(&root), |ctx| ctx.save_blob(&name, &jpeg))
    })
    .await
}

/// A platform's image hashed as the duplicate check hashes the library's pictures, to find it there.
#[tauri::command]
pub(crate) async fn find_image_hash(app: tauri::AppHandle, id: String, url: String, headers: std::collections::BTreeMap<String, String>) -> Result<dupes::ImageHash, String> {
    let reg = registry(&app)?;
    require(&reg, &id, "find")?;
    let granted = reg.effective_permissions(&id);
    blocking(move || dupes::image_hash_bytes(&plugins::find_image(&granted, &url, &headers)?, false)).await
}

/// An image for Find (a result's thumbnail, a page in the preview), fetched with the headers the
/// platform's plugin gives, from hosts it was granted.
#[tauri::command]
pub(crate) async fn find_image(app: tauri::AppHandle, id: String, url: String, headers: std::collections::BTreeMap<String, String>) -> Result<Response, String> {
    let reg = registry(&app)?;
    require(&reg, &id, "find")?;
    let granted = reg.effective_permissions(&id);
    Ok(Response::new(blocking(move || plugins::find_image(&granted, &url, &headers)).await?))
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FindFile {
    url: String,
    name: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FindFrame {
    file: String,
    delay: u32,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FindAnimation {
    zip: String,
    name: String,
    frames: Vec<FindFrame>,
}

/// A pick to download: its files, or an animation's frames (made into an MP4).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FindWork {
    key: String,
    #[serde(default)]
    files: Vec<FindFile>,
    #[serde(default)]
    animation: Option<FindAnimation>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FindFetched {
    key: String,
    files: Vec<String>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FindProgress {
    done: usize,
    total: usize,
    bytes: u64,
    current: String,
}

/// A name a platform gave, safe as a file name here: no folders, no leading dot, not too long.
pub(crate) fn safe_file_name(name: &str) -> String {
    let clean: String = name.chars().map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '_' } else { c }).collect();
    let clean = clean.trim().trim_start_matches('.').chars().take(120).collect::<String>();
    if clean.is_empty() { "file".into() } else { clean }
}

/// Where Find's downloads wait for Import: in this computer's cache, emptied after each pull.
pub(crate) fn find_staging(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("find"))
}

/// Download picks from a platform, as an Activity job (paused and stopped there), into a folder each
/// in this computer's cache, for Import to bring in. What one couldn't get is said with it.
#[tauri::command]
pub(crate) async fn find_download(app: tauri::AppHandle, id: String, works: Vec<FindWork>, headers: std::collections::BTreeMap<String, String>, job: Option<String>, on_progress: tauri::ipc::Channel<FindProgress>) -> Result<Vec<FindFetched>, String> {
    let reg = registry(&app)?;
    require(&reg, &id, "find")?;
    let granted = reg.effective_permissions(&id);
    let base = find_staging(&app)?.join(format!("{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)));
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Downloading", "Find");
        let total: usize = works.iter().map(|w| w.files.len() + usize::from(w.animation.is_some())).sum();
        let (mut done, mut bytes) = (0usize, 0u64);
        let mut out = Vec::with_capacity(works.len());
        for (n, work) in works.iter().enumerate() {
            if !ctl.go_on() {
                break;
            }
            let dir = base.join(n.to_string());
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let mut files = Vec::new();
            let mut error = None;
            for f in &work.files {
                let _ = on_progress.send(FindProgress { done, total, bytes, current: f.name.clone() });
                let dest = dir.join(safe_file_name(&f.name));
                let at = bytes;
                match plugins::download_to(&granted, &f.url, &headers, &dest, |got| {
                    let _ = on_progress.send(FindProgress { done, total, bytes: at + got, current: f.name.clone() });
                    ctl.go_on()
                }) {
                    Ok(got) => {
                        bytes += got;
                        files.push(dest.to_string_lossy().into_owned());
                    }
                    Err(e) => {
                        error = Some(e);
                        break;
                    }
                }
                done += 1;
            }
            if let (Some(anim), None) = (&work.animation, &error) {
                let _ = on_progress.send(FindProgress { done, total, bytes, current: anim.name.clone() });
                match find_animation(&granted, &headers, anim, &dir, &ctl) {
                    Ok((path, got)) => {
                        bytes += got;
                        files.push(path.to_string_lossy().into_owned());
                    }
                    Err(e) => error = Some(e),
                }
                done += 1;
            }
            if error.as_deref() == Some("stopped") {
                break;
            }
            out.push(FindFetched { key: work.key.clone(), files, error });
        }
        let _ = on_progress.send(FindProgress { done: total, total, bytes, current: String::new() });
        Ok(out)
    })
    .await
}

/// The most one frame of an animation, and all of them, may unpack to.
const MAX_FRAME: u64 = 64 * 1024 * 1024;

const MAX_FRAMES: u64 = 4 * 1024 * 1024 * 1024;

/// An animation: its frames' zip downloaded and unpacked, then played at their timings into an MP4.
fn find_animation(granted: &[String], headers: &std::collections::BTreeMap<String, String>, anim: &FindAnimation, dir: &Path, ctl: &std::sync::Arc<jobctl::Control>) -> Result<(PathBuf, u64), String> {
    let frames_dir = dir.join("frames");
    let zip_path = dir.join("frames.zip");
    // ffmpeg reads its frames from files and writes a file: those are in the clear for the moment it
    // takes. However it ends (stopped, a frame missing, ffmpeg failing), they go before this returns;
    // the video is kept encrypted as the rest.
    let out = dir.join(safe_file_name(&anim.name));
    let clear = dir.join(format!("clear-{}", safe_file_name(&anim.name)));
    let made = animation_in_the_clear(granted, headers, anim, &frames_dir, &zip_path, &clear, ctl);
    let _ = std::fs::remove_dir_all(&frames_dir);
    let _ = std::fs::remove_file(&zip_path);
    let got = match made {
        Ok(got) => got,
        Err(e) => {
            let _ = std::fs::remove_file(&clear);
            return Err(e);
        }
    };
    staged::seal_file(&clear, &out)?;
    Ok((out, got))
}

/// The frames unpacked into `frames_dir` and played into `clear`; how much was downloaded.
fn animation_in_the_clear(granted: &[String], headers: &std::collections::BTreeMap<String, String>, anim: &FindAnimation, frames_dir: &Path, zip_path: &Path, clear: &Path, ctl: &std::sync::Arc<jobctl::Control>) -> Result<u64, String> {
    std::fs::create_dir_all(frames_dir).map_err(|e| e.to_string())?;
    let got = plugins::download_to(granted, &anim.zip, headers, zip_path, |_| ctl.go_on())?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(staged::read_all(zip_path)?)).map_err(|e| format!("the frames didn't unpack: {e}"))?;
    // A frame not there by its name is taken by its place among the zip's pictures (a platform that
    // keeps the frames but not their names gives them by number).
    let mut pictures: Vec<String> = zip.file_names().filter_map(|n| n.ok()).filter(|n| !n.ends_with('/') && media::classify(Path::new(n.as_ref())) == Some(media::MediaKind::Image)).map(|n| n.into_owned()).collect();
    pictures.sort();
    let mut frames = Vec::with_capacity(anim.frames.len());
    let mut unpacked = 0u64;
    for (i, f) in anim.frames.iter().enumerate() {
        let name = safe_file_name(&f.file);
        let at = if zip.index_for_name(&f.file).is_some() { f.file.clone() } else { pictures.get(i).cloned().ok_or_else(|| format!("frame {} is missing from the zip", f.file))? };
        if !ctl.go_on() {
            return Err("stopped".into());
        }
        let mut entry = zip.by_name(&at).map_err(|_| format!("frame {} is missing from the zip", f.file))?;
        // A frame no larger than a picture can be, and all of them no larger than an animation: a zip
        // that unpacks to more is refused, not let fill the disk.
        let mut file = std::fs::File::create(frames_dir.join(&name)).map_err(|e| e.to_string())?;
        let copied = std::io::copy(&mut std::io::Read::take(&mut entry, MAX_FRAME + 1), &mut file).map_err(|e| e.to_string())?;
        unpacked += copied;
        if copied > MAX_FRAME || unpacked > MAX_FRAMES {
            return Err("the animation's frames are larger than an animation's can be".into());
        }
        frames.push((name, f.delay));
    }
    edit::frames_to_mp4(frames_dir, &frames, clear, ctl)?;
    Ok(got)
}

/// Find's downloads, once Import has them (or they aren't wanted): gone from this computer.
#[tauri::command]
pub(crate) async fn find_clear(app: tauri::AppHandle) -> Result<(), String> {
    let dir = find_staging(&app)?;
    blocking(move || match std::fs::remove_dir_all(&dir) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    })
    .await
}

//! Find's downloads: pictures fetched for a plugin (shown, hashed, an artist's picture), works
//! downloaded sealed for Import, animations put together, and the waiting ones cleared.

use crate::documents::blob_name;
use crate::jobs::control;
use crate::plugincmds::{registry, require};
use crate::{animation, blocking, dupes, jobctl, media, plugins, staged, with_ctx, VS};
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

/// An animation's frames, for Find to play before it is imported: fetched as an image is, unpacked in
/// memory only, and handed over in one piece (see `animation::Frames::packed`).
#[tauri::command]
pub(crate) async fn find_frames(app: tauri::AppHandle, id: String, url: String, files: Vec<String>, headers: std::collections::BTreeMap<String, String>, job: Option<String>, on_progress: tauri::ipc::Channel<u64>) -> Result<Response, String> {
    let reg = registry(&app)?;
    require(&reg, &id, "find")?;
    let granted = reg.effective_permissions(&id);
    let packed = blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Loading an animation", "Find");
        let zip = plugins::find_frames(&granted, &url, &headers, |got| {
            let _ = on_progress.send(got);
            ctl.go_on()
        })?;
        animation::Frames::open(zip, &files)?.packed()
    });
    Ok(Response::new(packed.await?))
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

/// A pick to download: its files, or an animation's frames (made into a GIF).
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

/// An animation: its frames' zip downloaded, then made into a GIF at their timings, sealed as it is written.
fn find_animation(granted: &[String], headers: &std::collections::BTreeMap<String, String>, anim: &FindAnimation, dir: &Path, ctl: &jobctl::Control) -> Result<(PathBuf, u64), String> {
    let zip = dir.join("frames.zip");
    let got = plugins::download_to(granted, &anim.zip, headers, &zip, |_| ctl.go_on())?;
    let frames = staged::read_all(&zip);
    let _ = std::fs::remove_file(&zip);
    let (files, delays): (Vec<String>, Vec<u32>) = anim.frames.iter().map(|f| (f.file.clone(), f.delay)).unzip();
    let mut frames = animation::Frames::open(frames?, &files)?;
    let out = dir.join(gif_name(&anim.name));
    let mut sealed = staged::Writer::create(&out)?;
    match frames.write_gif(&delays, &mut sealed, || ctl.go_on()) {
        Ok(()) => sealed.finish().map(|_| (out, got)),
        Err(e) => {
            sealed.discard();
            Err(e)
        }
    }
}

/// An animation's file name as a GIF's, whatever kind of file the plugin named it as.
fn gif_name(name: &str) -> String {
    let name = safe_file_name(name);
    let path = Path::new(&name);
    let stem = match (path.file_stem(), path.extension()) {
        (Some(stem), Some(ext)) if ext.eq_ignore_ascii_case("zip") || media::classify(path).is_some() => stem.to_string_lossy().into_owned(),
        _ => name,
    };
    format!("{stem}.gif")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_animation_is_named_as_the_gif_it_is() {
        for (given, kept) in [("12_loop.mp4", "12_loop.gif"), ("12.zip", "12.gif"), ("12.GIF", "12.gif"), ("ver. 2", "ver. 2.gif"), ("", "file.gif")] {
            assert_eq!(gif_name(given), kept);
        }
    }
}

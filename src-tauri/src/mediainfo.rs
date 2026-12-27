//! What a file is: its hash and fingerprint for Duplicates, a RAW's preview, its bytes for the
//! window, and Info's EXIF and size.

use crate::{blocking, dupes, library, media, pdf, preview, with_ctx_read, VS};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::ipc::Response;

/* ---------------- hashing / preview ---------------- */

#[tauri::command]
pub(crate) async fn image_hash(vs: VS<'_>, root: String, path: String, is_raw: bool) -> Result<dupes::ImageHash, String> {
    let vs = vs.share();
    // Reading and decoding a full-size picture is seconds of disk and CPU: off the async workers that
    // answer every other command.
    blocking(move || {
        let path = library::in_library(Path::new(&root), Path::new(&path))?.to_string_lossy().into_owned();
        // A PDF album's page (the PDF itself: its first), drawn as a picture of it.
        if let Some((pdf, page)) = pdf::split_page(&path).or_else(|| pdf::is_pdf(Path::new(&path)).then(|| (PathBuf::from(&path), 1))) {
            let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&pdf))?;
            return dupes::image_hash_bytes(&pdf::render_jpeg(&bytes, page, 1024)?, false);
        }
        let p = PathBuf::from(&path);
        let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| if ctx.vault_id(&p).is_some() { ctx.read_all(&p).map(Some) } else { Ok(None) })?;
        match bytes {
            Some(b) => dupes::image_hash_bytes(&b, is_raw),
            None => dupes::image_hash(&p, is_raw),
        }
    })
    .await
}

/// When a picture was taken and by which camera (see capture.rs): what tells a burst. None when its
/// file has no time in it.
#[tauri::command]
pub(crate) async fn capture_info(vs: VS<'_>, root: String, path: String) -> Result<Option<crate::capture::Capture>, String> {
    let vs = vs.share();
    blocking(move || {
        let p = library::in_library(Path::new(&root), Path::new(&path))?;
        // Read as it is parsed (in the vault, decrypted part by part): only what holds the EXIF.
        with_ctx_read(&vs, Path::new(&root), |ctx| Ok(ctx.reader(&p).ok().and_then(crate::capture::capture_with)))
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_fingerprint(vs: VS<'_>, root: String, path: String) -> Result<String, String> {
    let vs = vs.share();
    blocking(move || {
        let p = library::in_library(Path::new(&root), Path::new(&path))?;
        with_ctx_read(&vs, Path::new(&root), |ctx| ctx.fingerprint(&p))
    })
    .await
}

/// Whether two files of the library (in its folder or the places it keeps outside it) hold the same
/// bytes, every one of them compared (decrypted, in a vault): what "exact copy" is sure of before one
/// is let go. False when either can't be read, or isn't the library's.
#[tauri::command]
pub(crate) async fn files_identical(vs: VS<'_>, root: String, a: String, b: String) -> Result<bool, String> {
    let vs = vs.share();
    let same = blocking(move || {
        let root = PathBuf::from(root);
        let (Ok(a), Ok(b)) = (library::in_library(&root, Path::new(&a)), library::in_library(&root, Path::new(&b))) else { return Ok(false) };
        Ok(with_ctx_read(&vs, &root, |ctx| ctx.same_bytes(&a, &b)).unwrap_or(false))
    });
    Ok(same.await.unwrap_or(false))
}

#[tauri::command]
pub(crate) async fn raw_preview(vs: VS<'_>, root: String, path: String) -> Result<Response, String> {
    let vs = vs.share();
    blocking(move || {
        let p = library::in_library(Path::new(&root), Path::new(&path))?;
        let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&p))?;
        preview::embedded_jpeg_bytes(&bytes).map(Response::new)
    })
    .await
}

/// Displayable image bytes for an item: the file itself, or a RAW's embedded preview.
#[tauri::command]
pub(crate) async fn read_media_image(vs: VS<'_>, root: String, path: String) -> Result<Response, String> {
    let vs = vs.share();
    blocking(move || {
        let path = library::in_library(Path::new(&root), Path::new(&path))?.to_string_lossy().into_owned();
        if let Some((pdf, page)) = pdf::split_page(&path) {
            let (size, modified) = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.stat(&pdf)).ok_or("no such PDF")?;
            let bytes = pdf::bytes_of((&pdf, size, modified), || with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&pdf)))?;
            return pdf::render_jpeg(&bytes, page, 2400).map(Response::new);
        }
        let p = PathBuf::from(&path);
        let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&p))?;
        if media::classify(&p) == Some(media::MediaKind::Raw) {
            return preview::embedded_jpeg_bytes(&bytes).map(Response::new);
        }
        Ok(Response::new(bytes))
    })
    .await
}

/* ---------------- info ---------------- */

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExifInfo {
    date_taken: Option<String>,
    make: Option<String>,
    model: Option<String>,
    lens: Option<String>,
    exposure: Option<String>,
    f_number: Option<String>,
    iso: Option<String>,
    focal: Option<String>,
    software: Option<String>,
    gps: Option<String>,
    orientation: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaInfo {
    width: Option<u32>,
    height: Option<u32>,
    format: Option<String>,
    exif: Option<ExifInfo>,
}

/// What the file itself says: its pixels and format, and what the camera wrote into it.
#[tauri::command]
pub(crate) async fn media_info(vs: VS<'_>, root: String, path: String) -> Result<MediaInfo, String> {
    let p = library::in_library(Path::new(&root), Path::new(&path))?;
    let kind = media::classify(&p);
    // Nothing here reads a video (no pixel size from it, and the EXIF reader doesn't do video
    // containers), so a video of gigabytes is not read into memory just to answer that.
    if kind == Some(media::MediaKind::Video) {
        return Ok(MediaInfo { width: None, height: None, format: None, exif: None });
    }
    let vs = vs.share();
    blocking(move || {
        let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&p))?;
        let (mut width, mut height, mut format) = (None, None, None);
        {
            let raw_jpeg;
            let probe: &[u8] = if kind == Some(media::MediaKind::Raw) {
                raw_jpeg = preview::embedded_jpeg_bytes(&bytes).unwrap_or_default();
                &raw_jpeg
            } else {
                &bytes
            };
            if let Ok(reader) = image::ImageReader::new(std::io::Cursor::new(probe)).with_guessed_format() {
                format = reader.format().map(|f| format!("{f:?}").to_uppercase());
                if let Ok((w, h)) = reader.into_dimensions() {
                    width = Some(w);
                    height = Some(h);
                }
            }
            if kind == Some(media::MediaKind::Raw) {
                format = Some(p.extension().map(|e| e.to_string_lossy().to_uppercase()).unwrap_or_else(|| "RAW".into()));
            }
        }
        let exif = exif_of(&bytes);
        Ok(MediaInfo { width, height, format, exif })
    })
    .await
}

fn exif_of(bytes: &[u8]) -> Option<ExifInfo> {
    use exif::{In, Tag};
    let reader = exif::Reader::new().read_from_container(&mut std::io::Cursor::new(bytes)).ok()?;
    let text = |tag: Tag| reader.get_field(tag, In::PRIMARY).map(|f| f.display_value().with_unit(&reader).to_string().trim_matches('"').to_string()).filter(|s| !s.is_empty());
    let gps = match (reader.get_field(Tag::GPSLatitude, In::PRIMARY), reader.get_field(Tag::GPSLongitude, In::PRIMARY)) {
        (Some(lat), Some(lon)) => {
            let r = |f: &exif::Field, tag: Tag| f.display_value().to_string() + " " + &text(tag).unwrap_or_default();
            Some(format!("{}, {}", r(lat, Tag::GPSLatitudeRef), r(lon, Tag::GPSLongitudeRef)))
        }
        _ => None,
    };
    Some(ExifInfo {
        date_taken: text(Tag::DateTimeOriginal).or_else(|| text(Tag::DateTime)),
        make: text(Tag::Make),
        model: text(Tag::Model),
        lens: text(Tag::LensModel),
        exposure: text(Tag::ExposureTime),
        f_number: text(Tag::FNumber),
        iso: text(Tag::PhotographicSensitivity),
        focal: text(Tag::FocalLength),
        software: text(Tag::Software),
        gps,
        orientation: text(Tag::Orientation),
    })
}

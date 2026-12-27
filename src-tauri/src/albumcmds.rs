//! Albums and PDFs as the window asks for them: albums scanned, their names decoded, a PDF's pages,
//! whether a PDF is a comic, and folders that look like albums.

use crate::library::{self, resolve, LibraryPlaces};
use crate::media::MediaItem;
use crate::tagging::{as_bmp, INDEX_SIDE};
use crate::{albums, blocking, engine, pdf, with_ctx, with_ctx_read, VS};
use std::path::{Path, PathBuf};
use tauri::Manager;

/* ---------------- albums ---------------- */

#[tauri::command]
pub(crate) async fn scan_albums(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<albums::Album>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        library::learn_places(&root, &library);
        let roots: Vec<(String, PathBuf)> = library.album_roots.iter().map(|stored| (stored.clone(), resolve(&root, stored))).collect();
        Ok(with_ctx_read(&vs, &root, |ctx| albums::scan_albums(ctx, &root, &roots)))
    })
    .await
}

#[tauri::command]
pub(crate) async fn album_rename_plan(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<albums::Rename>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        library::learn_places(&root, &library);
        Ok(with_ctx_read(&vs, &root, |ctx| albums::rename_plan(ctx, &root, &library.album_root_paths(&root))))
    })
    .await
}

#[tauri::command]
pub(crate) async fn album_rename_apply(vs: VS<'_>, root: String, plan: Vec<albums::Rename>) -> Result<Vec<albums::Rename>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        // Each a folder of the library renamed where it is: nothing hidden, nothing outside it, nowhere else.
        for r in &plan {
            let (from, to) = (library::movable(&root, Path::new(&r.from))?, library::movable(&root, Path::new(&r.to))?);
            if from.parent() != to.parent() {
                return Err(format!("{} is not a new name for {}", to.display(), from.display()));
            }
        }
        Ok(with_ctx(&vs, &root, |ctx| albums::rename_apply(ctx, &plan)))
    })
    .await
}

/// The pages of a PDF album, as pictures of it (for the viewer and the tag index).
#[tauri::command]
pub(crate) async fn pdf_pages(vs: VS<'_>, root: String, path: String) -> Result<Vec<MediaItem>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        with_ctx_read(&vs, &root, |ctx| albums::pdf_pages(ctx, &root, Path::new(&path)))
    })
    .await
}

/// The tagger's words that say "a comic": a PDF whose pages carry them is likely an album.
const COMIC_WORDS: [&str; 6] = ["comic", "4koma", "speech_bubble", "manga", "sound_effects", "onomatopoeia"];

/// How surely a PDF is a comic: the most the tagger says one of COMIC_WORDS on its first four
/// pages (the cover may carry none of them).
#[tauri::command]
pub(crate) async fn pdf_comic(app: tauri::AppHandle, vs: VS<'_>, root: String, path: String, embedder: String, tagger: String) -> Result<f32, String> {
    let vs = vs.share();
    blocking(move || {
        let pdf = PathBuf::from(&path);
        let bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&pdf))?;
        let state = app.state::<engine::EngineState>();
        let names = engine::tag_names(&app, &state, &tagger)?;
        let wanted: Vec<usize> = names.as_array().map(|a| a.iter().enumerate().filter(|(_, n)| n["name"].as_str().or(n.as_str()).is_some_and(|n| COMIC_WORDS.contains(&n))).map(|(i, _)| i).collect()).unwrap_or_default();
        if wanted.is_empty() {
            return Err("the tagger isn't downloaded".into());
        }
        let pages = pdf::page_count(|| Ok(bytes.clone()), (&pdf, bytes.len() as u64, 0))?;
        let options = engine::IndexOptions { embed: false, tag: true, min_probability: 0.2, embedder, tagger, parts: false, drawn_only: false };
        let mut best = 0f32;
        for page in 1..=pages.min(4) {
            let img = pdf::render(&bytes, page, INDEX_SIDE)?;
            let r = engine::index(&app, &state, as_bmp(&img)?, &options)?;
            for (i, p) in r.tags.unwrap_or_default() {
                if wanted.contains(&i) {
                    best = best.max(p);
                }
            }
        }
        Ok(best)
    })
    .await
}

/// Folders that look like albums (numbered pages) outside the album folders and the trash.
#[tauri::command]
pub(crate) async fn albums_suggest(vs: VS<'_>, root: String, library: LibraryPlaces) -> Result<Vec<albums::AlbumGuess>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        library::learn_places(&root, &library);
        let mut skip = library.album_root_paths(&root);
        skip.push(library.trash_path(&root));
        // Every file under the opened folder, on disk and in the vault, as the Files screen sees them.
        Ok(with_ctx_read(&vs, &root, |ctx| {
            let files = ctx.list_files(&root, &skip);
            // A PDF outside the album folders is offered too (how likely it is a comic is asked after).
            let pdfs: Vec<PathBuf> = files.iter().map(|f| f.path.clone()).filter(|p| pdf::is_pdf(p) && !p.strip_prefix(&root).map(|r| r.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.'))).unwrap_or(true)).collect();
            let mut out = albums::guess_albums(&root, files, |p| ctx.vault_id(p));
            for p in pdfs {
                let Ok(mut pages) = albums::pdf_pages(ctx, &root, &p) else { continue };
                let count = pages.len();
                pages.truncate(3);
                out.push(albums::AlbumGuess { path: p.to_string_lossy().into_owned(), name: p.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), count, ext: "pdf".into(), first: pages });
            }
            out
        }))
    })
    .await
}

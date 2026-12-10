//! People: the faces found in the library's pictures and videos, kept in the face index, marked by
//! hand, sorted into people and matched, and followed through renames.

use crate::jobs::control;
use crate::plugincmds::vault_open_for;
use crate::tagging::{tag_index_lock, TAGS_VIEW};
use crate::video::{probe_duration, video_frames_timed, video_input};
use crate::{blocking, engine, jobctl, library, preview, with_ctx, with_ctx_read, VS, VaultLock};
use quire_tags::{faceindex, tagindex};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/* ---------------- People: the faces in the library's pictures ---------------- */

/// The face index of the library open, kept loaded; saved when it changed and some time has passed.
struct Faces {
    root: PathBuf,
    ix: faceindex::FaceIndex,
    dirty: bool,
    saved: std::time::Instant,
}

static FACES: Mutex<Option<Faces>> = Mutex::new(None);

fn faces_lock() -> std::sync::MutexGuard<'static, Option<Faces>> {
    FACES.lock().unwrap_or_else(|p| p.into_inner())
}

/// The face index of `root` (read from the library the first time), and `f` on it; `change`: it changed.
fn with_faces<T>(vs: &VaultLock, root: &Path, change: bool, f: impl FnOnce(&mut faceindex::FaceIndex) -> T) -> Result<T, String> {
    let mut g = faces_lock();
    if !g.as_ref().is_some_and(|x| x.root == root) {
        let bytes = with_ctx(vs, root, |ctx| {
            vault_open_for(ctx, root)?;
            ctx.load_meta_bytes("faces")
        })?;
        let ix = bytes.map(|b| faceindex::FaceIndex::from_bytes(&b)).transpose()?.unwrap_or_default();
        *g = Some(Faces { root: root.to_path_buf(), ix, dirty: false, saved: std::time::Instant::now() });
    }
    let x = g.as_mut().expect("loaded above");
    x.dirty |= change;
    Ok(f(&mut x.ix))
}

/// The face index to the library, if it changed: now (`force`), or once half a minute has passed.
pub(crate) fn save_faces(vs: &VaultLock, force: bool) -> Result<(), String> {
    let (root, bytes) = {
        let mut g = faces_lock();
        let Some(x) = g.as_mut() else { return Ok(()) };
        if !x.dirty || (!force && x.saved.elapsed() < std::time::Duration::from_secs(30)) {
            return Ok(());
        }
        x.dirty = false;
        x.saved = std::time::Instant::now();
        (x.root.clone(), x.ix.to_bytes())
    };
    let saved = with_ctx(vs, &root, |ctx| {
        vault_open_for(ctx, &root)?;
        ctx.save_meta_bytes("faces", &bytes)
    });
    // Not written: still to be, by the next save.
    if saved.is_err()
        && let Some(x) = faces_lock().as_mut().filter(|x| x.root == root)
    {
        x.dirty = true;
    }
    saved
}

/// What is kept in memory of a library (its face index, its tag index, its tags as learning reads
/// them) let go of, for `root` or (None) whichever library: read from the drive afresh when it is
/// next needed, rather than written back over what another device changed meanwhile.
pub(crate) fn let_go_of(root: Option<&Path>) {
    let mine = |r: &Path| root.is_none_or(|x| x == r);
    {
        let mut g = tag_index_lock();
        if g.as_ref().is_some_and(|i| mine(&i.root)) {
            *g = None;
        }
    }
    {
        let mut g = faces_lock();
        if g.as_ref().is_some_and(|f| mine(&f.root)) {
            *g = None;
        }
    }
    let mut g = TAGS_VIEW.lock().unwrap_or_else(|p| p.into_inner());
    if g.as_ref().is_some_and(|v| mine(&v.root)) {
        *g = None;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FacesView {
    faces: Vec<faceindex::FaceView>,
    /// The pictures looked at, as they were then: `[size, modified]`.
    scanned: std::collections::HashMap<String, [u64; 2]>,
    /// The ones looked at without the character finder: looked at again once it is downloaded.
    no_characters: Vec<String>,
}

/// The faces found so far in the library, and which pictures were looked at.
#[tauri::command]
pub(crate) async fn faces_load(vs: VS<'_>, root: String) -> Result<FacesView, String> {
    let vs = vs.share();
    blocking(move || with_faces(&vs, Path::new(&root), false, |ix| FacesView { faces: ix.views(), scanned: ix.scanned.iter().map(|(k, s)| (k.clone(), [s.s, s.m])).collect(), no_characters: ix.no_characters.iter().cloned().collect() })).await
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FaceItem {
    key: String,
    path: String,
    size: u64,
    modified: u64,
    /// "photo" or "drawn" when the tag index knows which the picture is.
    kind: Option<String>,
    #[serde(default)]
    raw: bool,
    /// A video: a few frames spread over it are looked at, each face kept with its moment.
    #[serde(default)]
    video: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FaceProgress {
    done: usize,
    total: usize,
    current: String,
    faces: usize,
}

/// Look for faces in pictures, as an Activity job (paused and stopped there): each picture's faces
/// kept as it is done, so a stop or a restart loses at most the last half minute. How many faces were found.
#[tauri::command]
pub(crate) async fn faces_scan(app: tauri::AppHandle, vs: VS<'_>, root: String, items: Vec<FaceItem>, job: Option<String>, on_progress: tauri::ipc::Channel<FaceProgress>) -> Result<usize, String> {
    let vs = vs.share();
    blocking(move || scan_faces(&app, &vs, PathBuf::from(root), items, job, on_progress)).await
}

fn scan_faces(app: &tauri::AppHandle, vs: &VaultLock, rootp: PathBuf, items: Vec<FaceItem>, job: Option<String>, on_progress: tauri::ipc::Channel<FaceProgress>) -> Result<usize, String> {
    with_faces(vs, &rootp, false, |_| ())?;
    let (_job, ctl) = control(job.as_deref(), "Looking for faces", "People");
    let total = items.len();
    let mut found_all = 0usize;
    let mut result = Ok(());
    // Without ffmpeg, videos wait (not stamped as looked at) until it is installed.
    let mut no_ffmpeg = false;
    for (i, it) in items.iter().enumerate() {
        let _ = on_progress.send(FaceProgress { done: i, total, current: it.key.clone(), faces: found_all });
        if !ctl.go_on() {
            break;
        }
        if it.video {
            if no_ffmpeg {
                continue;
            }
            let stamp = tagindex::Stamp { s: it.size, m: it.modified };
            match video_faces(app, vs, &rootp, it, &ctl) {
                Ok((found, characters)) => {
                    found_all += found.len();
                    with_faces(vs, &rootp, true, |ix| {
                        ix.put(&it.key, stamp, found);
                        if !characters && it.kind.as_deref() != Some("photo") {
                            ix.without_characters(&it.key);
                        }
                    })?;
                    let _ = save_faces(vs, false);
                }
                Err(_) if ctl.stopped() => break,
                Err(e) if e.starts_with("ffmpeg is needed") => no_ffmpeg = true,
                Err(e) if engine::out_of_reach(&e) => {
                    result = Err(e);
                    break;
                }
                // A video that can't be read counts as looked at, with no faces: not tried again until it changes.
                Err(_) => with_faces(vs, &rootp, true, |ix| ix.put(&it.key, stamp, Vec::new()))?,
            }
            continue;
        }
        let path = PathBuf::from(&it.path);
        let bytes = with_ctx_read(vs, &rootp, |ctx| ctx.read_all(&path)).and_then(|b| if it.raw { preview::embedded_jpeg_bytes(&b) } else { Ok(b) });
        // The parts the reader marked faces in: looked in again with the picture.
        let marks = with_faces(vs, &rootp, false, |ix| ix.marked_in(&it.key))?;
        let found = match bytes {
            Ok(bytes) => {
                let engine = app.state::<engine::EngineState>();
                let whole = engine::faces(app, &engine, &ctl, bytes.clone(), it.kind.as_deref(), None, false);
                let mut marked = Vec::new();
                // A drawn face the reader marked can't be looked at again without the character finder:
                // the picture stays as it is (its faces and who they are) until the finder is there.
                let mut unmarkable = false;
                for (kind, area) in marks {
                    let kind = if kind == faceindex::Kind::Drawn { "drawn" } else { "photo" };
                    match engine::faces(app, &engine, &ctl, bytes.clone(), Some(kind), Some(area), kind == "drawn") {
                        Ok(f) => marked.extend(f.faces.into_iter().map(|face| (face, area))),
                        Err(e) if e == "not downloaded: characters" => unmarkable = true,
                        Err(_) => {}
                    }
                }
                if unmarkable {
                    continue;
                }
                whole.map(|w| (w.faces, marked, w.characters))
            }
            Err(e) => Err(e),
        };
        // Stopped while it waited for the engine: this picture wasn't looked at, and isn't noted as if it had been.
        if ctl.stopped() {
            break;
        }
        let (faces, marked, characters) = match found {
            Ok(f) => f,
            // Without the models, or the engine, nothing further can be looked at.
            Err(e) if engine::out_of_reach(&e) => {
                result = Err(e);
                break;
            }
            // A picture that can't be read counts as looked at, with no faces: not tried again until it changes.
            Err(_) => (Vec::new(), Vec::new(), true),
        };
        // A face the whole look found where one was marked is that one, kept as marked.
        let faces: Vec<engine::FoundFace> = faces.into_iter().filter(|f| !marked.iter().any(|(m, _)| m.kind == f.kind && faceindex::overlap(&m.bbox, &f.bbox) >= 0.5)).collect();
        found_all += faces.len() + marked.len();
        let kept: Vec<faceindex::Found> = faces.into_iter().map(|f| (f, None)).chain(marked.into_iter().map(|(f, a)| (f, Some(a)))).filter_map(|(f, area)| kept_face(f, area, None)).collect();
        with_faces(vs, &rootp, true, |ix| {
            ix.put(&it.key, tagindex::Stamp { s: it.size, m: it.modified }, kept);
            if !characters && it.kind.as_deref() != Some("photo") {
                ix.without_characters(&it.key);
            }
        })?;
        let _ = save_faces(vs, false);
    }
    save_faces(vs, true)?;
    let _ = on_progress.send(FaceProgress { done: total, total, current: String::new(), faces: found_all });
    result.map(|_| found_all)
}

/// A face the engine found, as the face index keeps it (`marked`: in the part the reader marked;
/// `at`: the second of the video frame it was seen in).
fn kept_face(f: engine::FoundFace, marked: Option<[f32; 4]>, at: Option<f32>) -> Option<faceindex::Found> {
    let kind = match f.kind.as_str() {
        "photo" => faceindex::Kind::Photo,
        "drawn" => faceindex::Kind::Drawn,
        _ => return None,
    };
    Some(faceindex::Found { kind, bbox: f.bbox, score: f.score, size: f.size, embedding: f.embedding, marked, at })
}

/// The faces in a video: a few frames spread over it (one every eight seconds or so, three at
/// least, twenty-four at most) looked at as pictures, each face kept with the moment of its frame.
/// The same face frame after frame is kept once, at its surest moment, so a clip of one person
/// gives one face, not twenty. Also whether the character finder looked (see `FacesFound`).
fn video_faces(app: &tauri::AppHandle, vs: &VaultLock, rootp: &Path, it: &FaceItem, ctl: &jobctl::Control) -> Result<(Vec<faceindex::Found>, bool), String> {
    let path = PathBuf::from(&it.path);
    // ffmpeg reads the file, or the vault's video as it asks for it (`video_input`).
    let input = video_input(vs, rootp, &path)?;
    let duration = probe_duration(&input.arg).unwrap_or(60.0);
    let count = ((duration / 8.0).ceil() as usize).clamp(3, 24);
    let frames = video_frames_timed(&input.arg, count)?;
    let engine = app.state::<engine::EngineState>();
    let mut kept: Vec<faceindex::Found> = Vec::new();
    let mut characters = true;
    for (at, png) in frames {
        let found = engine::faces(app, &engine, ctl, png, it.kind.as_deref(), None, false)?;
        characters &= found.characters;
        for f in found.faces {
            let Some(f) = kept_face(f, None, Some(at as f32)) else { continue };
            match kept.iter_mut().find(|k| k.kind == f.kind && cosine(&k.embedding, &f.embedding) >= f.kind.same()) {
                Some(same) => {
                    if f.score > same.score {
                        *same = f;
                    }
                }
                None => kept.push(f),
            }
        }
    }
    Ok((kept, characters))
}

/// How alike two faces' numbers are, 1 the same.
fn cosine(a: &[f32], b: &[f32]) -> f32 {
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if na == 0.0 || nb == 0.0 { 0.0 } else { dot / (na * nb) }
}

/// Faces looked for in the part of a picture the reader marked (`area`: fractions of the upright
/// picture), kept beside its others: in a drawing (`kind` "drawn"), the part is taken as the face when
/// none is found there. The faces found, as the app shows them; none when there was no face to find.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn faces_mark(app: tauri::AppHandle, vs: VS<'_>, root: String, key: String, path: String, raw: bool, kind: Option<String>, area: [f32; 4]) -> Result<Vec<faceindex::FaceView>, String> {
    let rootp = PathBuf::from(&root);
    let [l, t, r, b] = area;
    if !(0.0..=1.0).contains(&l) || !(0.0..=1.0).contains(&t) || r <= l || b <= t || r > 1.0 || b > 1.0 {
        return Err("mark the face with a box inside the picture".into());
    }
    let vs = vs.share();
    blocking(move || {
        let p = library::in_library(&rootp, Path::new(&path))?;
        let bytes = with_ctx_read(&vs, &rootp, |ctx| ctx.read_all(&p)).and_then(|b| if raw { preview::embedded_jpeg_bytes(&b) } else { Ok(b) })?;
        let whole = kind.as_deref() == Some("drawn");
        let found = engine::faces(&app, &app.state::<engine::EngineState>(), &jobctl::none(), bytes, kind.as_deref(), Some(area), whole)?;
        let kept: Vec<faceindex::Found> = found.faces.into_iter().filter_map(|f| kept_face(f, Some(area), None)).collect();
        if kept.is_empty() {
            return Ok(Vec::new());
        }
        let ids = with_faces(&vs, &rootp, true, |ix| ix.add(&key, kept))?;
        save_faces(&vs, true)?;
        with_faces(&vs, &rootp, false, |ix| ix.views().into_iter().filter(|v| ids.contains(&v.id)).collect())
    })
    .await
}

/// Faces no one has named, sorted: those close enough to a person named already, and the rest in groups alike.
#[tauri::command]
pub(crate) async fn faces_sort(vs: VS<'_>, root: String, labels: faceindex::Labels) -> Result<faceindex::Sorted, String> {
    let vs = vs.share();
    // Reading the index, then a dot product per pair, many thousands of them: off the threads that
    // answer the window.
    blocking(move || {
        let rootp = PathBuf::from(&root);
        with_faces(&vs, &rootp, false, |_| ())?;
        let g = faces_lock();
        let x = g.as_ref().filter(|x| x.root == rootp).ok_or("the face index changed libraries")?;
        Ok(x.ix.sort(&labels))
    })
    .await
}

/// Who each of these faces looks most like, if anyone: for the faces put aside, which the sort passes over.
#[tauri::command]
pub(crate) async fn faces_like(vs: VS<'_>, root: String, labels: faceindex::Labels, faces: Vec<u64>) -> Result<Vec<faceindex::Match>, String> {
    let vs = vs.share();
    blocking(move || {
        let rootp = PathBuf::from(&root);
        with_faces(&vs, &rootp, false, |_| ())?;
        let g = faces_lock();
        let x = g.as_ref().filter(|x| x.root == rootp).ok_or("the face index changed libraries")?;
        Ok(x.ix.like(&labels, &faces))
    })
    .await
}

/// Pictures moved (in the app or found moved): their faces go with them.
#[tauri::command]
pub(crate) async fn faces_rename(vs: VS<'_>, root: String, pairs: Vec<(String, String)>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let rootp = PathBuf::from(&root);
        if with_faces(&vs, &rootp, false, |ix| ix.rename(&pairs))? {
            with_faces(&vs, &rootp, true, |_| ())?;
            save_faces(&vs, true)?;
        }
        Ok(())
    })
    .await
}

/// Pictures gone for good (the trash emptied): their faces go too. `prefix` is a picture's key, or a
/// folder's (with or without its `/`) for every picture in it.
#[tauri::command]
pub(crate) async fn faces_forget(vs: VS<'_>, root: String, prefix: String) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let rootp = PathBuf::from(&root);
        if with_faces(&vs, &rootp, false, |ix| ix.forget(|k| key_under(k, &prefix)))? {
            with_faces(&vs, &rootp, true, |_| ())?;
            save_faces(&vs, true)?;
        }
        Ok(())
    })
    .await
}

/// Whether a key is the picture `gone` names, or in the folder it names: never one whose key merely
/// starts with the same letters (`Trips` is not `Trips2/a.jpg`, nor `a.jpg` `a.jpg.xmp`).
pub(crate) fn key_under(key: &str, gone: &str) -> bool {
    let at = gone.trim_end_matches('/');
    !at.is_empty() && key.strip_prefix(at).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

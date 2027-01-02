//! People: the faces found in the library's pictures and videos, kept in the face index, marked by
//! hand, sorted into people and matched, and followed through renames.

use crate::jobs::control;
use crate::plugincmds::vault_open_for;
use crate::tagging::{tag_index_lock, TAGS_VIEW};
use crate::video::{probe_duration, video_frames_timed, video_input};
use crate::{blocking, engine, fsx, jobctl, library, preview, vault, with_ctx, with_ctx_read, VS, VaultLock};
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
        let (ix, damaged) = with_ctx(vs, root, |ctx| {
            vault_open_for(ctx, root)?;
            read_faces(ctx)
        })?;
        *g = Some(Faces { root: root.to_path_buf(), ix, dirty: damaged, saved: std::time::Instant::now() });
    }
    let x = g.as_mut().expect("loaded above");
    x.dirty |= change;
    Ok(f(&mut x.ix))
}

/// The face index as it is kept. One that is damaged (cut short, not decrypting) is set aside, and what
/// can still be read of it stands in, `true` with it: its pictures are looked at again. One that can't
/// be set aside is not written over.
fn read_faces(ctx: &mut fsx::Ctx) -> Result<(faceindex::FaceIndex, bool), String> {
    let bytes = match ctx.load_meta_bytes("faces") {
        Ok(None) => return Ok(Default::default()),
        Ok(Some(b)) => b,
        Err(e) if vault::wont_open(&e) => Vec::new(),
        Err(e) => return Err(e),
    };
    if let Ok(ix) = faceindex::FaceIndex::from_bytes(&bytes) {
        return Ok((ix, false));
    }
    ctx.set_aside_meta("faces");
    if !matches!(ctx.load_meta_bytes("faces"), Ok(None)) {
        return Err("the face index is damaged and couldn't be set aside".into());
    }
    Ok((faceindex::FaceIndex::salvage(&bytes), true))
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
                Err(_) => match still_there(vs, &rootp, Path::new(&it.path)) {
                    Ok(true) => with_faces(vs, &rootp, true, |ix| ix.put(&it.key, stamp, Vec::new()))?,
                    Ok(false) => {}
                    Err(e) => {
                        result = Err(e);
                        break;
                    }
                },
            }
            continue;
        }
        let path = PathBuf::from(&it.path);
        let Ok(bytes) = with_ctx_read(vs, &rootp, |ctx| ctx.read_all(&path)) else {
            // Not read at all: it wasn't looked at, and keeps the faces it has.
            if let Err(e) = still_there(vs, &rootp, &path) {
                result = Err(e);
                break;
            }
            continue;
        };
        let bytes = if it.raw { preview::embedded_jpeg_bytes(&bytes) } else { Ok(bytes) };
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

/// Whether a file that couldn't be looked at can be read: if so there is nothing to see in it, if not
/// it is gone or the drive won't give it. An error when it is the library itself that can't be read
/// (its drive unplugged, its vault locked), and so none of the rest either.
fn still_there(vs: &VaultLock, root: &Path, p: &Path) -> Result<bool, String> {
    if !root.is_dir() {
        return Err("the library's drive is gone: looking for faces stopped, and goes on from here next time".into());
    }
    with_ctx_read(vs, root, |ctx| {
        ctx.not_beside_a_locked_vault()?;
        Ok(ctx.reader(p).and_then(|(size, mut read)| read(0, &mut [0u8; 512][..size.min(512) as usize])).is_ok())
    })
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
    let mut seen: Vec<faceindex::Found> = Vec::new();
    let mut characters = true;
    for (at, png) in frames {
        let found = engine::faces(app, &engine, ctl, png, it.kind.as_deref(), None, false)?;
        characters &= found.characters;
        seen.extend(found.faces.into_iter().filter_map(|f| kept_face(f, None, Some(at as f32))));
    }
    // What it had stays: a face dropped for its kind would lose who it is.
    let had = with_faces(vs, rootp, false, |ix| ix.kinds_in(&it.key))?;
    faceindex::one_kind(&mut seen, &had);
    let mut kept: Vec<faceindex::Found> = Vec::new();
    for f in seen {
        match kept.iter_mut().find(|k| k.kind == f.kind && cosine(&k.embedding, &f.embedding) >= f.kind.same()) {
            Some(same) => {
                if f.score > same.score {
                    *same = f;
                }
            }
            None => kept.push(f),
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

/// Faces that are the same face as another in their picture: they go, the other stays.
#[tauri::command]
pub(crate) async fn faces_drop(vs: VS<'_>, root: String, faces: Vec<u64>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let rootp = PathBuf::from(&root);
        if with_faces(&vs, &rootp, false, |ix| ix.drop_faces(&faces))? {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_face_index_is_set_aside_and_one_read_of_it_goes_on() {
        let root = std::env::temp_dir().join(format!("quire-faces-damaged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let vs: VaultLock = std::sync::RwLock::new(None);
        with_ctx(&vs, &root, |ctx| {
            assert!(!read_faces(ctx).unwrap().1, "none yet");
            ctx.save_meta_bytes("faces", b"MSF1 cut").unwrap();
            assert!(read_faces(ctx).unwrap().1);
            assert!(ctx.load_meta_bytes("faces").unwrap().is_none());
        });
        assert_eq!(std::fs::read(root.join(".quire.faces.broken")).unwrap(), b"MSF1 cut");
        // A picture that is there has nothing to see in it; one that isn't, or no library, wasn't looked at.
        std::fs::write(root.join("a.jpg"), b"x").unwrap();
        assert_eq!(still_there(&vs, &root, &root.join("a.jpg")), Ok(true));
        assert_eq!(still_there(&vs, &root, &root.join("b.jpg")), Ok(false));
        std::fs::remove_dir_all(&root).unwrap();
        assert!(still_there(&vs, &root, &root.join("a.jpg")).is_err());
    }
}

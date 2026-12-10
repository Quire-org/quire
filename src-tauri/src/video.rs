//! Videos through ffmpeg: their length, frames for the tag index and faces, a vault video's picture
//! for its tile, pictures along one for the window, and two videos put together.

use crate::files::plain_name;
use crate::jobs::control;
use crate::{blocking, edit, jobctl, library, media, serve, thumbs, with_ctx_read, VS, VaultLock};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Seconds long, from ffprobe; None when it can't tell.
pub(crate) fn probe_duration(input: &Path) -> Option<f64> {
    use std::process::Stdio;
    let tools = edit::tools();
    let ffprobe = tools.ffprobe.as_deref()?;
    let out = crate::ops::command(ffprobe).args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"]).arg(input).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    String::from_utf8(out.stdout).ok()?.trim().parse::<f64>().ok().filter(|d| d.is_finite() && *d > 0.0)
}

/// Run ffmpeg on `input` (a file, or a vault's video as `video_input` serves it) with these
/// arguments before and after it, giving what it wrote to stdout.
fn run_ffmpeg_to_stdout(ffmpeg: &str, input: &Path, before_input: &[String], after_input: &[String]) -> Result<Vec<u8>, String> {
    use std::process::Stdio;
    let output = crate::ops::command(ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin"])
        .args(before_input)
        .arg("-i")
        .arg(input)
        .args(after_input)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("start ffmpeg: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("failed").trim().to_string();
        return Err(format!("ffmpeg: {last}"));
    }
    Ok(output.stdout)
}

/// Where ffmpeg reads a video from: its file, or in a vault the video served piece by piece as
/// ffmpeg asks for it (`serve`), so nothing of it is decrypted to disk or read whole into memory.
/// The server lives as long as this value.
pub(crate) struct VideoInput {
    pub(crate) arg: PathBuf,
    _served: Option<serve::Served>,
}

pub(crate) fn video_input(vs: &VaultLock, root: &Path, path: &Path) -> Result<VideoInput, String> {
    let served = with_ctx_read(vs, root, |ctx| -> Result<Option<serve::Served>, String> {
        let (Some(v), Some(id)) = (ctx.vault.as_deref(), ctx.vault_id(path)) else { return Ok(None) };
        let entry = v.entry_by_id(&id).cloned().ok_or("the video isn't in the vault")?;
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
        serve::serve(Arc::new(v.keys()), entry, ext).map(Some)
    })?;
    Ok(match served {
        Some(s) => VideoInput { arg: PathBuf::from(&s.url), _served: Some(s) },
        None => VideoInput { arg: path.to_path_buf(), _served: None },
    })
}

/// `count` frames spread over a video, as PNGs 1024 wide, for the tag index.
pub(crate) fn video_frames(input: &Path, count: usize) -> Result<Vec<Vec<u8>>, String> {
    video_frames_timed(input, count).map(|v| v.into_iter().map(|(_, png)| png).collect())
}

/// A video's picture for its tile in an open vault, made once and kept in the vault, encrypted,
/// beside its pictures' thumbnails (`Vault::write_thumb`; they go with the video). ffmpeg reads the
/// video piece by piece as it needs it (`serve`), so nothing of it is decrypted to disk. Outside a
/// vault the window makes its own as the tile shows (`lib/poster.ts`), kept in memory only.
pub(crate) fn video_thumb(vs: &VaultLock, root: &Path, path: &Path, width: u32) -> Result<std::sync::Arc<thumbs::Thumb>, (u16, String)> {
    let (key, name, keys, entry) = {
        let guard = vs.read().unwrap_or_else(|p| p.into_inner());
        let v = guard.as_ref().filter(|v| v.root == root).ok_or((415, "outside a vault the window makes a video's picture".to_string()))?;
        let rel = path.strip_prefix(root).ok().map(|r| media::rel_key(Path::new(""), r)).ok_or((404, "not in this library".to_string()))?;
        let e = v.entry_by_rel(&rel).cloned().ok_or((404, "no such video".to_string()))?;
        let key = thumbs::key(&path.to_string_lossy(), e.size, e.mtime, width);
        if let Some(t) = thumbs::cached(&key) {
            return Ok(t);
        }
        let name = format!("{}-{width}", e.id);
        if let Some(bytes) = v.read_thumb(&name) {
            let t = std::sync::Arc::new(thumbs::Thumb::from_stored(bytes));
            thumbs::keep(key, t.clone());
            return Ok(t);
        }
        (key, name, std::sync::Arc::new(v.keys()), e)
    };
    let made = {
        let _turn = thumbs::Slot::take();
        // Another request may have made it while this one waited.
        if let Some(t) = thumbs::cached(&key) {
            return Ok(t);
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
        let served = serve::serve(keys, entry, ext).map_err(|e| (500, e))?;
        std::sync::Arc::new(video_poster(Path::new(&served.url), width).map_err(|e| (415, e))?)
    };
    if let Some(v) = vs.read().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root)
        && let Err(e) = v.write_thumb(&name, &made.bytes)
    {
        eprintln!("[thumb] a video's picture wasn't kept in the vault: {e}");
    }
    thumbs::keep(key, made.clone());
    Ok(made)
}

/// A video's picture for its tile, `width` wide: the frame a moment in, or a later one when that is
/// all but black (a fade in, a title card), as the window picks its own (`lib/poster.ts`).
fn video_poster(input: &Path, width: u32) -> Result<thumbs::Thumb, String> {
    let tools = edit::tools();
    let ffmpeg = tools.ffmpeg.as_deref().ok_or("ffmpeg is needed for videos (brew install ffmpeg)")?;
    let duration = probe_duration(input).unwrap_or(1.0);
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut darkest = None;
    for at in [(duration / 10.0).min(0.5), (duration / 3.0).min(1.5), duration / 2.0] {
        let before = s(&["-ss", &format!("{at:.3}")]);
        let after = s(&["-frames:v", "1", "-vf", &format!("scale={width}:-2"), "-f", "image2pipe", "-vcodec", "png", "pipe:1"]);
        let Ok(png) = run_ffmpeg_to_stdout(ffmpeg, input, &before, &after) else { continue };
        let Ok(img) = image::load_from_memory(&png) else { continue };
        let img = image::DynamicImage::ImageRgb8(img.to_rgb8());
        if !all_but_black(&img) {
            return thumbs::encode(img);
        }
        darkest = Some(img);
    }
    darkest.map(thumbs::encode).unwrap_or_else(|| Err("ffmpeg gave no frame".into()))
}

/// Whether a frame is all but black: every sixteenth pixel, on average, under 12 of 765.
fn all_but_black(img: &image::DynamicImage) -> bool {
    let rgb = img.to_rgb8();
    let (sum, n) = rgb.pixels().step_by(16).fold((0u64, 0u64), |(s, n), p| (s + p[0] as u64 + p[1] as u64 + p[2] as u64, n + 1));
    n == 0 || sum / n < 12
}

/// One frame of a video at `at` seconds, as a PNG 1024 wide (a face's crop is cut from it).
pub(crate) fn video_frame_at(input: &Path, at: f64) -> Result<Vec<u8>, String> {
    let tools = edit::tools();
    let ffmpeg = tools.ffmpeg.as_deref().ok_or("ffmpeg is needed for videos (brew install ffmpeg)")?;
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let png = run_ffmpeg_to_stdout(ffmpeg, input, &s(&["-ss", &format!("{at:.3}")]), &s(&["-frames:v", "1", "-vf", "scale=1024:-2", "-f", "image2pipe", "-vcodec", "png", "pipe:1"]))?;
    if png.is_empty() {
        return Err("ffmpeg gave no frame".into());
    }
    Ok(png)
}

/// `count` frames spread over a video with the second each is at, as `video_frames`: probed for its
/// length and seeked to each share, so only those frames are decoded.
pub(crate) fn video_frames_timed(input: &Path, count: usize) -> Result<Vec<(f64, Vec<u8>)>, String> {
    let tools = edit::tools();
    let ffmpeg = tools.ffmpeg.as_deref().ok_or("ffmpeg is needed for videos (brew install ffmpeg)")?;
    let count = count.max(1);
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let duration = probe_duration(input).ok_or("ffprobe could not read the video")?;
    let mut out = Vec::new();
    for i in 0..count {
        let at = (i as f64 + 0.5) / count as f64 * duration;
        let before = s(&["-ss", &format!("{at:.3}")]);
        let after = s(&["-frames:v", "1", "-vf", "scale=1024:-2", "-f", "image2pipe", "-vcodec", "png", "pipe:1"]);
        if let Ok(png) = run_ffmpeg_to_stdout(ffmpeg, input, &before, &after)
            && !png.is_empty()
        {
            out.push((at, png));
        }
    }
    if out.is_empty() {
        return Err("ffmpeg gave no frame".into());
    }
    Ok(out)
}

#[cfg(test)]
mod video_thumb_tests {
    use super::*;
    use crate::vault::{self, Vault};
    use std::sync::RwLock;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("quire-video-thumb-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// A made-up clip from ffmpeg's own test patterns: `inputs` and how they are joined.
    fn clip(to: &Path, inputs: &[&str], filter: Option<&str>) -> bool {
        let tools = edit::tools();
        let Some(ffmpeg) = tools.ffmpeg.as_deref() else { return false };
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-hide_banner", "-v", "error"]);
        for i in inputs {
            cmd.args(["-f", "lavfi", "-i", i]);
        }
        if let Some(f) = filter {
            cmd.args(["-filter_complex", f]);
        }
        cmd.args(["-pix_fmt", "yuv420p", "-y"]).arg(to);
        cmd.status().is_ok_and(|s| s.success())
    }

    #[test]
    fn a_vault_videos_picture_is_made_once_and_kept_encrypted() {
        let root = temp("vault");
        fs::create_dir_all(root.join("Clips")).unwrap();
        if !clip(&root.join("Clips/a.mp4"), &["testsrc=duration=3:size=640x360:rate=25"], None) {
            eprintln!("ffmpeg not installed, skipping");
            return;
        }
        let mut v = Vault::create(&root, "correct horse battery staple").unwrap();
        let id = v.add_file(&root.join("Clips/a.mp4"), "Clips/a.mp4").unwrap().id;
        v.flush().unwrap();
        // In a vault the video is only inside it.
        fs::remove_file(root.join("Clips/a.mp4")).unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        let t = video_thumb(&vs, &root, &root.join("Clips/a.mp4"), 320).unwrap();
        let img = image::load_from_memory(&t.bytes).unwrap();
        assert_eq!((t.mime, img.width(), img.height()), ("image/jpeg", 320, 180));
        assert!(!all_but_black(&img));
        // Kept in the vault: the next time the app opens, it is read rather than made.
        let g = vs.read().unwrap();
        assert_eq!(g.as_ref().unwrap().read_thumb(&format!("{id}-320")).as_deref(), Some(&t.bytes[..]));
        drop(g);
        // Nothing of it in the clear: no picture (or video) anywhere under the vault's folder, the
        // kept picture among what is looked at.
        fn every_file(dir: &Path, out: &mut Vec<PathBuf>) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                if e.file_type().unwrap().is_dir() {
                    every_file(&e.path(), out);
                } else {
                    out.push(e.path());
                }
            }
        }
        let mut files = Vec::new();
        every_file(&root.join(vault::VAULT_DIR), &mut files);
        assert!(files.iter().any(|f| f.to_string_lossy().contains("thumbs") && f.to_string_lossy().contains(&id)), "{files:?}");
        for f in &files {
            let head = fs::read(f).unwrap();
            assert!(!head.starts_with(b"\xff\xd8\xff") && !head.windows(4).take(64).any(|w| w == b"ftyp"), "{} is in the clear", f.display());
        }
        assert!(!root.join("Clips/a.mp4").exists(), "and none of it beside the vault");
        // A video the vault doesn't have, and none outside a vault: the window makes its own.
        assert_eq!(video_thumb(&vs, &root, &root.join("Clips/b.mp4"), 320).err().map(|e| e.0), Some(404));
        let none: VaultLock = RwLock::new(None);
        assert_eq!(video_thumb(&none, &root, &root.join("Clips/a.mp4"), 320).err().map(|e| e.0), Some(415));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_video_that_opens_on_black_shows_a_later_frame() {
        let root = temp("dark");
        let f = root.join("fade.mp4");
        if !clip(&f, &["color=c=black:size=320x180:duration=1:rate=25", "testsrc=size=320x180:duration=3:rate=25"], Some("[0][1]concat=n=2:v=1:a=0")) {
            eprintln!("ffmpeg not installed, skipping");
            return;
        }
        let t = video_poster(&f, 192).unwrap();
        let img = image::load_from_memory(&t.bytes).unwrap();
        assert_eq!(img.width(), 192);
        assert!(!all_but_black(&img), "the black opening was passed over");
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod video_frame_tests {
    use super::*;
    use crate::vault::Vault;
    use std::sync::RwLock;

    /// A short clip of ffmpeg's test pattern (a counter and a moving bar, so every frame differs).
    fn clip(name: &str, faststart: bool) -> Option<PathBuf> {
        let tools = edit::tools();
        let ffmpeg = tools.ffmpeg.as_deref()?;
        tools.ffprobe.as_deref()?;
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("video-frame-tests");
        fs::create_dir_all(&dir).ok()?;
        let p = dir.join(name);
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc=duration=8:size=160x120:rate=10"]);
        if faststart {
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(&p);
        cmd.status().ok()?.success().then_some(p)
    }

    fn png_dims(png: &[u8]) -> (u32, u32) {
        // IHDR follows the signature: width and height at 16 and 20.
        (u32::from_be_bytes([png[16], png[17], png[18], png[19]]), u32::from_be_bytes([png[20], png[21], png[22], png[23]]))
    }

    fn check(frames: &[Vec<u8>]) {
        assert_eq!(frames.len(), 4, "four frames spread over the clip");
        for f in frames {
            assert!(f.starts_with(&[0x89, b'P', b'N', b'G']), "each a PNG");
            assert!(f.ends_with(&[b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82]), "each a whole PNG");
            assert_eq!(png_dims(f), (1024, 768), "scaled to 1024 wide");
        }
        for i in 0..frames.len() {
            for j in i + 1..frames.len() {
                assert_ne!(frames[i], frames[j], "frames {i} and {j} come from different moments");
            }
        }
    }

    /// The video only inside a vault, as a library keeps it there, and the lock it is open under.
    fn in_vault(p: &Path) -> (PathBuf, PathBuf, VaultLock) {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        let root = p.with_file_name(format!("vault-{name}"));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Clips")).unwrap();
        let mut v = Vault::create(&root, "correct horse battery staple").unwrap();
        v.add_file(p, &format!("Clips/{name}")).unwrap();
        v.flush().unwrap();
        (root.join("Clips").join(&name), root, RwLock::new(Some(v)))
    }

    /// Frames of a vault's video, served to ffmpeg piece by piece: nothing of it on disk in the
    /// clear, before, during or after.
    fn frames_from_the_vault(p: &Path) {
        let (path, root, vs) = in_vault(p);
        assert!(!path.exists());
        let input = video_input(&vs, &root, &path).unwrap();
        assert!(input.arg.to_string_lossy().starts_with("http://127.0.0.1:"), "{}", input.arg.display());
        assert!(probe_duration(&input.arg).is_some());
        check(&video_frames(&input.arg, 4).unwrap());
        drop(input);
        let mut beside: Vec<String> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        beside.sort();
        assert_eq!(beside, [".vault", "Clips"]);
        assert_eq!(fs::read_dir(root.join("Clips")).unwrap().count(), 0, "no copy of it beside the vault");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frames_of_a_file() {
        let Some(p) = clip("plain.mp4", false) else { return };
        let input = video_input(&RwLock::new(None), p.parent().unwrap(), &p).unwrap();
        assert_eq!(input.arg, p, "outside a vault ffmpeg reads the file itself");
        check(&video_frames(&p, 4).unwrap());
    }

    #[test]
    fn frames_of_a_vault_video_with_the_index_first() {
        let Some(p) = clip("faststart.mp4", true) else { return };
        frames_from_the_vault(&p);
    }

    #[test]
    fn frames_of_a_vault_video_with_the_index_last() {
        // ffmpeg's default MP4 has its index at the end: ffmpeg asks for that part first.
        let Some(p) = clip("index-last.mp4", false) else { return };
        frames_from_the_vault(&p);
    }

    #[test]
    fn frames_of_a_webm() {
        let tools = edit::tools();
        if tools.ffmpeg.is_none() || tools.ffprobe.is_none() {
            return;
        }
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("video-frame-tests");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("clip.webm");
        let ok = std::process::Command::new(tools.ffmpeg.as_deref().unwrap())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc=duration=6:size=160x120:rate=10", "-c:v", "libvpx", "-b:v", "200k"])
            .arg(&p)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return; // no VP8 encoder in this ffmpeg
        }
        check(&video_frames(&p, 4).unwrap());
        frames_from_the_vault(&p);
    }

    #[test]
    fn a_broken_video_is_an_error_not_a_panic() {
        if edit::tools().ffmpeg.is_none() {
            return;
        }
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("video-frame-tests");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("broken.mp4");
        fs::write(&p, b"not a video at all").unwrap();
        assert!(video_frames(&p, 4).is_err());
        let (path, root, vs) = in_vault(&p);
        assert!(video_frames(&video_input(&vs, &root, &path).unwrap().arg, 4).is_err());
        let _ = fs::remove_dir_all(&root);
    }
}

/// One ffprobe value of a stream or the format: `-show_entries stream=width -select_streams v:0`.
fn probe_value(ffprobe: &str, path: &Path, select: Option<&str>, entries: &str) -> Option<String> {
    let mut cmd = crate::ops::command(ffprobe);
    cmd.args(["-v", "error"]);
    if let Some(sel) = select {
        cmd.args(["-select_streams", sel]);
    }
    cmd.args(["-show_entries", entries, "-of", "csv=p=0"]).arg(path);
    let out = cmd.output().ok()?;
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// One video from two that overlap: what `other` has before `base` starts (its first `head`
/// seconds), then all of `base`, then what `other` has after `base` ends (from `tail_from` on).
/// Written next to `base` as `name`, re-encoded (the two may differ in codec or size): an Activity job
/// (`job`: Pause suspends ffmpeg, Stop ends it and what it wrote goes; "stopped").
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn video_combine(vs: VS<'_>, root: String, base: String, other: String, head: f64, tail_from: Option<f64>, name: String, job: Option<String>) -> Result<String, String> {
    let root = PathBuf::from(root);
    // Both in the library; the new one beside the first.
    let base = library::in_library(&root, Path::new(&base))?;
    let other = library::in_library(&root, Path::new(&other))?;
    let name = plain_name(&name).map_err(|_| "give the new video a plain file name".to_string())?.to_string();
    let vs = vs.share();
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Combining two videos", "Viewer");
        let in_vault = with_ctx_read(&vs, &root, |ctx| ctx.vault_id(&base).is_some() || ctx.vault_id(&other).is_some());
        if in_vault {
            return Err("combining is not available for encrypted videos yet".into());
        }
        let dest = base.parent().ok_or("no folder")?.join(&name);
        if dest.exists() {
            return Err(format!("{name} exists already"));
        }
        let tools = edit::tools();
        let ffmpeg = tools.ffmpeg.as_deref().ok_or("ffmpeg is needed (brew install ffmpeg)")?;
        let ffprobe = tools.ffprobe.as_deref().ok_or("ffprobe is needed (brew install ffmpeg)")?;
        let dims = probe_value(ffprobe, &base, Some("v:0"), "stream=width,height").ok_or("could not read the base video")?;
        let (w, h) = dims.split_once(',').ok_or("could not read the base video's size")?;
        let (w, h): (u32, u32) = (w.trim().parse().map_err(|_| "size")?, h.trim().parse().map_err(|_| "size")?);
        let audio = probe_value(ffprobe, &base, Some("a"), "stream=index").is_some() && probe_value(ffprobe, &other, Some("a"), "stream=index").is_some();
        // The segments in order: [input, start, end]
        let mut segs: Vec<(usize, f64, Option<f64>)> = vec![];
        if head > 0.05 {
            segs.push((1, 0.0, Some(head)));
        }
        segs.push((0, 0.0, None));
        if let Some(t) = tail_from {
            segs.push((1, t, None));
        }
        let mut graph = String::new();
        let mut labels = String::new();
        for (i, (input, start, end)) in segs.iter().enumerate() {
            let range = match end {
                Some(e) => format!("start={start}:end={e}"),
                None => format!("start={start}"),
            };
            let fit = if *input == 1 { format!(",scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1") } else { ",setsar=1".to_string() };
            graph.push_str(&format!("[{input}:v]trim={range},setpts=PTS-STARTPTS{fit}[v{i}];"));
            labels.push_str(&format!("[v{i}]"));
            if audio {
                graph.push_str(&format!("[{input}:a]atrim={range},asetpts=PTS-STARTPTS[a{i}];"));
                labels.push_str(&format!("[a{i}]"));
            }
        }
        graph.push_str(&format!("{labels}concat=n={}:v=1:a={}[v]{}", segs.len(), if audio { 1 } else { 0 }, if audio { "[a]" } else { "" }));
        let mut cmd = crate::ops::command(ffmpeg);
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]).arg("-i").arg(&base).arg("-i").arg(&other).args(["-filter_complex", &graph, "-map", "[v]"]);
        if audio {
            cmd.args(["-map", "[a]", "-c:a", "aac", "-b:a", "192k"]);
        }
        cmd.args(["-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]).arg(&dest);
        let child = cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).spawn().map_err(|e| format!("start ffmpeg: {e}"))?;
        // Paused, resumed and stopped with its Activity job.
        let watch = jobctl::watch_child(ctl.clone(), child.id());
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        drop(watch);
        if ctl.stopped() {
            let _ = fs::remove_file(&dest);
            return Err("stopped".into());
        }
        if !out.status.success() {
            let _ = fs::remove_file(&dest);
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("ffmpeg: {}", err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("failed").trim()));
        }
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
}

/// Small JPEG frames of a video at these seconds, as data URLs ("" where one failed): ffmpeg seeks
/// straight to each, four at a time. A vault's video is served to it piece by piece (`video_input`).
#[tauri::command]
pub(crate) async fn video_thumbs(vs: VS<'_>, root: String, path: String, times: Vec<f64>, width: u32) -> Result<Vec<String>, String> {
    let vs = vs.share();
    blocking(move || {
        use base64::Engine;
        let root = PathBuf::from(root);
        let p = PathBuf::from(&path);
        let tools = edit::tools();
        let ffmpeg = tools.ffmpeg.clone().ok_or("ffmpeg is needed (brew install ffmpeg)")?;
        let input = video_input(&vs, &root, &p)?;
        let src: PathBuf = input.arg.clone();
        let width = width.clamp(32, 640);
        let times: Vec<f64> = times.into_iter().take(64).collect();
        let found: Vec<(usize, String)> = std::thread::scope(|sc| {
            let handles: Vec<_> = (0..4)
                .map(|w| {
                    let (times, src, ffmpeg) = (&times, &src, &ffmpeg);
                    sc.spawn(move || {
                        let mut got = vec![];
                        for (i, t) in times.iter().enumerate().skip(w).step_by(4) {
                            let before = vec!["-ss".to_string(), format!("{:.3}", t.max(0.0))];
                            let after: Vec<String> = ["-frames:v", "1", "-vf", &format!("scale={width}:-2"), "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "5", "pipe:1"].iter().map(|x| x.to_string()).collect();
                            if let Ok(jpg) = run_ffmpeg_to_stdout(ffmpeg, src, &before, &after)
                                && !jpg.is_empty()
                            {
                                got.push((i, format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&jpg))));
                            }
                        }
                        got
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });
        drop(input);
        let mut out = vec![String::new(); times.len()];
        for (i, url) in found {
            out[i] = url;
        }
        Ok(out)
    })
    .await
}

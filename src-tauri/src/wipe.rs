//! Wiping a drive before it is given away or sold: the whole of it (formatted anew, every free
//! block written over with random bytes, formatted again), or everything on it but the vault and
//! the library's own files (deleted, their names in the drive's root written over, every free block
//! written over). Deleting a file only forgets where it is; its bytes stay until written over, so
//! the pictures from before a library became a vault are still on the drive until this runs.
//!
//! One pass of random bytes is enough: flash keeps nothing of what was written over. What no
//! computer reaches through a card reader is the card's own spare blocks (the ones it swapped out
//! as they wore); the screen says so.

use rand::RngCore;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
use std::process::Command;

/// Where the random bytes go while the free space is filled; gone again at the end, and cleared
/// first should a run before have been cut off.
pub const FILL_DIR: &str = ".wipe-fill";
/// The biggest fill file: FAT32 stores none of 4 GB or more.
const FILE_MAX: u64 = 1 << 30;
const CHUNK: usize = 8 << 20;
/// How much is written between two waits for the drive to have it: the bar then shows what is on the
/// drive, not what the computer is still holding, and Pause and Stop are heard within seconds.
const SYNC_EVERY: u64 = 64 << 20;
/// The smallest write tried once the drive says it is full: below this, the drive is full.
const LAST_CHUNK: usize = 4096;
/// The longest name a drive formatted for any camera takes (FAT32).
const NAME_MAX: usize = 11;
pub const DEFAULT_NAME: &str = "SD CARD";

/// What a wipe would do on the drive the library is on, and whether it may.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WipePlan {
    pub mount: String,
    pub file_system: Option<String>,
    pub total_bytes: u64,
    pub free_bytes: u64,
    /// Why the whole drive can't be wiped from here, if it can't.
    pub whole_refused: Option<String>,
    /// Why "all but the vault" can't be done, if it can't (no vault; files not in it yet).
    pub keep_vault_refused: Option<String>,
    /// What "all but the vault" deletes: files and bytes, and the first names at the top of the drive.
    pub gone_files: u64,
    pub gone_bytes: u64,
    pub gone_top: Vec<String>,
    pub gone_more: usize,
    /// What it keeps at the top of the drive.
    pub kept_top: Vec<String>,
    /// A file system that keeps its own record of changes (APFS, Mac OS Extended, NTFS, ext4): names
    /// of deleted files may outlast a wipe that keeps the format.
    pub journaled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WipeProgress {
    /// "delete", "names", "format", "fill", "clean"
    pub phase: &'static str,
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WipeResult {
    /// Where the drive is now (a whole wipe gives it a new name, and so maybe a new place).
    pub mount: String,
    pub deleted: u64,
    pub written: u64,
    pub stopped: bool,
    /// What couldn't be deleted (the system's own, held open), said rather than passed over.
    pub left: Vec<String>,
}

/// The library's own, and the vault: never deleted. Quire's files and folders all start `.quire`;
/// those from when it was Media Sorter are kept as they are too.
pub fn kept(name: &str) -> bool {
    [".quire", crate::vault::VAULT_DIR, ".mediasorter", ".media-sorter"].iter().any(|k| name.starts_with(k))
}

/// A name for the drive after a whole wipe: letters, digits, spaces, `-` and `_`, as every system and
/// camera takes them, at most 11 long; a neutral one if nothing is left.
pub fn volume_name(asked: &str) -> String {
    let clean: String = asked.trim().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_')).take(NAME_MAX).collect();
    let clean = clean.trim().to_string();
    if clean.is_empty() { DEFAULT_NAME.into() } else { clean }
}

/// The drive the library is: its root must be the drive's own top, on a drive that isn't the
/// computer's own. Its mount point, or why not.
fn drive_of(root: &Path) -> Result<(PathBuf, crate::drive::DriveInfo), String> {
    let info = crate::drive::drive_info(root);
    let mount = PathBuf::from(&info.mount_point);
    let same = root.canonicalize().ok().zip(mount.canonicalize().ok()).is_some_and(|(a, b)| a == b);
    if !same {
        return Err("The library is a folder on this drive, not the whole drive: only a library that is a drive of its own can be wiped from here.".into());
    }
    if is_system(&mount) || info.bus == "internal" {
        return Err("This is one of the computer's own drives: only a card or a drive plugged in can be wiped from here.".into());
    }
    Ok((mount, info))
}

fn is_system(mount: &Path) -> bool {
    #[cfg(not(target_os = "windows"))]
    {
        if mount.parent().is_none() {
            return true;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if !mount.starts_with("/Volumes") {
            return true;
        }
    }
    #[cfg(target_os = "linux")]
    {
        if ["/boot", "/home", "/usr", "/var"].iter().any(|s| mount.starts_with(s)) {
            return true;
        }
    }
    #[cfg(target_os = "windows")]
    {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        if mount.to_string_lossy().to_ascii_uppercase().starts_with(&system.to_ascii_uppercase()) {
            return true;
        }
    }
    false
}

/// `p` walked without following any link, `p` itself included: a link at the top of the drive is a
/// file that goes, never a way into the folder it points at (which may be on the computer).
fn walk(p: &Path) -> impl Iterator<Item = walkdir::DirEntry> {
    walkdir::WalkDir::new(p).follow_links(false).follow_root_links(false).into_iter().filter_map(Result::ok)
}

/// Every file under `p` (links as the files they are), with its size.
fn files_under(p: &Path) -> Vec<(PathBuf, u64)> {
    walk(p).filter(|e| !e.file_type().is_dir()).map(|e| (e.path().to_path_buf(), e.metadata().map(|m| m.len()).unwrap_or(0))).collect()
}

/// What goes, gone: every file under `gone`, then the folders left empty. Whether it was stopped.
fn delete(mount: &Path, gone: &[PathBuf], out: &mut WipeResult, go_on: &impl Fn() -> bool, progress: &mut impl FnMut(WipeProgress)) -> bool {
    let files: Vec<PathBuf> = gone.iter().flat_map(|g| files_under(g)).map(|(p, _)| p).collect();
    let total = files.len() as u64;
    for (i, f) in files.iter().enumerate() {
        if i % 64 == 0 {
            progress(WipeProgress { phase: "delete", done: i as u64, total });
            if !go_on() {
                return true;
            }
        }
        match fs::remove_file(f) {
            Ok(()) => out.deleted += 1,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => out.left.push(rel(mount, f)),
        }
    }
    // The folders left empty, deepest first.
    for g in gone {
        let mut dirs: Vec<PathBuf> = walk(g).filter(|e| e.file_type().is_dir()).map(|e| e.into_path()).collect();
        dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
        for d in dirs {
            let _ = fs::remove_dir(&d);
        }
    }
    false
}

/// What is at the top of the drive, split into what goes and what stays.
fn top(mount: &Path) -> (Vec<PathBuf>, Vec<String>) {
    let mut gone = Vec::new();
    let mut stay = Vec::new();
    for e in fs::read_dir(mount).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if kept(&name) {
            stay.push(name);
        } else {
            gone.push(e.path());
        }
    }
    gone.sort();
    stay.sort();
    (gone, stay)
}

pub fn plan(root: &Path) -> WipePlan {
    let (mount, info) = match drive_of(root) {
        Ok(d) => d,
        Err(e) => return WipePlan { mount: root.to_string_lossy().into_owned(), whole_refused: Some(e.clone()), keep_vault_refused: Some(e), ..Default::default() },
    };
    let kind = crate::fsx::fs_kind(&mount).or(info.file_system.clone());
    let journaled = kind.as_deref().is_some_and(|k| ["apfs", "hfs", "ntfs", "ext4", "ext3", "btrfs", "other"].contains(&k.to_ascii_lowercase().as_str()));
    let (gone, kept_top) = top(&mount);
    let mut plan = WipePlan { mount: mount.to_string_lossy().into_owned(), file_system: kind, total_bytes: info.total_bytes, free_bytes: info.available_bytes, kept_top, journaled, ..Default::default() };
    plan.keep_vault_refused = if !crate::vault::exists(&mount) {
        Some("There is no vault on this drive: wiping all but the vault is for a library that became one.".into())
    } else {
        // What the library still has in the clear is the library's: it goes into the vault first.
        crate::listing::forget(&mount);
        let plain = crate::fsx::plaintext_files(&mount).len();
        (plain > 0).then(|| format!("{plain} file{} of the library {} in the vault yet: encrypt {} first (Vault, Encrypt new files), or {} would be wiped with the rest.", if plain == 1 { "" } else { "s" }, if plain == 1 { "isn't" } else { "aren't" }, if plain == 1 { "it" } else { "them" }, if plain == 1 { "it" } else { "they" }))
    };
    for g in &gone {
        for (_, size) in files_under(g) {
            plan.gone_files += 1;
            plan.gone_bytes += size;
        }
    }
    plan.gone_more = gone.len().saturating_sub(12);
    plan.gone_top = gone.iter().take(12).filter_map(|g| g.file_name().map(|n| n.to_string_lossy().into_owned())).collect();
    plan
}

/// Everything on the drive but the vault and the library's own files: deleted, the names at its
/// top written over, every free block written over.
pub fn keep_vault(root: &Path, go_on: impl Fn() -> bool, mut progress: impl FnMut(WipeProgress)) -> Result<WipeResult, String> {
    let (mount, _) = drive_of(root)?;
    if !crate::vault::exists(&mount) {
        return Err("There is no vault on this drive.".into());
    }
    crate::listing::forget(&mount);
    if !crate::fsx::plaintext_files(&mount).is_empty() {
        return Err("Some of the library isn't in the vault yet: encrypt it first, or it would be wiped with the rest.".into());
    }
    let _ = fs::remove_dir_all(mount.join(FILL_DIR));
    let (gone, stay) = top(&mount);
    let mut out = WipeResult { mount: mount.to_string_lossy().into_owned(), ..Default::default() };
    if delete(&mount, &gone, &mut out, &go_on, &mut progress) {
        out.stopped = true;
        return Ok(out);
    }
    // macOS guards its Spotlight index (which keeps the words of documents) from being deleted as a
    // file: asked to remove it, and to index the drive no more.
    #[cfg(target_os = "macos")]
    if mount.join(".Spotlight-V100").exists() {
        let _ = crate::ops::command("mdutil").args(["-i", "off"]).arg(&mount).output();
        let _ = crate::ops::command("mdutil").arg("-X").arg(&mount).output();
        if !mount.join(".Spotlight-V100").exists() {
            out.left.retain(|l| !l.starts_with(".Spotlight-V100"));
        }
    }
    progress(WipeProgress { phase: "names", done: 0, total: 1 });
    overwrite_names(&mount, stay.len());
    let filled = fill(&mount, u64::MAX, FILE_MAX, &go_on, &mut progress)?;
    out.written = filled.0;
    out.stopped = filled.1;
    crate::listing::forget(&mount);
    Ok(out)
}

/// The whole drive: formatted anew (exFAT, under `name`), every block written over, formatted again.
pub fn whole(root: &Path, name: &str, go_on: impl Fn() -> bool, mut progress: impl FnMut(WipeProgress)) -> Result<WipeResult, String> {
    let (mount, _) = drive_of(root)?;
    let name = volume_name(name);
    progress(WipeProgress { phase: "format", done: 0, total: 1 });
    let device = device_of(&mount)?;
    let mount = format(&device, &mount, &name)?;
    let mut out = WipeResult { mount: mount.to_string_lossy().into_owned(), ..Default::default() };
    let (written, stopped) = fill(&mount, u64::MAX, FILE_MAX, &go_on, &mut progress)?;
    out.written = written;
    out.stopped = stopped;
    if !stopped {
        progress(WipeProgress { phase: "format", done: 0, total: 1 });
        out.mount = format(&device, &mount, &name)?.to_string_lossy().into_owned();
    }
    Ok(out)
}

fn rel(mount: &Path, p: &Path) -> String {
    p.strip_prefix(mount).unwrap_or(p).to_string_lossy().into_owned()
}

fn random_name(len: usize, abc: &[u8]) -> String {
    let mut b = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut b);
    b.iter().map(|x| abc[*x as usize % abc.len()] as char).collect()
}

/// Names made and deleted at the top of the drive, `count` of them, each `len` characters from `abc`.
fn names(mount: &Path, count: usize, len: usize, abc: &[u8], dot: bool) -> Vec<PathBuf> {
    let mut made = Vec::with_capacity(count);
    for _ in 0..count {
        let p = mount.join(format!("{}{}", if dot { "." } else { "" }, random_name(len, abc)));
        if fs::write(&p, b"").is_err() {
            break;
        }
        made.push(p);
    }
    made
}

/// The most places of the top folder written over: one far bigger than a library's is left at that.
const PLACES_MAX: usize = 1 << 15;

/// A deleted file's name stays in its folder's list on FAT and exFAT, marked free, until its places
/// are taken again; a new name takes the first run of free places long enough for it. So names of
/// every length are made at the top of the drive and deleted again: the longest take the long runs,
/// each shorter length what is left between two names that stay, down to the shortest a name can be.
/// Three rounds, each starting a length shorter, leave no run with an end no name fitted; a last
/// round of names FAT keeps in one place each takes what is left there. (Names in folders that went
/// are in free space, and the fill takes them.) `stay`: how many names stay at the top.
fn overwrite_names(mount: &Path, stay: usize) {
    const LOWER: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    const UPPER: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    // The folder's places, 32 bytes each (its size, where the system says it: a cluster's worth else).
    let places = (fs::metadata(mount).map(|m| m.len() as usize / 32).unwrap_or(0)).clamp(4096, PLACES_MAX);
    // Between each two names that stay, one run of freed places at most.
    let runs = stay + 8;
    // exFAT: a name takes two places and one more for every 15 characters (255 at most: 17).
    for longest in [17usize, 16, 15] {
        let mut made = Vec::new();
        for k in (1..=longest).rev() {
            let count = if k == longest { places / (k + 2) + runs } else { runs };
            made.extend(names(mount, count, 15 * k - 1, LOWER, true));
        }
        for m in &made {
            let _ = fs::remove_file(m);
        }
    }
    // FAT: a name of eight capitals and digits is one place.
    for m in names(mount, places.min(8192) + runs, 8, UPPER, false) {
        let _ = fs::remove_file(m);
    }
}

/// Every free block of the drive written over with random bytes, in files of at most `file_max`
/// (up to `budget` bytes in all), then deleted. Bytes written, and whether it was stopped.
pub fn fill(mount: &Path, budget: u64, file_max: u64, go_on: &impl Fn() -> bool, progress: &mut impl FnMut(WipeProgress)) -> Result<(u64, bool), String> {
    let dir = mount.join(FILL_DIR);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Couldn't write to the drive: {e}"))?;
    let total = crate::drive::available_space(mount).unwrap_or(0).min(budget);
    let mut rng = rand::thread_rng();
    let mut buf = vec![0u8; CHUNK];
    let mut written = 0u64;
    let mut chunk = CHUNK;
    let mut stopped = false;
    let went = (|| -> Result<(), String> {
        let mut n = 0;
        'files: while written < budget {
            let path = dir.join(format!("{n:05}"));
            n += 1;
            let Ok(mut f) = fs::File::create(&path) else { break };
            let mut in_file = 0u64;
            while in_file < file_max && written < budget {
                if !go_on() {
                    stopped = true;
                    break 'files;
                }
                let len = (chunk as u64).min(file_max - in_file).min(budget - written) as usize;
                rng.fill_bytes(&mut buf[..len]);
                match f.write_all(&buf[..len]) {
                    Ok(()) => {
                        if (in_file + len as u64) / SYNC_EVERY > in_file / SYNC_EVERY {
                            let _ = f.sync_data();
                        }
                        in_file += len as u64;
                        written += len as u64;
                        progress(WipeProgress { phase: "fill", done: written, total });
                    }
                    // Full: smaller writes take what room is left, down to the smallest a drive gives.
                    Err(_) if chunk > LAST_CHUNK => chunk = (chunk / 2).max(LAST_CHUNK),
                    Err(e) => {
                        let _ = f.sync_all();
                        if crate::drive::available_space(mount).unwrap_or(0) > 16 << 20 {
                            return Err(format!("Writing to the drive failed with room left on it: {e}"));
                        }
                        break 'files;
                    }
                }
            }
            // On the drive, not in the computer's memory, before it is deleted.
            let _ = f.sync_all();
        }
        Ok(())
    })();
    progress(WipeProgress { phase: "clean", done: 0, total: 1 });
    let cleared = fs::remove_dir_all(&dir);
    went?;
    cleared.map_err(|e| format!("The random bytes were written, but their files couldn't be deleted ({e}): delete the {FILL_DIR} folder on the drive."))?;
    Ok((written, stopped))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run(cmd: &mut Command) -> Result<String, String> {
    let out = cmd.output().map_err(|e| format!("{}: {e}", cmd.get_program().to_string_lossy()))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let said = if err.is_empty() { String::from_utf8_lossy(&out.stdout).trim().to_string() } else { err };
        return Err(format!("{} failed: {said}", cmd.get_program().to_string_lossy()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The device the drive's volume is on (its partition): what a format is given.
#[cfg(target_os = "macos")]
fn device_of(mount: &Path) -> Result<String, String> {
    let out = run(crate::ops::command("diskutil").arg("info").arg(mount))?;
    out.lines().find_map(|l| l.trim().strip_prefix("Device Node:").map(|v| v.trim().to_string())).ok_or_else(|| "macOS didn't say which device the drive is.".into())
}

#[cfg(target_os = "linux")]
fn device_of(mount: &Path) -> Result<String, String> {
    let dev = run(crate::ops::command("findmnt").args(["-no", "SOURCE", "--target"]).arg(mount))?.trim().to_string();
    if dev.starts_with("/dev/") { Ok(dev) } else { Err(format!("The drive isn't a device this can format ({dev}).")) }
}

#[cfg(target_os = "windows")]
fn device_of(mount: &Path) -> Result<String, String> {
    let s = mount.to_string_lossy();
    let letter = s.chars().next().filter(|c| c.is_ascii_alphabetic() && s[1..].starts_with(':'));
    letter.map(|c| c.to_ascii_uppercase().to_string()).ok_or_else(|| "The drive has no letter to format it by.".into())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn device_of(_mount: &Path) -> Result<String, String> {
    Err("Wiping a whole drive isn't possible on this system.".into())
}

/// Formatted exFAT under `name`; where it is mounted again.
#[cfg(target_os = "macos")]
fn format(device: &str, _mount: &Path, name: &str) -> Result<PathBuf, String> {
    run(crate::ops::command("diskutil").args(["eraseVolume", "ExFAT", name, device]))?;
    let info = run(crate::ops::command("diskutil").args(["info", device]))?;
    info.lines().find_map(|l| l.trim().strip_prefix("Mount Point:").map(|v| PathBuf::from(v.trim()))).filter(|p| p.is_dir()).ok_or_else(|| "The drive was formatted but didn't come back: take it out and put it in again.".into())
}

#[cfg(target_os = "linux")]
fn format(device: &str, _mount: &Path, name: &str) -> Result<PathBuf, String> {
    // Through UDisks, as the desktop formats a card: no administrator needed for a removable drive.
    let base = Path::new(device).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let object: String = base.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_string() } else { format!("_{:02x}", c as u32) }).collect();
    let _ = run(crate::ops::command("udisksctl").args(["unmount", "--no-user-interaction", "-b", device]));
    run(crate::ops::command("gdbus").args(["call", "--system", "--dest", "org.freedesktop.UDisks2", "--object-path", &format!("/org/freedesktop/UDisks2/block_devices/{object}"), "--method", "org.freedesktop.UDisks2.Block.Format", "exfat", &format!("{{'label': <'{name}'>}}")]))
        .map_err(|e| format!("{e} (formatting as exFAT needs exfatprogs installed)"))?;
    let said = run(crate::ops::command("udisksctl").args(["mount", "--no-user-interaction", "-b", device]))?;
    said.split(" at ").nth(1).map(|p| PathBuf::from(p.trim().trim_end_matches('.'))).filter(|p| p.is_dir()).ok_or_else(|| "The drive was formatted but didn't come back: take it out and put it in again.".into())
}

#[cfg(target_os = "windows")]
fn format(device: &str, mount: &Path, name: &str) -> Result<PathBuf, String> {
    use base64::Engine;
    // Formatting asks Windows for permission (the administrator prompt): the script runs there.
    let script = format!("try {{ Format-Volume -DriveLetter {device} -FileSystem exFAT -NewFileSystemLabel '{name}' -Force -Confirm:$false -ErrorAction Stop | Out-Null; exit 0 }} catch {{ exit 1 }}");
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let outer = format!("try {{ $p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','{encoded}'; exit $p.ExitCode }} catch {{ exit 2 }}");
    let status = crate::ops::command("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &outer]).status().map_err(|e| e.to_string())?;
    match status.code() {
        Some(0) => {}
        Some(2) => return Err("Windows wasn't given permission to format the drive.".into()),
        _ => return Err("Windows couldn't format the drive.".into()),
    }
    for _ in 0..60 {
        if mount.is_dir() {
            return Ok(mount.to_path_buf());
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    Err("The drive was formatted but didn't come back: take it out and put it in again.".into())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn format(_device: &str, _mount: &Path, _name: &str) -> Result<PathBuf, String> {
    Err("Wiping a whole drive isn't possible on this system.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_library_and_the_vault_only() {
        for k in [".quire.json", ".quire", ".quire.scrapbook", ".vault", ".mediasorter.json", ".media-sorter"] {
            assert!(kept(k), "{k}");
        }
        for g in ["DCIM", "_deleted", ".Spotlight-V100", ".fseventsd", ".Trashes", "._DCIM", ".DS_Store", "quire.jpg", FILL_DIR] {
            assert!(!kept(g), "{g}");
        }
    }

    #[test]
    fn names_a_drive_as_any_camera_takes_it() {
        assert_eq!(volume_name("SD CARD"), "SD CARD");
        assert_eq!(volume_name("  Mia's photos 2026 "), "Mias photos");
        assert_eq!(volume_name("'; rm -rf /"), "rm -rf");
        assert_eq!(volume_name("ÄÖÜ"), DEFAULT_NAME);
    }

    #[test]
    fn fills_free_space_in_files_and_leaves_none() {
        let dir = std::env::temp_dir().join(format!("quire-wipe-fill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut seen = Vec::new();
        let (written, stopped) = fill(&dir, 3 << 20, 1 << 20, &|| true, &mut |p| seen.push(p.phase)).unwrap();
        assert_eq!(written, 3 << 20);
        assert!(!stopped);
        assert!(seen.contains(&"fill") && seen.last() == Some(&"clean"));
        assert!(!dir.join(FILL_DIR).exists());
        // Stopped: what was written goes too.
        let (_, stopped) = fill(&dir, 3 << 20, 1 << 20, &|| false, &mut |_| {}).unwrap();
        assert!(stopped);
        assert!(!dir.join(FILL_DIR).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_of_a_drive_is_not_wiped() {
        let dir = std::env::temp_dir().join(format!("quire-wipe-plan-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = plan(&dir);
        assert!(p.whole_refused.is_some() && p.keep_vault_refused.is_some());
        assert!(keep_vault(&dir, || true, |_| {}).is_err());
        assert!(whole(&dir, "X", || true, |_| {}).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_top_goes_as_a_link_and_what_it_points_at_stays() {
        let base = std::env::temp_dir().join(format!("quire-wipe-link-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (drive, elsewhere) = (base.join("drive"), base.join("elsewhere"));
        fs::create_dir_all(drive.join("Old/2024")).unwrap();
        fs::create_dir_all(elsewhere.join("deep")).unwrap();
        fs::write(drive.join("Old/2024/a.txt"), b"x").unwrap();
        fs::write(elsewhere.join("mine.txt"), b"keep").unwrap();
        fs::write(elsewhere.join("deep/mine.txt"), b"keep").unwrap();
        std::os::unix::fs::symlink(&elsewhere, drive.join("Pictures")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, drive.join("Old/inside")).unwrap();
        let (gone, _) = top(&drive);
        let mut out = WipeResult::default();
        assert!(!delete(&drive, &gone, &mut out, &|| true, &mut |_| {}));
        assert_eq!(fs::read_dir(&drive).unwrap().count(), 0, "the drive's own all went, links too");
        assert_eq!(out.deleted, 3);
        assert_eq!(fs::read(elsewhere.join("mine.txt")).unwrap(), b"keep");
        assert_eq!(fs::read(elsewhere.join("deep/mine.txt")).unwrap(), b"keep");
        fs::remove_dir_all(&base).unwrap();
    }

    /// On a drive made for it (a disk image), never a real one: WIPE_TEST_MOUNT=/Volumes/WIPETEST.
    #[test]
    #[ignore]
    fn wipes_a_test_drive_but_its_vault() {
        let Ok(mount) = std::env::var("WIPE_TEST_MOUNT") else { return };
        let mount = PathBuf::from(mount);
        let r = keep_vault(&mount, || true, |_| {}).unwrap();
        eprintln!("{r:?}");
        let (_, stay) = top(&mount);
        assert!(stay.iter().any(|s| s == ".vault"));
    }

    /// The same, wiped whole: WIPE_TEST_WHOLE_MOUNT=/Volumes/WIPETEST2.
    #[test]
    #[ignore]
    fn wipes_a_whole_test_drive() {
        let Ok(mount) = std::env::var("WIPE_TEST_WHOLE_MOUNT") else { return };
        let r = whole(Path::new(&mount), "SD CARD", || true, |_| {}).unwrap();
        eprintln!("{r:?}");
        assert!(r.mount.ends_with("SD CARD") && !r.stopped);
    }
}

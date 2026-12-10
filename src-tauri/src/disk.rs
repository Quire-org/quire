//! The drive's commands: its health, speed and readability, wiping it, and backing the library up.

use crate::claim::{take_claim, Claim};
use crate::jobs::control;
use crate::library::LibraryPlaces;
use crate::{backup, blocking, data_dir, drive, wipe, VS};
use std::path::{Path, PathBuf};
use tauri::Manager;

/* ---------------- drive / backup (unchanged, disk-level) ---------------- */

#[tauri::command]
pub(crate) async fn drive_info(root: String) -> drive::DriveInfo {
    tauri::async_runtime::spawn_blocking(move || drive::drive_info(Path::new(&root))).await.unwrap_or_default()
}

/// What kind of drive `root` is on (`{ bus, removable, fileSystem, device }`, as in `drive_info`),
/// without its health or USB details: for the library's drive icon at every open.
#[tauri::command]
pub(crate) async fn drive_kind(root: String) -> drive::DriveKind {
    tauri::async_runtime::spawn_blocking(move || drive::drive_kind(Path::new(&root))).await.unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn read_benchmark(root: String, max_bytes: u64) -> Result<drive::Benchmark, String> {
    tauri::async_runtime::spawn_blocking(move || drive::read_benchmark(Path::new(&root), max_bytes)).await.map_err(|e| e.to_string())?
}

/// Every file read through, as an Activity job (`job`: Pause and Stop reach it between files).
#[tauri::command]
pub(crate) async fn verify_readability(root: String, job: Option<String>, on_progress: tauri::ipc::Channel<drive::VerifyProgress>) -> Result<drive::VerifyResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Reading every file on the drive", "Drive health");
        drive::verify_readability(Path::new(&root), || ctl.go_on(), |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// What wiping the library's drive would do, and whether it may (see `wipe`).
#[tauri::command]
pub(crate) async fn wipe_plan(root: String) -> Result<wipe::WipePlan, String> {
    blocking(move || Ok(wipe::plan(Path::new(&root)))).await
}

/// The library's drive wiped, as an Activity job (`job`: Pause and Stop reach it between steps):
/// the whole of it (`whole`, formatted under `name`), or all but its vault and the library's own
/// files. Only with the library closed and its vault locked: it is held meanwhile, so no copy of the
/// app opens it while it goes.
#[tauri::command]
pub(crate) async fn wipe_drive(app: tauri::AppHandle, vs: VS<'_>, root: String, whole: bool, name: String, job: Option<String>, on_progress: tauri::ipc::Channel<wipe::WipeProgress>) -> Result<wipe::WipeResult, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        if vs.read().unwrap_or_else(|p| p.into_inner()).is_some() {
            return Err("Lock the vault first: nothing is wiped while it is open.".into());
        }
        let dir = data_dir().ok_or("the app's data folder isn't known yet")?.join("open-libraries");
        let claim = app.state::<Claim>();
        {
            let mut held = claim.0.lock().unwrap_or_else(|p| p.into_inner());
            if held.is_some() {
                return Err("Close the library first: nothing is wiped while it is open.".into());
            }
            take_claim(&mut held, &root, &dir)?;
        }
        let (_job, ctl) = control(job.as_deref(), "Wiping the drive", "Drive health");
        let send = |p: wipe::WipeProgress| {
            let _ = on_progress.send(p);
        };
        let out = if whole { wipe::whole(&root, &name, || ctl.go_on(), send) } else { wipe::keep_vault(&root, || ctl.go_on(), send) };
        *claim.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
        out
    })
    .await
}

/// One of the drive maker's apps that `drive_info` found, opened.
#[tauri::command]
pub(crate) async fn drive_open_app(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || drive::open_vendor_app(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn backup_plan(root: String, dest: String, library: LibraryPlaces, skip_trash: bool) -> Result<backup::Plan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(root);
        let trash = library.trash_path(&root);
        backup::plan(&root, Path::new(&dest), if skip_trash { Some(trash.as_path()) } else { None })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn backup_run(root: String, dest: String, plan: backup::Plan, mirror: bool, verify: bool, job: Option<String>, on_progress: tauri::ipc::Channel<backup::Progress>) -> Result<backup::Outcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Backing up", "Backup");
        backup::run(Path::new(&root), Path::new(&dest), &plan, mirror, verify, &ctl, |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn cancel_backup() {
    backup::BACKUP_CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

//! The local engine as the window and plugins use it: a plugin's run, this computer's hardware, the
//! models (downloaded, chosen, removed, where they are kept) and stopping a run or a download.

use crate::jobs::control;
use crate::plugincmds::registry;
use crate::{blocking, engine, library, media, preview, with_ctx_read, VS};
use std::path::Path;
use tauri::Manager;

/// A plugin's own pipeline (`engine` in its plugin.json: a WebAssembly module in its folder) on a
/// picture, on this computer, with the models it declares. Only for plugins granted `engine`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn plugin_engine_run(app: tauri::AppHandle, vs: VS<'_>, id: String, root: String, path: String, options: serde_json::Value, job: Option<String>) -> Result<engine::Ran, String> {
    let reg = registry(&app)?;
    if !reg.effective_permissions(&id).iter().any(|p| p == "engine") {
        return Err("permission \"engine\" was not granted".into());
    }
    let (module, models, own) = reg.engine_of(&id)?;
    let vs = vs.share();
    blocking(move || {
        // What a plugin's pipeline is given is a picture of the library, nothing else of the computer.
        let p = library::in_library(Path::new(&root), Path::new(&path))?;
        let mut bytes = with_ctx_read(&vs, Path::new(&root), |ctx| ctx.read_all(&p))?;
        if media::classify(&p) == Some(media::MediaKind::Raw) {
            bytes = preview::embedded_jpeg_bytes(&bytes)?;
        }
        // As an Activity job (`job`), its Stop is heard while it waits for the engine's turn; once it
        // runs, `engine_cancel` ends it.
        let (_job, ctl) = control(job.as_deref(), "Running a plugin's pipeline", "Plugins");
        let state = app.state::<engine::EngineState>();
        engine::run(&app, &state, &ctl, &id, &module, &models, &own, bytes, options)
    })
    .await
}

/// Ends the serving engine in the middle of what it runs (a plugin's pipeline that is taking too long,
/// say): whoever waits on it hears "The local engine stopped", and it starts afresh at the next request.
#[tauri::command]
pub(crate) async fn engine_cancel(app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || {
        engine::cancel(&app.state::<engine::EngineState>());
        Ok(())
    })
    .await
}

/// This computer, as far as choosing a language model goes: its memory, its chip, and whether the
/// graphics share that memory (Apple silicon), so a model's need can be weighed against it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hardware {
    /// Bytes of memory in all.
    memory: u64,
    /// "Apple M1 Pro", "AMD Ryzen 7 7800X3D"…
    chip: String,
    os: &'static str,
    arch: &'static str,
    /// The graphics use the same memory (Apple silicon): no separate graphics memory to know.
    unified: bool,
}

#[tauri::command]
pub(crate) async fn hardware() -> Result<Hardware, String> {
    blocking(|| {
        use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};
        let sys = System::new_with_specifics(RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()).with_cpu(CpuRefreshKind::nothing()));
        Ok(Hardware {
            memory: sys.total_memory(),
            chip: sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default(),
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            unified: cfg!(all(target_os = "macos", target_arch = "aarch64")),
        })
    })
    .await
}

#[cfg(test)]
mod hardware_tests {
    #[test]
    fn knows_this_computers_memory_and_chip() {
        let h = tauri::async_runtime::block_on(super::hardware()).unwrap();
        assert!(h.memory > 1 << 30, "{} bytes", h.memory);
        assert!(!h.chip.is_empty());
        println!("{} · {} GB · {} {} · unified {}", h.chip, h.memory >> 30, h.os, h.arch, h.unified);
    }
}

/// The engine's models: what can be downloaded, what is, and which language model is chosen.
#[tauri::command]
pub(crate) async fn engine_models(app: tauri::AppHandle) -> Result<engine::Catalog, String> {
    blocking(move || engine::catalog(&app, &app.state::<engine::EngineState>())).await
}

#[tauri::command]
pub(crate) async fn engine_store_get(app: tauri::AppHandle) -> Result<engine::StoreInfo, String> {
    // Disk work: on a blocking thread, not the main thread that draws the window.
    blocking(move || {
        engine::store_info(&app)
    })
    .await
}

#[tauri::command]
pub(crate) async fn engine_store_set(app: tauri::AppHandle, path: Option<String>) -> Result<(), String> {
    blocking(move || engine::set_store(&app, &app.state::<engine::EngineState>(), path)).await
}

#[tauri::command]
pub(crate) async fn engine_choose(app: tauri::AppHandle, llm: String) -> Result<(), String> {
    blocking(move || engine::choose(&app, &app.state::<engine::EngineState>(), &llm)).await
}

/// Download a model (and the shared parts, the first time). Resolves when it is done; fails when cancelled.
#[tauri::command]
pub(crate) async fn engine_download(app: tauri::AppHandle, id: String, job: Option<String>, on_progress: tauri::ipc::Channel<engine::DownloadProgress>) -> Result<(), String> {
    blocking(move || {
        let (_job, ctl) = control(job.as_deref(), "Downloading a model", "Local models");
        engine::download(&app, &app.state::<engine::EngineState>(), &id, ctl, |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn engine_cancel_download(app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || engine::cancel_download(&app, &app.state::<engine::EngineState>())).await
}

#[tauri::command]
pub(crate) async fn engine_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    blocking(move || engine::remove(&app, &app.state::<engine::EngineState>(), &id)).await
}

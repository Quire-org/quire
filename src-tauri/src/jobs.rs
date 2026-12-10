//! Backend jobs as Activity sees them: the pause/stop control a command runs under, its batches
//! under the library's context, and Activity's Pause, Stop and list.

use crate::fsx::Ctx;
use crate::{jobctl, with_ctx, VaultLock};
use std::path::Path;

/// The pause/stop control of the Activity job a command runs as (`job` is its id there; `title` and
/// `source` as Activity names it, for `job_list`); without an id, one that never pauses or stops.
pub(crate) fn control(job: Option<&str>, title: &str, source: &str) -> (Option<jobctl::Registered>, std::sync::Arc<jobctl::Control>) {
    match job {
        Some(id) => {
            let r = jobctl::register(id, Some(title), Some(source));
            let c = r.ctl.clone();
            (Some(r), c)
        }
        None => (None, jobctl::none()),
    }
}

/// The backend jobs running now, so a page reloaded while they run (or pause) shows them again and can
/// pause or stop them: `[{ id, title, source, paused }]`.
#[tauri::command]
pub(crate) fn job_list() -> Vec<jobctl::Running> {
    jobctl::list()
}

/// How long a job working through the library's files keeps its context (an open vault's lock) before
/// it lets go: to pause or stop, or to let the window's other calls in.
const STEP_BATCH: std::time::Duration = std::time::Duration::from_secs(2);

/// `items` worked through under the library's context a batch at a time. A batch ends after a couple
/// of seconds, or as soon as the job is paused or stopped; between batches the job waits or ends
/// holding nothing (never the vault's lock), and `batch_done` is told how many are done so far (for
/// Activity). `each` failing ends it with that error. Gives back how many were done: fewer than all
/// when it was stopped.
pub(crate) fn in_batches<T>(vs: &VaultLock, root: &Path, ctl: &jobctl::Control, items: &[T], mut each: impl FnMut(&mut Ctx, &T) -> Result<(), String>, mut batch_done: impl FnMut(usize)) -> Result<usize, String> {
    let mut done = 0;
    while done < items.len() && ctl.go_on() {
        with_ctx(vs, root, |ctx| {
            let since = std::time::Instant::now();
            while done < items.len() {
                each(ctx, &items[done])?;
                done += 1;
                if since.elapsed() >= STEP_BATCH || ctl.paused() || ctl.stopped() {
                    break;
                }
            }
            Ok::<_, String>(())
        })?;
        batch_done(done);
    }
    Ok(done)
}

/// Activity's Pause / Resume for a backend job.
#[tauri::command]
pub(crate) fn job_pause(id: String, on: bool) {
    jobctl::pause(&id, on);
}

/// Activity's Stop for a backend job: it stops at its next step (what is done stays done).
#[tauri::command]
pub(crate) fn job_stop(id: String) {
    jobctl::stop(&id);
}

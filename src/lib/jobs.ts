import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./api";
import { IS_WINDOWS } from "./platform";

/**
 * Long jobs the app runs, for Activity (the progress ring at the top). The rule (docs/activity.md):
 * anything that can take more than a moment shows here, says how far it is, and can be paused and
 * stopped. The types make every job decide all three. A control may only be left out by saying why
 * it can't be offered (`{ cannot: "…" }`), which Activity shows on the disabled button.
 *
 * Jobs run step by step here:            Jobs run by one backend command:
 *   const { job, gate } = steppedJob({…});   const { job, id } = backendJob({…});
 *   for (const x of list) {                  invoke("…", { …, job: id })   // the command calls go_on()
 *     if (!(await gate.pass())) break;       job.update(…) from its progress; job.finish() at the end
 *     job.update({ done, detail, items });
 *   }
 *   job.finish();
 */

/** A control a job offers, or why it can't. */
export type Control<F> = F | { cannot: string };
export const can = <F,>(c: Control<F>): c is F => typeof c === "function";

export interface JobInit {
  title: string;
  /** Where it runs from: Vault, Backup, Albums… */
  source: string;
  /** What `done` counts up to (files, bytes, percent…). Only a single step that can't count says why. */
  total: number | { unknown: string };
  /** done and total are bytes (shown as sizes). */
  bytes?: boolean;
  /** done and total are a percentage (shown as one). */
  percent?: boolean;
  /** Pause (true) and resume (false). */
  pause: Control<(paused: boolean) => void>;
  /** Stop; what is done stays done. */
  stop: Control<() => void>;
  open?: { label: string; go: () => void };
  /** The id the backend knows it by, when one command runs it. */
  backendId?: string;
}

export interface RunningJob {
  id: string;
  title: string;
  source: string;
  done: number;
  total: number;
  /** Why it can't count, when it can't. */
  unknown?: string;
  bytes?: boolean;
  percent?: boolean;
  detail?: string;
  /** What it is on now, by item key, for thumbnails. */
  items: { key: string; name?: string; note?: string }[];
  /** For the time left (paused time left out). */
  started: number;
  updated: number;
  pausedFor: number;
  paused: boolean;
  stopping: boolean;
  pause: Control<(paused: boolean) => void>;
  stop: Control<() => void>;
  open?: { label: string; go: () => void };
  backendId?: string;
}

export interface JobHandle {
  readonly id: string;
  update(patch: Partial<Pick<RunningJob, "done" | "total" | "detail" | "items">>): void;
  finish(): void;
}

export const useJobs = create<{ jobs: RunningJob[] }>(() => ({ jobs: [] }));

let next = 0;

export function startJob(init: JobInit): JobHandle {
  const id = `job-${++next}`;
  const now = Date.now();
  const patch = (p: Partial<RunningJob>) => useJobs.setState((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...p } : j)) }));
  const get = () => useJobs.getState().jobs.find((j) => j.id === id);
  let pausedAt = 0;
  // Pressing Pause or Stop shows at once, whatever the job does with it.
  const pause = can(init.pause)
    ? (on: boolean) => {
        const j = get();
        if (!j || j.paused === on || j.stopping) return;
        if (on) pausedAt = Date.now();
        patch({ paused: on, ...(on ? {} : { pausedFor: j.pausedFor + (Date.now() - pausedAt) }) });
        (init.pause as (p: boolean) => void)(on);
      }
    : init.pause;
  const stop = can(init.stop)
    ? () => {
        const j = get();
        if (!j || j.stopping) return;
        patch({ stopping: true, paused: false });
        (init.stop as () => void)();
      }
    : init.stop;
  const unknown = typeof init.total === "object" ? init.total.unknown : undefined;
  const job: RunningJob = {
    id,
    title: init.title,
    source: init.source,
    done: 0,
    total: typeof init.total === "number" ? init.total : 0,
    unknown,
    bytes: init.bytes,
    percent: init.percent,
    items: [],
    started: now,
    updated: now,
    pausedFor: 0,
    paused: false,
    stopping: false,
    pause,
    stop,
    open: init.open,
    backendId: init.backendId,
  };
  useJobs.setState((s) => ({ jobs: [...s.jobs, job] }));
  // Progress can come many times a second: drawn at most every 150 ms (and always at the end).
  let pending: Partial<RunningJob> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    if (pending) patch({ ...pending, updated: Date.now() });
    pending = null;
  };
  return {
    id,
    update(p) {
      pending = { ...(pending ?? {}), ...p };
      if (p.total != null && p.done != null && p.done >= p.total) return flush();
      timer ??= setTimeout(flush, 150);
    },
    finish() {
      if (timer) clearTimeout(timer);
      useJobs.setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
    },
  };
}

/** Holds a job between its steps while paused, and ends it at the next step once stopped. */
export class Gate {
  private paused = false;
  stopped = false;
  private waiting: (() => void)[] = [];
  pause(on: boolean) {
    this.paused = on;
    if (!on) this.wake();
  }
  stop() {
    this.stopped = true;
    this.wake();
  }
  private wake() {
    const w = this.waiting;
    this.waiting = [];
    w.forEach((f) => f());
  }
  /** Before a step: waits while paused; false once stopped. */
  async pass(): Promise<boolean> {
    while (this.paused && !this.stopped) await new Promise<void>((r) => this.waiting.push(r));
    return !this.stopped;
  }
}

/** A job done step by step in the app: Pause holds it before the next step, Stop ends it there. */
export function steppedJob(init: Omit<JobInit, "pause" | "stop"> & { pause?: { cannot: string }; onPause?: (paused: boolean) => void; onStop?: () => void }): { job: JobHandle; gate: Gate } {
  const gate = new Gate();
  const job = startJob({
    ...init,
    pause:
      init.pause ??
      ((on) => {
        gate.pause(on);
        init.onPause?.(on);
      }),
    stop: () => {
      gate.stop();
      init.onStop?.();
    },
  });
  return { job, gate };
}

/**
 * A job one backend command runs: give it `job: id`, and Activity's Pause and Stop reach it there
 * (the command waits or stops at its next step, see jobctl.rs). Stop can be swapped for the
 * command's own (a download's, which also cleans up).
 */
export function backendJob(init: Omit<JobInit, "pause" | "stop"> & { stop?: JobInit["stop"]; pause?: { cannot: string } }): { job: JobHandle; id: string } {
  const id = `backend-${Date.now()}-${++next}`;
  const job = startJob({
    ...init,
    backendId: id,
    pause: init.pause ?? ((on) => void invoke("job_pause", { id, on }).catch(() => {})),
    stop: init.stop ?? (() => stopBackend(id, job.id)),
  });
  return { job, id };
}

/** Why a job whose work is a child process (ffmpeg, the engine) can't pause on Windows, which has no way to hold one. */
export const CHILD_PAUSE_REASON = "Pausing can't hold ffmpeg or the engine on Windows: Stop ends it.";

/** Spread into a `backendJob` that runs a child process: says so where Pause can't hold it. */
export function childPause(windows: boolean = IS_WINDOWS): { pause?: { cannot: string } } {
  return windows ? { pause: { cannot: CHILD_PAUSE_REASON } } : {};
}

/** The text a backend command ends with when the reader pressed Stop in Activity. */
export function wasStopped(e: unknown): boolean {
  return String(e).replace(/^Error: /, "").trim() === "stopped";
}

/** What to tell when a stop cut a batch short: "Stopped: 12 of 40 moved". */
export const stoppedLine = (done: number, total: number, verb: string) => `Stopped: ${done.toLocaleString("en-GB")} of ${total.toLocaleString("en-GB")} ${verb}`;

/** Asks a backend job to stop; if that fails, its row goes back to running and says so. */
function stopBackend(id: string, row: string) {
  invoke("job_stop", { id }).catch(() => {
    useJobs.setState((s) => ({ jobs: s.jobs.map((j) => (j.id === row ? { ...j, stopping: false, detail: "It could not be stopped." } : j)) }));
  });
}

/** Backend jobs taken over from a list, by their id there, with the row each shows in. */
const adopted = new Map<string, JobHandle>();
let watching: ReturnType<typeof setTimeout> | null = null;

/**
 * At start: backend jobs the page doesn't know (it was reloaded while they ran or sat paused) get a
 * row of their own, with Pause and Stop wired to them and a size they can't tell. A row ends when a
 * later look no longer lists its job; the list is looked at every few seconds only while some
 * adopted job exists. A backend without the command has nothing to adopt.
 */
export async function adoptBackendJobs(): Promise<void> {
  let listed: { id: string; title: string; source: string; paused: boolean }[];
  try {
    listed = await api.jobList();
  } catch {
    return;
  }
  // Answered with nothing (a mock, a backend that doesn't know the command): nothing to adopt.
  if (!Array.isArray(listed)) return;
  const live = new Set(listed.map((j) => j.id));
  for (const [id, handle] of adopted) {
    if (live.has(id)) continue;
    handle.finish();
    adopted.delete(id);
  }
  // Ones this page started itself are known by their id already.
  const known = new Set(useJobs.getState().jobs.map((j) => j.backendId).filter(Boolean));
  for (const j of listed) {
    if (adopted.has(j.id) || known.has(j.id)) continue;
    const handle: JobHandle = startJob({
      title: j.title,
      source: j.source,
      total: { unknown: "Taken over after the page reloaded; it can't tell how far it is." },
      backendId: j.id,
      pause: (on) => void invoke("job_pause", { id: j.id, on }).catch(() => {}),
      stop: () => stopBackend(j.id, handle.id),
    });
    if (j.paused) useJobs.setState((s) => ({ jobs: s.jobs.map((r) => (r.id === handle.id ? { ...r, paused: true } : r)) }));
    adopted.set(j.id, handle);
  }
  if (watching) clearTimeout(watching);
  watching = adopted.size ? setTimeout(() => ((watching = null), void adoptBackendJobs()), 4000) : null;
}

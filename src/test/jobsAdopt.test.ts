import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ list: [] as { id: string; title: string; source: string; paused: boolean }[], fail: false, stopFails: false, invoked: [] as [string, unknown][] }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.invoked.push([cmd, args]);
    if (cmd === "job_list") {
      if (calls.fail) throw new Error("unknown command");
      return calls.list;
    }
    if (cmd === "job_stop" && calls.stopFails) throw new Error("no such job");
    return null;
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const { adoptBackendJobs, backendJob, useJobs } = await import("../lib/jobs");
const { overall } = await import("../lib/activity");

afterEach(() => {
  vi.useRealTimers();
  calls.list = [];
  calls.fail = false;
  calls.stopFails = false;
  calls.invoked.length = 0;
  useJobs.setState({ jobs: [] });
});

describe("backend jobs the page lost track of", () => {
  it("get a row with pause and stop, and lose it when the backend no longer lists them", async () => {
    vi.useFakeTimers();
    calls.list = [{ id: "backend-9", title: "Backing up", source: "Backup", paused: true }];
    await adoptBackendJobs();
    const [row] = useJobs.getState().jobs;
    expect(row).toMatchObject({ title: "Backing up", source: "Backup", paused: true, unknown: expect.any(String) });
    (row.pause as (p: boolean) => void)(false);
    expect(calls.invoked).toContainEqual(["job_pause", { id: "backend-9", on: false }]);
    // Asked again later, it is adopted once only; once gone from the list, its row goes.
    await adoptBackendJobs();
    expect(useJobs.getState().jobs).toHaveLength(1);
    calls.list = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(useJobs.getState().jobs).toHaveLength(0);
  });

  it("leaves alone the jobs this page started, and a backend without the command", async () => {
    const { id } = backendJob({ title: "Mine", source: "Vault", total: 1 });
    calls.list = [{ id, title: "Mine", source: "Vault", paused: false }];
    await adoptBackendJobs();
    expect(useJobs.getState().jobs).toHaveLength(1);
    calls.fail = true;
    await expect(adoptBackendJobs()).resolves.toBeUndefined();
  });

  it("a stop the backend refuses puts the row back to running and says so", async () => {
    calls.stopFails = true;
    const { job } = backendJob({ title: "Mine", source: "Vault", total: 1 });
    const row = () => useJobs.getState().jobs.find((j) => j.id === job.id)!;
    (row().stop as () => void)();
    expect(row().stopping).toBe(true);
    await vi.waitFor(() => expect(row().stopping).toBe(false));
    expect(row().detail).toMatch(/could not be stopped/);
  });
});

describe("Activity's ring", () => {
  const j = (done: number, total: number, bytes = false) => ({ done, total, bytes }) as never;
  it("averages each job's own share, so bytes and files are not added together", () => {
    expect(overall([j(50, 100, true), j(1, 2)])).toBeCloseTo(0.5);
    expect(overall([j(1_000_000, 2_000_000, true), j(9, 10)])).toBeCloseTo(0.7);
  });
  it("counts a job of unknown size as running, and is null when none knows its size", () => {
    expect(overall([j(1, 1), j(0, 0)])).toBeCloseTo(0.5);
    expect(overall([j(0, 0)])).toBeNull();
  });
});

import { afterEach, expect, it, vi } from "vitest";
import { JobManager, type JobSpec } from "../src/codex/job-manager.js";
import { CodexMcpError } from "../src/codex/errors.js";

const config = { maxConcurrentJobs: 1, jobTtlMs: 60000 };
const result = {
  runResult: { sessionId: null, reply: "ok", reasoning: [], exitCode: 0, durationMs: 1 },
  sandbox: "read-only" as const, codexVersion: null, includeReasoning: false,
};
const spec: JobSpec = { tool: "codex_exec", sandbox: "workspace-write", cwd: ".", run: async () => result };
afterEach(() => { vi.useRealTimers(); });

it("locks synchronously in session, normalized workspace, capacity order until cleanup settles", async () => {
  const jobs = new JobManager(config);
  const cleanup = Promise.withResolvers<void>();
  const id = jobs.submit({ ...spec, sessionId: "s", run: async () => {
    await cleanup.promise;
    return result;
  } });
  await Promise.resolve();
  const cancelled = jobs.cancel(id);
  expect(() => jobs.submit({ ...spec, sessionId: "s" })).toThrowError(expect.objectContaining({ code: "SESSION_BUSY" }));
  expect(() => jobs.submit({ ...spec, cwd: process.cwd(), sandbox: "danger-full-access" })).toThrowError(expect.objectContaining({ code: "WORKSPACE_BUSY" }));
  expect(() => jobs.submit({ ...spec, worktree: true })).toThrowError(expect.objectContaining({ code: "BUSY" }));
  cleanup.resolve();
  expect(await cancelled).toMatchObject({ state: "cancelled" });
  const next = jobs.submit({ ...spec, sessionId: "s" });
  expect((await jobs.wait(next, 1)).state).toBe("completed");
  expect((await jobs.cancel(next)).state).toBe("completed");
});

it("expires only the wait budget, detaches cancelled observers and preserves business progress", async () => {
  vi.useFakeTimers();
  const jobs = new JobManager(config);
  const gate = Promise.withResolvers<void>();
  let ctx!: Parameters<JobSpec["run"]>[0];
  const id = jobs.submit({ ...spec, run: async context => {
    ctx = context;
    await gate.promise;
    return result;
  } });
  const observer = vi.fn();
  const waiting = jobs.wait(id, 2, { onProgress: observer });
  await vi.advanceTimersByTimeAsync(1999);
  ctx.onProgress({ progress: 1, message: "项".repeat(300) });
  ctx.onProgress({ progress: 2, message: "Codex is still running (30s elapsed)..." });
  expect(observer).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toMatchObject({ state: "running", summary: "项".repeat(256) });
  const controller = new AbortController();
  const poll = jobs.wait(id, 120, { signal: controller.signal, onProgress: observer });
  controller.abort();
  await expect(poll).rejects.toMatchObject({ code: "CANCELLED" });
  ctx.onProgress({ progress: 3, message: "done" });
  expect(observer).toHaveBeenCalledTimes(2);
  expect(ctx.signal.aborted).toBe(false);
  gate.resolve();
  expect((await jobs.wait(id, 1)).state).toBe("completed");
  vi.advanceTimersByTime(60000);
  expect(() => jobs.status(id)).toThrowError(expect.objectContaining({ code: "JOB_NOT_FOUND" }));
});

it.each([["TIMEOUT", "timed_out"], ["CODEX_EXEC_FAILED", "failed"]] as const)("keeps %s terminal", async (code, state) => {
  const jobs = new JobManager(config);
  const id = jobs.submit({ ...spec, run: async () => { throw new CodexMcpError(code, "failure"); } });
  expect((await jobs.wait(id, 1)).state).toBe(state);
  expect(await jobs.cancel(id)).toEqual(jobs.status(id));
  expect(jobs.status(id).state).toBe(state);
});

it("aborts on shutdown and waits for cleanup", async () => {
  const jobs = new JobManager(config);
  const started = Promise.withResolvers<AbortSignal>();
  const id = jobs.submit({ ...spec, run: async ({ signal }) => {
    started.resolve(signal);
    await new Promise(resolve => signal.addEventListener("abort", resolve));
    return result;
  } });
  const signal = await started.promise;
  await jobs.shutdown();
  expect(signal.aborted).toBe(true);
  expect(jobs.status(id).state).toBe("cancelled");
  expect(() => jobs.submit(spec)).toThrow();
});

it.each([[65, "ok"], [33, "界".repeat(349525)]] as const)("evicts oldest results after %i jobs", async (count, reply) => {
  const jobs = new JobManager(config);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = jobs.submit({ ...spec, run: async () => ({ ...result, runResult: { ...result.runResult, reply } }) });
    ids.push(id);
    await jobs.wait(id, 1);
  }
  expect(() => jobs.status(ids[0])).toThrowError(expect.objectContaining({ code: "JOB_NOT_FOUND" }));
  expect(jobs.status(ids[count - 1]).state).toBe("completed");
});

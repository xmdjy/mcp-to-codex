import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { JobStore, conflicts, workspaceRoot } from "./job-store.js";
import { MAX_COMPLETED_JOBS, MAX_RETAINED_RESULT_BYTES, type ServerConfig } from "../config.js";
import type { BuiltCodexCommand, SandboxMode } from "./command-builder.js";
import { CodexMcpError } from "./errors.js";
import type { RunCodexOptions, RunCodexResult } from "./runner.js";

export type JobTool = "codex_discuss" | "codex_exec" | "codex_review";
export type JobState = "running" | "completed" | "failed" | "cancelled" | "timed_out";
type Progress = NonNullable<RunCodexOptions["onProgress"]>;

export interface JobResult {
  execution?: { requestedModel?: string; modelOverride?: string; configuredModel?: string; configuredReasoningEffort?: string };
  runResult: RunCodexResult;
  sandbox: SandboxMode;
  codexVersion: string | null;
  includeReasoning: boolean;
  degradedReviewMode?: boolean;
  degradationReason?: BuiltCodexCommand["degradationReason"];
}

export interface JobSpec {
  tool: JobTool;
  sessionId?: string;
  cwd?: string;
  sandbox: SandboxMode;
  worktree?: boolean;
  addDirs?: string[];
  run(context: { signal: AbortSignal; onProgress: Progress; onSpawn: (pid: number) => void }): Promise<JobResult>;
}

type Info = {
  jobId: string; tool: JobTool; summary: string; sessionId?: string;
  startedAt: number; lastActivityAt: number; phase: string;
};
type Finished = Info & (
  | { state: "completed"; result: JobResult }
  | { state: "failed" | "cancelled" | "timed_out"; error: CodexMcpError }
);
export type JobSnapshot = (Info & { state: "running" }) | Finished;

interface ActiveJob {
  info: Info;
  roots: string[];
  persistedAt: number;
  controller: AbortController;
  waiters: Set<{ finish: (snapshot: JobSnapshot) => void; onProgress?: Progress }>;
  done: Promise<Finished>;
}

interface WaitOptions {
  signal?: AbortSignal;
  onProgress?: Progress;
}

export class JobManager {
  private readonly active = new Map<string, ActiveJob>();
  private readonly completed = new Map<string, { snapshot: Finished; bytes: number; timer: NodeJS.Timeout; expires: number }>();
  private retainedBytes = 0;
  private closing = false;

  private poll?: NodeJS.Timeout;
  private sweep?: NodeJS.Timeout;

  constructor(private readonly config: Pick<ServerConfig, "maxConcurrentJobs" | "jobTtlMs">,
    private readonly store?: JobStore) {
    if (store) {
      this.poll = setInterval(() => {
        if (!this.active.size) return;
        this.persist(() => {
          for (const row of store.cancellations()) this.active.get(String(row.id))?.controller.abort();
        });
      }, 500).unref();
      this.sweep = setInterval(() => this.persist(() => store.sweep()), 60_000).unref();
    }
  }

  private persist(write: () => void) {
    try { write(); }
    catch (err) { console.error("Job storage update failed", (err as Error).message); }
  }

  submit(spec: JobSpec): string {
    if (this.closing) throw new CodexMcpError("CANCELLED", "Server is shutting down.");
    const active = [...this.active.values()];
    const sessionId = spec.sessionId?.trim();
    if (sessionId && active.some(job => job.info.sessionId === sessionId)) {
      throw new CodexMcpError("SESSION_BUSY", "This session already has a running job.");
    }
    const roots: string[] = [];
    if (spec.sandbox !== "read-only") {
      if (!spec.cwd) throw new CodexMcpError("INVALID_CWD", "Write jobs require a working directory.");
      if (!spec.worktree) roots.push(workspaceRoot(spec.cwd));
      for (const dir of spec.addDirs ?? []) roots.push(workspaceRoot(dir));
      if (active.some(job => conflicts(roots, job.roots))) {
        throw new CodexMcpError("WORKSPACE_BUSY", "This workspace already has a running write job.");
      }
    }
    if (active.length >= this.config.maxConcurrentJobs) {
      throw new CodexMcpError("BUSY", "Concurrent job limit reached.");
    }

    const jobId = randomUUID();
    const info: Info = { jobId, tool: spec.tool, summary: "", sessionId, startedAt: Date.now(),
      lastActivityAt: Date.now(), phase: "starting" };
    this.store?.admit({ ...info, state: "running" }, roots, this.config.maxConcurrentJobs);
    // Defer user code until admission and the initial waiter registration are complete.
    const job: ActiveJob = {
      info, roots, persistedAt: 0,
      controller: new AbortController(),
      waiters: new Set(),
      done: Promise.resolve().then(() => this.execute(job, spec)),
    };
    this.active.set(jobId, job);
    return jobId;
  }

  private async execute(job: ActiveJob, spec: JobSpec): Promise<Finished> {
    const { info, controller: { signal } } = job;
    const onProgress: Progress = event => {
      if (!this.active.has(info.jobId)) return;
      if (event.message && !event.message.startsWith("Codex is still running")) {
        info.lastActivityAt = Date.now();
        info.phase = event.phase ?? "executing";
        const newSession = event.sessionId && info.sessionId !== event.sessionId;
        if (event.sessionId) info.sessionId = event.sessionId;
        info.summary = Array.from(event.message.slice(0, 512)).slice(0, 256).join("");
        if (newSession || info.lastActivityAt - job.persistedAt >= 1000) {
          job.persistedAt = info.lastActivityAt;
          this.persist(() => this.store?.update({ ...info, state: "running" }));
        }
      }
      for (const waiter of job.waiters) waiter.onProgress?.(event);
    };
    let snapshot: Finished;
    try {
      signal.throwIfAborted();
      const result = await spec.run({ signal, onProgress,
        onSpawn: pid => this.persist(() => this.store?.childStarted(info.jobId, pid)),
      });
      signal.throwIfAborted();
      snapshot = { ...info, state: "completed", result };
    } catch (err) {
      let error = err instanceof CodexMcpError ? err :
        new CodexMcpError("CODEX_EXEC_FAILED", err instanceof Error ? err.message : String(err));
      if (signal.aborted && error.code !== "CANCELLED") {
        error = new CodexMcpError("CANCELLED", "Job cancelled.", error.details);
      }
      const state = (error.code === "TIMEOUT" || error.code === "IDLE_TIMEOUT") ? "timed_out" : error.code === "CANCELLED" ? "cancelled" : "failed";
      snapshot = { ...info, state, error };
    }
    snapshot.phase = snapshot.state;
    snapshot.lastActivityAt = Date.now();
    if (snapshot.state === "completed") snapshot.sessionId = snapshot.result.runResult.sessionId ?? info.sessionId;
    this.persist(() => this.store?.finish(snapshot));
    this.active.delete(info.jobId);
    this.retain(snapshot);
    for (const waiter of job.waiters) waiter.finish(snapshot);
    return snapshot;
  }

  status(jobId: string): JobSnapshot {
    const job = this.active.get(jobId);
    if (job) return { ...job.info, state: "running" };
    const entry = this.completed.get(jobId);
    if (entry && Date.now() < entry.expires) return entry.snapshot;
    if (entry) this.evict(jobId);
    const saved = this.store?.get(jobId);
    if (saved) return saved;
    throw new CodexMcpError("JOB_NOT_FOUND", "Job not found or expired.");
  }

  async wait(jobId: string, waitSec: number, options: WaitOptions = {}): Promise<JobSnapshot> {
    const job = this.active.get(jobId);
    if (waitSec === 0) return this.status(jobId);
    if (!job) {
      const until = Date.now() + waitSec * 1000;
      let saved = this.status(jobId);
      while (saved.state === "running" && Date.now() < until) {
        try { await delay(Math.min(500, until - Date.now()), undefined, { signal: options.signal }); }
        catch { throw new CodexMcpError("CANCELLED", "Wait cancelled."); }
        saved = this.status(jobId);
      }
      return saved;
    }
    const { signal, onProgress } = options;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        job.waiters.delete(waiter);
      };
      const abort = () => {
        cleanup();
        reject(new CodexMcpError("CANCELLED", "Wait cancelled."));
      };
      const waiter = {
        onProgress,
        finish(snapshot: JobSnapshot) {
          cleanup();
          resolve(snapshot);
        },
      };
      const timer = setTimeout(() => waiter.finish({ ...job.info, state: "running" }), waitSec * 1000);
      job.waiters.add(waiter);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async cancel(jobId: string): Promise<JobSnapshot> {
    const job = this.active.get(jobId);
    if (!job) {
      const current = this.status(jobId);
      if (current.state !== "running") return current;
      if (current.phase === "owner_lost") {
        throw new CodexMcpError("INTERRUPTED", current.summary, { sessionId: current.sessionId });
      }
      this.store?.cancel(jobId);
      return this.wait(jobId, 5);
    }
    job.controller.abort();
    return job.done;
  }

  async drain(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.active.values()].map(job => job.done));
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const jobs = [...this.active.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map(job => job.done));
    clearInterval(this.poll);
    clearInterval(this.sweep);
  }

  private retain(snapshot: Finished): void {
    const { jobId } = snapshot;
    const bytes = Buffer.byteLength(JSON.stringify(snapshot, (_key, value) =>
      value instanceof CodexMcpError ? { ...value, message: value.message } : value));
    const expires = Date.now() + this.config.jobTtlMs;
    const timer = setTimeout(() => this.evict(jobId), this.config.jobTtlMs).unref();
    this.completed.set(jobId, { snapshot, bytes, timer, expires });
    this.retainedBytes += bytes;
    for (const id of this.completed.keys()) {
      if (this.completed.size <= MAX_COMPLETED_JOBS && this.retainedBytes <= MAX_RETAINED_RESULT_BYTES) break;
      this.evict(id);
    }
  }

  private evict(jobId: string): void {
    const entry = this.completed.get(jobId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.retainedBytes -= entry.bytes;
    this.completed.delete(jobId);
  }
}

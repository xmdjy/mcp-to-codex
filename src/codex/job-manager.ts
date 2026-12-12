import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { MAX_COMPLETED_JOBS, MAX_RETAINED_RESULT_BYTES, type ServerConfig } from "../config.js";
import type { BuiltCodexCommand, SandboxMode } from "./command-builder.js";
import { CodexMcpError } from "./errors.js";
import type { RunCodexOptions, RunCodexResult } from "./runner.js";

export type JobTool = "codex_discuss" | "codex_exec" | "codex_review";
export type JobState = "running" | "completed" | "failed" | "cancelled" | "timed_out";
type Progress = NonNullable<RunCodexOptions["onProgress"]>;

export interface JobResult {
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
  run(context: { signal: AbortSignal; onProgress: Progress }): Promise<JobResult>;
}

type Info = { jobId: string; tool: JobTool; summary: string };
type Finished = Info & (
  | { state: "completed"; result: JobResult }
  | { state: "failed" | "cancelled" | "timed_out"; error: CodexMcpError }
);
export type JobSnapshot = (Info & { state: "running" }) | Finished;

interface ActiveJob {
  info: Info;
  sessionId?: string;
  workspace?: string;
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

  constructor(private readonly config: Pick<ServerConfig, "maxConcurrentJobs" | "jobTtlMs">) {}

  submit(spec: JobSpec): string {
    if (this.closing) throw new CodexMcpError("CANCELLED", "Server is shutting down.");
    const active = [...this.active.values()];
    const sessionId = spec.sessionId?.trim();
    if (sessionId && active.some(job => job.sessionId === sessionId)) {
      throw new CodexMcpError("SESSION_BUSY", "This session already has a running job.");
    }
    let workspace: string | undefined;
    if (spec.sandbox !== "read-only" && !spec.worktree) {
      if (!spec.cwd) throw new CodexMcpError("INVALID_CWD", "Write jobs require a working directory.");
      workspace = realpathSync.native(spec.cwd);
      if (active.some(job => job.workspace === workspace)) {
        throw new CodexMcpError("WORKSPACE_BUSY", "This workspace already has a running write job.");
      }
    }
    if (active.length >= this.config.maxConcurrentJobs) {
      throw new CodexMcpError("BUSY", "Concurrent job limit reached.");
    }

    const jobId = randomUUID();
    // Defer user code until admission and the initial waiter registration are complete.
    const job: ActiveJob = {
      info: { jobId, tool: spec.tool, summary: "" },
      sessionId,
      workspace,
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
        info.summary = Array.from(event.message.slice(0, 512)).slice(0, 256).join("");
      }
      for (const waiter of job.waiters) waiter.onProgress?.(event);
    };
    let snapshot: Finished;
    try {
      signal.throwIfAborted();
      const result = await spec.run({ signal, onProgress });
      signal.throwIfAborted();
      snapshot = { ...info, state: "completed", result };
    } catch (err) {
      let error = err instanceof CodexMcpError ? err :
        new CodexMcpError("CODEX_EXEC_FAILED", err instanceof Error ? err.message : String(err));
      if (signal.aborted && error.code !== "CANCELLED") {
        error = new CodexMcpError("CANCELLED", "Job cancelled.", error.details);
      }
      const state = error.code === "TIMEOUT" ? "timed_out" : error.code === "CANCELLED" ? "cancelled" : "failed";
      snapshot = { ...info, state, error };
    }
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
    throw new CodexMcpError("JOB_NOT_FOUND", "Job not found or expired.");
  }

  async wait(jobId: string, waitSec: number, options: WaitOptions = {}): Promise<JobSnapshot> {
    const job = this.active.get(jobId);
    if (!job || waitSec === 0) return this.status(jobId);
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
    if (!job) return this.status(jobId);
    job.controller.abort();
    return job.done;
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const jobs = [...this.active.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map(job => job.done));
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

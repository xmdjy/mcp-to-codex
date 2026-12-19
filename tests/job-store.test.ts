import { expect, it, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { JobStore } from "../src/codex/job-store.js";
import { JobManager, type JobSpec } from "../src/codex/job-manager.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  const stores: JobStore[] = [];
  const managers: JobManager[] = [];
  const open = (scope = "a") => {
    const store = new JobStore(dir, 60000, scope);
    stores.push(store);
    const jobs = new JobManager({ maxConcurrentJobs: 3, jobTtlMs: 60000 }, store);
    managers.push(jobs);
    return jobs;
  };
  onTestFinished(async () => {
    for (const m of managers) await m.shutdown();
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, open };
}

const result = {
  runResult: { sessionId: "session", reply: "saved", reasoning: [], exitCode: 0, durationMs: 1 },
  sandbox: "workspace-write" as const, codexVersion: null, includeReasoning: false,
};
const spec: JobSpec = { tool: "codex_exec", sandbox: "workspace-write", cwd: ".", run: async () => result };

it("locks repository subdirectories and live sessions across processes and restores completed results", async () => {
  const { open } = fixture();
  const owner = open(), peer = open();
  const gate = Promise.withResolvers<void>();
  const id = owner.submit({ ...spec, run: async ({ onProgress }) => {
    onProgress({ progress: 1, message: "Started", sessionId: "session", phase: "thread.started" });
    await gate.promise;
    return result;
  } });
  await Promise.resolve();
  try {
    expect(peer.status(id)).toMatchObject({ state: "running", sessionId: "session", phase: "thread.started" });
    expect(() => peer.submit({ ...spec, cwd: "src" })).toThrow(/workspace/);
    expect(() => peer.submit({ ...spec, worktree: true, addDirs: ["tests"] })).toThrow(/workspace/);
    expect(() => peer.submit({ ...spec, sessionId: "session" })).toThrow(/Session/);
  } finally { gate.resolve(); }
  await owner.drain();
  expect(open().status(id)).toMatchObject({ state: "completed", result });
  expect(() => open("other").status(id)).toThrow(/not found/);
});

it("reconnects to a running job for cancellation and restores typed errors", async () => {
  const { open } = fixture();
  const owner = open(), peer = open();
  const id = owner.submit({ ...spec, run: async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener("abort", resolve));
    return result;
  } });
  expect(await peer.cancel(id)).toMatchObject({ state: "cancelled", error: { code: "CANCELLED" } });
  expect(open().status(id)).toMatchObject({ state: "cancelled", error: { message: "Job cancelled." } });
});

it("reports lost owners as interrupted, without starting a replacement turn", async () => {
  const { open, dir } = fixture();
  const owner = open();
  const id = owner.submit({ ...spec, sessionId: "s" });
  const db = new DatabaseSync(join(dir, "jobs.sqlite"));
  db.prepare("UPDATE jobs SET pid=? WHERE id=?").run(2147483647, id);
  const peer = open();
  expect(peer.status(id)).toMatchObject({ state: "failed", error: { code: "INTERRUPTED", details: { sessionId: "s" } } });
  db.prepare("UPDATE jobs SET expires=0 WHERE id=?").run(id);
  db.close();
  expect(() => peer.status(id)).toThrow(/not found/);
  await owner.drain();
});

it("keeps the workspace reserved while a detached CLI survives its owner", async () => {
  const { open, dir } = fixture();
  const owner = open(), peer = open();
  const gate = Promise.withResolvers<void>();
  const id = owner.submit({ ...spec, run: async ({ onSpawn }) => {
    onSpawn(process.pid);
    await gate.promise;
    return result;
  } });
  await Promise.resolve();
  const db = new DatabaseSync(join(dir, "jobs.sqlite"));
  try {
    db.prepare("UPDATE jobs SET pid=? WHERE id=?").run(2147483647, id);
    expect(peer.status(id)).toMatchObject({ state: "running", phase: "owner_lost" });
    expect(() => peer.submit(spec)).toThrow(/workspace/);
    await expect(peer.cancel(id)).rejects.toMatchObject({ code: "INTERRUPTED" });
    db.prepare("DELETE FROM children WHERE id=?").run(id);
    expect(peer.status(id)).toMatchObject({ state: "failed", phase: "interrupted" });
  } finally { db.close(); gate.resolve(); }
  await owner.drain();
});

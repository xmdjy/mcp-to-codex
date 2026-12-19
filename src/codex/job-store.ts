import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_COMPLETED_JOBS, MAX_RETAINED_RESULT_BYTES } from "../config.js";
import type { JobSnapshot } from "./job-manager.js";
import { CodexMcpError } from "./errors.js";

export function workspaceRoot(directory: string) {
  const real = fs.realpathSync.native(directory);
  let current = real;
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (current === parent) return real;
    current = parent;
  }
}

export function conflicts(a: string[], b: string[]) {
  const contains = (root: string, target: string) => {
    const rel = path.relative(root, target);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  };
  return a.some(x => b.some(y => contains(x, y) || contains(y, x)));
}

function encode(snapshot: JobSnapshot) {
  return JSON.stringify(snapshot, (_, value) => value instanceof CodexMcpError
    ? { ...value, message: value.message } : value);
}

function decode(raw: string): JobSnapshot {
  const snapshot: JobSnapshot = JSON.parse(raw);
  if ("error" in snapshot) {
    const { code, message, details } = snapshot.error;
    snapshot.error = new CodexMcpError(code, message, details);
  }
  return snapshot;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// SQLite serializes admission across stdio processes. No prompts or launch arguments are stored.
export class JobStore {
  private readonly db: DatabaseSync;
  constructor(directory: string, private readonly ttl: number, private readonly scope = "default") {
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("Invalid job directory");
    if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
    const file = path.join(directory, "jobs.sqlite");
    if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error("Invalid job database");
    this.db = new DatabaseSync(file);
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=1500;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, pid INTEGER, session TEXT,
        roots TEXT, snapshot TEXT NOT NULL, expires INTEGER, cancel INTEGER DEFAULT 0
      );
    `);
    this.db.exec("CREATE TABLE IF NOT EXISTS children(id TEXT PRIMARY KEY, pid INTEGER NOT NULL)");
    this.prune();
  }

  childStarted(id: string, pid: number) {
    this.db.prepare("INSERT OR REPLACE INTO children(id, pid) VALUES(?,?)").run(id, pid);
  }

  private prune() {
    this.db.exec("DELETE FROM children WHERE id NOT IN (SELECT id FROM jobs WHERE pid IS NOT NULL)");
    this.db.prepare("DELETE FROM jobs WHERE expires <= ?").run(Date.now());
    this.db.prepare(`DELETE FROM jobs WHERE id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER w AS n, sum(length(CAST(snapshot AS BLOB))) OVER w AS bytes
        FROM jobs WHERE pid IS NULL WINDOW w AS (ORDER BY expires DESC, rowid DESC)
      ) WHERE n > ? OR bytes > ?
    )`).run(MAX_COMPLETED_JOBS, MAX_RETAINED_RESULT_BYTES);
  }

  private recover() {
    for (const row of this.db.prepare("SELECT jobs.pid,snapshot,children.pid AS child FROM jobs LEFT JOIN children USING(id) WHERE jobs.pid IS NOT NULL").all()) {
      if (alive(Number(row.pid))) continue;
      const info = decode(String(row.snapshot));
      if (info.state !== "running") continue;
      // Detached CLI processes may outlive stdio. Never signal an unverified PID.
      if (row.child && alive(Number(row.child))) {
        if (info.phase !== "owner_lost") {
          info.phase = "owner_lost";
          info.summary = "MCP exited while the CLI is still alive. Workspace remains locked until it exits.";
          this.db.prepare("UPDATE jobs SET snapshot=? WHERE id=? AND pid IS NOT NULL").run(encode(info), info.jobId);
        }
        continue;
      }
      this.finish({ ...info, state: "failed", phase: "interrupted", error: new CodexMcpError("INTERRUPTED",
        "MCP process exited. Check the workspace before resuming. No task was replayed.",
        { sessionId: info.sessionId }) });
    }
  }

  admit(snapshot: JobSnapshot, roots: string[], limit: number) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.recover();
      const rows = this.db.prepare("SELECT roots,session FROM jobs WHERE pid IS NOT NULL").all();
      if (snapshot.sessionId && rows.some(row => row.session === snapshot.sessionId))
        throw new CodexMcpError("SESSION_BUSY", "Session is active in another process.");
      if (rows.some(row => conflicts(roots, JSON.parse(String(row.roots)))))
        throw new CodexMcpError("WORKSPACE_BUSY", "Another process is writing to this workspace.");
      if (rows.length >= limit) throw new CodexMcpError("BUSY", "Concurrent job limit reached.");
      this.db.prepare("INSERT INTO jobs(id,scope,pid,session,roots,snapshot) VALUES(?,?,?,?,?,?)")
        .run(snapshot.jobId, this.scope, process.pid, snapshot.sessionId ?? null, JSON.stringify(roots), encode(snapshot));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  update(snapshot: JobSnapshot) {
    this.db.prepare("UPDATE jobs SET snapshot=?,session=? WHERE id=? AND pid=?")
      .run(encode(snapshot), snapshot.sessionId ?? null, snapshot.jobId, process.pid);
  }

  finish(snapshot: JobSnapshot) {
    this.db.prepare("UPDATE jobs SET pid=NULL,roots=NULL,session=NULL,snapshot=?,expires=? WHERE id=? AND pid IS NOT NULL")
      .run(encode(snapshot), Date.now() + this.ttl, snapshot.jobId);
    this.prune();
  }

  get(id: string): JobSnapshot | undefined {
    this.recover();
    const row = this.db.prepare("SELECT snapshot FROM jobs WHERE id=? AND scope=? AND (expires IS NULL OR expires>?)")
      .get(id, this.scope, Date.now());
    return row ? decode(String(row.snapshot)) : undefined;
  }

  cancel(id: string) {
    this.db.prepare("UPDATE jobs SET cancel=1 WHERE id=? AND scope=? AND pid IS NOT NULL").run(id, this.scope);
  }

  cancellations() {
    return this.db.prepare("SELECT id FROM jobs WHERE pid=? AND cancel=1").all(process.pid);
  }

  sweep() { this.recover(); this.prune(); }
  close() { this.db.close(); }
}

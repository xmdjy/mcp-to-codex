import fs from "node:fs";
import path from "node:path";

export type ReasoningEffort = string;
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface ServerConfig {
  codexBin: string;
  allowedRoots?: string[];
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultTimeoutSec: number;
  idleTimeoutSec?: number;
  allowDangerFullAccess: boolean;
  maxConcurrentJobs: number;
  defaultWaitSec: number;
  jobTtlMs: number;
  heartbeatMs: number;
  logLevel: LogLevel;
}

export const REASONING_EFFORT_PATTERN = /^[a-zA-Z0-9_-]+$/;
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

export const MAX_COMPLETED_JOBS = 64;
export const MAX_RETAINED_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_PROMPT_BYTES = 1024 * 1024;
export const MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_REPLY_BYTES = 1024 * 1024;
export const MAX_REASONING_BYTES = 128 * 1024;
export const MAX_STDERR_BYTES = 16 * 1024;
export const MAX_DIAGNOSTIC_BYTES = 32 * 1024;
export const KILL_GRACE_MS = 3000;
export const EXIT_DRAIN_MS = 500;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  function integer(key: string, fallback: number, min: number, max: number): number {
    const raw = env[key];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }

  const allowedRoots = env.CODEX_MCP_ALLOWED_ROOTS?.split(path.delimiter).map(entry => {
    const root = entry.trim();
    try {
      if (root) {
        const real = fs.realpathSync(root);
        if (fs.statSync(real).isDirectory()) return real;
      }
    } catch {
      // Report all invalid entries with the configuration key below.
    }
    throw new Error(`CODEX_MCP_ALLOWED_ROOTS requires existing, non-empty directories. Invalid entry: "${entry}"`);
  });

  const danger = env.CODEX_MCP_ALLOW_DANGER_FULL_ACCESS;
  if (danger !== undefined && danger !== "true" && danger !== "false") {
    throw new Error("CODEX_MCP_ALLOW_DANGER_FULL_ACCESS must be true or false.");
  }

  const effortRaw = env.CODEX_MCP_DEFAULT_REASONING_EFFORT?.trim();
  const logRaw = env.CODEX_MCP_LOG_LEVEL?.trim() as LogLevel | undefined;

  return {
    allowedRoots,
    codexBin: env.CODEX_BIN?.trim() || "codex",
    defaultModel: env.CODEX_MCP_DEFAULT_MODEL?.trim() || undefined,
    defaultReasoningEffort:
      effortRaw && REASONING_EFFORT_PATTERN.test(effortRaw) ? effortRaw : undefined,
    idleTimeoutSec: integer("CODEX_MCP_IDLE_TIMEOUT_SEC", 0, 0, 1800) || undefined,
    defaultTimeoutSec: integer("CODEX_MCP_TIMEOUT_SEC", 1800, 10, 1800),
    allowDangerFullAccess: danger === "true",
    maxConcurrentJobs: integer("CODEX_MCP_MAX_CONCURRENT_JOBS", 4, 1, 32),
    defaultWaitSec: integer("CODEX_MCP_DEFAULT_WAIT_SEC", 30, 0, 120),
    jobTtlMs: integer("CODEX_MCP_JOB_TTL_MS", 1800000, 60000, 86400000),
    heartbeatMs: integer("CODEX_MCP_HEARTBEAT_MS", 15000, 1, Number.MAX_SAFE_INTEGER),
    logLevel: logRaw && VALID_LOG_LEVELS.has(logRaw) ? logRaw : "info",
  };
}

export type ReasoningEffort = string;
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface ServerConfig {
  codexBin: string;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultTimeoutSec: number;
  heartbeatMs: number;
  logLevel: LogLevel;
}

export const REASONING_EFFORT_PATTERN = /^[a-zA-Z0-9_-]+$/;
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const effortRaw = env.CODEX_MCP_DEFAULT_REASONING_EFFORT?.trim();
  const logRaw = env.CODEX_MCP_LOG_LEVEL?.trim() as LogLevel | undefined;

  return {
    codexBin: env.CODEX_BIN?.trim() || "codex",
    defaultModel: env.CODEX_MCP_DEFAULT_MODEL?.trim() || undefined,
    defaultReasoningEffort:
      effortRaw && REASONING_EFFORT_PATTERN.test(effortRaw) ? effortRaw : undefined,
    defaultTimeoutSec: parsePositiveInt(env.CODEX_MCP_TIMEOUT_SEC, 300),
    heartbeatMs: parsePositiveInt(env.CODEX_MCP_HEARTBEAT_MS, 15000),
    logLevel: logRaw && VALID_LOG_LEVELS.has(logRaw) ? logRaw : "info",
  };
}

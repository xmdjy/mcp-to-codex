import type { LogLevel } from "../config.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(
  level: LogLevel = "info",
  stream: NodeJS.WritableStream = process.stderr,
): Logger {
  const threshold = LEVEL_RANK[level];

  const write = (
    entryLevel: LogLevel,
    message: string,
    meta?: Record<string, unknown>,
  ): void => {
    if (LEVEL_RANK[entryLevel] < threshold) return;
    const ts = new Date().toISOString();
    const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
    stream.write(`${ts} [${entryLevel.toUpperCase()}] ${message}${suffix}\n`);
  };

  return {
    debug: (m, meta) => write("debug", m, meta),
    info: (m, meta) => write("info", m, meta),
    warn: (m, meta) => write("warn", m, meta),
    error: (m, meta) => write("error", m, meta),
  };
}

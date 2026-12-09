import { spawn } from "cross-spawn";
import fs from "node:fs";
import type { Logger } from "../utils/logger.js";
import { CodexMcpError } from "./errors.js";
import { CodexJsonlParser } from "./jsonl-parser.js";

export interface RunCodexOptions {
  codexBin: string;
  args: string[];
  cwd: string;
  stdinPrompt?: string;
  outputLastMessageFile?: string;
  timeoutSec: number;
  heartbeatMs: number;
  signal?: AbortSignal;
  onProgress?: (info: { progress: number; message: string }) => void;
  logger: Logger;
}

export interface RunCodexResult {
  sessionId: string | null;
  reply: string;
  reasoning: string[];
  exitCode: number;
  durationMs: number;
}

const MAX_STDERR_CHARS = 4000;
const activeRuns = new Set<Promise<unknown>>();

export async function waitForActiveRuns(maxWaitMs = 4000): Promise<void> {
  if (activeRuns.size === 0) return;
  await Promise.race([
    Promise.allSettled([...activeRuns]),
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, maxWaitMs);
      t.unref();
    }),
  ]);
}

function readAndCleanupFile(filePath?: string): string | null {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, "utf8").trim();
    return text || null;
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function runCodexCommand(
  options: RunCodexOptions,
): Promise<RunCodexResult> {
  const startedAt = Date.now();
  const parser = new CodexJsonlParser();
  let stderrBuf = "";
  let progressCounter = 0;
  let lastProgressAt = startedAt;
  let settled = false;
  let terminatedReason: "TIMEOUT" | "CANCELLED" | null = null;

  const emitProgress = (message: string): void => {
    if (!options.onProgress) return;
    progressCounter += 1;
    lastProgressAt = Date.now();
    try {
      options.onProgress({ progress: progressCounter, message });
    } catch {
      // Never fail subprocess execution because of progress callback
    }
  };

  const runPromise = new Promise<RunCodexResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      readAndCleanupFile(options.outputLastMessageFile);
      reject(new CodexMcpError("CANCELLED", "Request was cancelled before execution started."));
      return;
    }

    const child = spawn(options.codexBin, options.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    });

    let killGraceTimer: NodeJS.Timeout | undefined;
    const killProcessTree = (signal: "SIGTERM" | "SIGKILL"): void => {
      if (process.platform === "win32" && child.pid) {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          // fallback below
        });
      }
      try {
        child.kill(signal);
      } catch {
        // ignore if already exited
      }
    };

    const stopChild = (reason: "TIMEOUT" | "CANCELLED"): void => {
      if (terminatedReason) return;
      terminatedReason = reason;
      killProcessTree("SIGTERM");
      killGraceTimer = setTimeout(() => {
        killProcessTree("SIGKILL");
      }, 3000);
      killGraceTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      stopChild("TIMEOUT");
    }, options.timeoutSec * 1000);
    timeoutTimer.unref();

    const heartbeatTimer = setInterval(() => {
      if (Date.now() - lastProgressAt >= options.heartbeatMs) {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        emitProgress(`Codex is still running (${elapsedSec}s elapsed)...`);
      }
    }, Math.max(100, Math.min(options.heartbeatMs, 5000)));
    heartbeatTimer.unref();

    const onAbort = (): void => stopChild("CANCELLED");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let exitDrainTimer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      clearInterval(heartbeatTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    // Guard against EPIPE if child exits before reading stdin
    child.stdin.on("error", () => {
      // handled via child exit code
    });
    if (options.stdinPrompt !== undefined) {
      child.stdin.end(options.stdinPrompt, "utf8");
    } else {
      child.stdin.end();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const events = parser.push(chunk);
      for (const evt of events) {
        if (evt.progressMessage) emitProgress(evt.progressMessage);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < MAX_STDERR_CHARS) {
        stderrBuf += chunk.toString("utf8");
        if (stderrBuf.length > MAX_STDERR_CHARS) {
          stderrBuf = stderrBuf.slice(0, MAX_STDERR_CHARS);
        }
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      readAndCleanupFile(options.outputLastMessageFile);
      if (err.code === "ENOENT") {
        reject(
          new CodexMcpError(
            "CODEX_NOT_FOUND",
            `Codex CLI executable not found: "${options.codexBin}". Install @openai/codex or set CODEX_BIN.`,
            { codexBin: options.codexBin },
          ),
        );
        return;
      }
      reject(
        new CodexMcpError(
          "CODEX_EXEC_FAILED",
          `Failed to spawn Codex CLI: ${err.message}`,
          { codexBin: options.codexBin },
        ),
      );
    });

    const finalize = (code: number | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      parser.flush();

      const fallbackReply = readAndCleanupFile(options.outputLastMessageFile);
      const parsed = parser.getResult();
      const durationMs = Date.now() - startedAt;

      if (terminatedReason === "TIMEOUT") {
        reject(
          new CodexMcpError(
            "TIMEOUT",
            `Codex execution timed out after ${options.timeoutSec}s.`,
            { sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      if (terminatedReason === "CANCELLED") {
        reject(
          new CodexMcpError(
            "CANCELLED",
            "Codex execution was cancelled by the client.",
            { sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      const exitCode = code ?? 1;
      const reply = parsed.reply || fallbackReply || "";

      if (exitCode !== 0) {
        const errorParts = [
          parsed.errors.join("; ").trim(),
          stderrBuf.trim(),
        ].filter(Boolean);
        const stderrSummary =
          errorParts.join(" | ") ||
          parsed.rawNonJsonLines.slice(-5).join("\n") ||
          "No error output captured.";
        options.logger.warn("Codex CLI exited non-zero", { exitCode, durationMs });
        reject(
          new CodexMcpError(
            "CODEX_EXEC_FAILED",
            `Codex CLI exited with code ${exitCode}: ${stderrSummary}`,
            { exitCode, sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      if (!reply) {
        reject(
          new CodexMcpError(
            "CODEX_EXEC_FAILED",
            "Codex CLI completed with exit code 0 but produced no reply.",
            { exitCode, sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      resolve({
        sessionId: parsed.sessionId,
        reply,
        reasoning: parsed.reasoning,
        exitCode,
        durationMs,
      });
    };

    child.on("exit", (code: number | null) => {
      if (settled || !terminatedReason) return;
      exitDrainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finalize(code);
      }, 500);
      exitDrainTimer.unref();
    });

    child.on("close", (code: number | null) => {
      finalize(code);
    });
  });

  const tracked = runPromise.then(
    () => undefined,
    () => undefined,
  );
  activeRuns.add(tracked);
  void tracked.finally(() => {
    activeRuns.delete(tracked);
  });
  return runPromise;
}

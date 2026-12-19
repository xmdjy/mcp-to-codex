import { spawn } from "cross-spawn";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  EXIT_DRAIN_MS, KILL_GRACE_MS, MAX_DIAGNOSTIC_BYTES,
  MAX_PROMPT_BYTES, MAX_REPLY_BYTES, MAX_STDERR_BYTES,
} from "../config.js";
import type { Logger } from "../utils/logger.js";
import { CodexMcpError } from "./errors.js";
import { CodexJsonlParser, utf8Prefix } from "./jsonl-parser.js";

export interface RunCodexOptions {
  codexBin: string;
  args: string[];
  cwd: string;
  stdinPrompt?: string;
  plainText?: boolean;
  includeReasoning?: boolean;
  outputLastMessageFile?: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
  heartbeatMs: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onProgress?: (info: { progress: number; message: string; phase?: string; sessionId?: string }) => void;
  logger: Logger;
}

export interface RunCodexResult {
  sessionId: string | null;
  reply: string;
  reasoning: string[];
  exitCode: number;
  durationMs: number;
}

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

function readReplyFile(filePath?: string): string | null {
  if (!filePath) return null;
  const tooLarge = () => new CodexMcpError(
    "OUTPUT_LIMIT_EXCEEDED", `Output file exceeds ${MAX_REPLY_BYTES} bytes.`,
  );
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_REPLY_BYTES) throw tooLarge();
    if (!stat.isFile()) return null;

    // Bound the read even if the file grows after stat.
    const fd = fs.openSync(filePath, "r");
    try {
      const data = Buffer.allocUnsafe(MAX_REPLY_BYTES + 1);
      let size = 0;
      while (size < data.length) {
        const count = fs.readSync(fd, data, size, data.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size > MAX_REPLY_BYTES) throw tooLarge();
      const text = data.toString("utf8", 0, size);
      if (Buffer.byteLength(text) > MAX_REPLY_BYTES) throw tooLarge();
      return text.trim() || null;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CodexMcpError) throw err;
    return null;
  }
}

async function terminateWindowsTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", () => resolve());
    killer.once("close", () => resolve());
  });
}

export async function runCodexCommand(
  options: RunCodexOptions,
): Promise<RunCodexResult> {
  const startedAt = Date.now();
  const parser = new CodexJsonlParser({ plainText: options.plainText, includeReasoning: options.includeReasoning });
  const stderrDecoder = new StringDecoder("utf8");
  let stderrBytes = 0;
  let stderrBuf = "";
  let progressCounter = 0;
  let lastProgressAt = startedAt;
  let settled = false;
  let windowsCleanup: Promise<void> | undefined;
  let terminatedReason: "TIMEOUT" | "IDLE_TIMEOUT" | "CANCELLED" | null = null;

  const emitProgress = (message: string, phase?: string): void => {
    if (!options.onProgress) return;
    progressCounter += 1;
    lastProgressAt = Date.now();
    try {
      options.onProgress({ progress: progressCounter, message, phase, sessionId: parser.getSessionId() ?? undefined });
    } catch {
      // Never fail subprocess execution because of progress callback
    }
  };

  const runPromise = new Promise<RunCodexResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CodexMcpError("CANCELLED", "Request was cancelled before execution started."));
      return;
    }

    if (options.stdinPrompt && Buffer.byteLength(options.stdinPrompt) > MAX_PROMPT_BYTES) {
      reject(new CodexMcpError("OUTPUT_LIMIT_EXCEEDED", `Prompt exceeds ${MAX_PROMPT_BYTES} bytes.`));
      return;
    }

    const child = spawn(options.codexBin, options.args, {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    });

    if (child.pid) options.onSpawn?.(child.pid);

    let killGraceTimer: NodeJS.Timeout | undefined;
    const signalGroup = (signal: "SIGTERM" | "SIGKILL"): void => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group may have exited between signals.
      }
    };

    const stopChild = (reason: "TIMEOUT" | "IDLE_TIMEOUT" | "CANCELLED"): void => {
      if (terminatedReason || settled) return;
      terminatedReason = reason;
      if (process.platform === "win32") {
        if (!child.pid) return;
        windowsCleanup = terminateWindowsTree(child.pid).then(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        });
        return;
      }
      signalGroup("SIGTERM");
      killGraceTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
      killGraceTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      stopChild("TIMEOUT");
    }, options.timeoutSec * 1000);
    timeoutTimer.unref();

    let idleTimer: NodeJS.Timeout | undefined;
    if (options.idleTimeoutSec) {
      idleTimer = setTimeout(() => stopChild("IDLE_TIMEOUT"), options.idleTimeoutSec * 1000).unref();
    }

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
      clearTimeout(idleTimer);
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
      idleTimer?.refresh();
      const events = parser.push(chunk);
      for (const evt of events) {
        if (evt.progressMessage) emitProgress(evt.progressMessage, evt.type);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const part = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrBytes += part.length;
      if (part.length) stderrBuf += stderrDecoder.write(part);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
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
      // The leader can exit while descendants still hold pipes or ignore SIGTERM.
      if (killGraceTimer) signalGroup("SIGKILL");
      parser.flush();

      const parsed = parser.getResult();
      const durationMs = Date.now() - startedAt;
      const exitCode = code ?? 1;
      const details = { exitCode, sessionId: parsed.sessionId, durationMs };

      if (terminatedReason) {
        const message = terminatedReason === "IDLE_TIMEOUT"
          ? `No Codex stdout activity for ${options.idleTimeoutSec}s.`
          : terminatedReason === "TIMEOUT"
          ? `Codex execution timed out after ${options.timeoutSec}s.`
          : "Codex execution was cancelled by the client.";
        reject(new CodexMcpError(terminatedReason, message, details));
        return;
      }

      const executionError = (message: string): CodexMcpError => {
        const summary = [parsed.errors.join("; "), utf8Prefix(stderrBuf, MAX_STDERR_BYTES).trim()]
          .filter(Boolean).join(" | ") ||
          parsed.rawNonJsonLines.slice(-5).join("\n") || "No error output captured.";
        const code = /model.{0,100}(not supported|not found|does not exist|unavailable)|model_not_found/i.test(summary) ? "MODEL_UNAVAILABLE"
          : /not logged in|unauthorized|invalid_api_key|refresh token expired|401 Unauthorized/i.test(summary) ? "AUTH_REQUIRED"
          : /rate limit|too many requests|usage limit|429 Too/i.test(summary) ? "RATE_LIMITED"
          : /ECONNRESET|ENOTFOUND|connection refused|error sending request|network error|stream disconnected/i.test(summary) ? "NETWORK_ERROR"
          : "CODEX_EXEC_FAILED";
        return new CodexMcpError(
          code, utf8Prefix(`${message}: ${summary}`, MAX_DIAGNOSTIC_BYTES), details,
        );
      };

      if (parsed.turnFailed) {
        reject(executionError("Codex turn failed"));
        return;
      }
      if (parsed.outputLimitExceeded) {
        reject(new CodexMcpError("OUTPUT_LIMIT_EXCEEDED", parsed.outputLimitExceeded, details));
        return;
      }
      let fileReply: string | null;
      try {
        fileReply = readReplyFile(options.outputLastMessageFile);
      } catch (err) {
        reject(err);
        return;
      }
      if (exitCode !== 0) {
        options.logger.warn("Codex CLI exited non-zero", { exitCode, durationMs });
        reject(executionError(`Codex CLI exited with code ${exitCode}`));
        return;
      }

      const reply = fileReply || parsed.reply;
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
      if (settled) return;
      exitDrainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finalize(code);
      }, EXIT_DRAIN_MS);
      exitDrainTimer.unref();
    });

    child.on("close", (code: number | null) => {
      finalize(code);
    });
  }).finally(async () => {
    try {
      await windowsCleanup;
    } finally {
      if (options.outputLastMessageFile) {
        try {
          fs.rmSync(options.outputLastMessageFile, { force: true });
        } catch {
          // Best-effort cleanup must not mask the execution result.
        }
      }
    }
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

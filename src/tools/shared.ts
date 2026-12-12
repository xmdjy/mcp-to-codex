import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { REASONING_EFFORT_PATTERN, type ServerConfig } from "../config.js";
import type { Logger } from "../utils/logger.js";
import type { CodexCapabilities } from "../codex/capabilities.js";
import type { RunCodexOptions, RunCodexResult } from "../codex/runner.js";
import type { SandboxMode } from "../codex/command-builder.js";
import { CodexMcpError } from "../codex/errors.js";

export interface ToolRuntimeDeps {
  config: ServerConfig;
  logger: Logger;
  probeCapabilities: (codexBin: string) => Promise<CodexCapabilities>;
  runCommand: (opts: RunCodexOptions) => Promise<RunCodexResult>;
}

export interface ProgressContext {
  signal?: AbortSignal;
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
  }) => Promise<void>;
  _meta?: { progressToken?: string | number };
}

export const reasoningEffortSchema = z
  .string()
  .trim()
  .regex(
    REASONING_EFFORT_PATTERN,
    "Reasoning effort must contain only letters, digits, hyphens, or underscores.",
  )
  .optional()
  .describe(
    "Reasoning effort override for Codex (e.g. minimal, low, medium, high, xhigh, max, ultra, persistent).",
  );

export const timeoutSecSchema = z
  .number()
  .int()
  .min(10)
  .max(1800)
  .optional()
  .describe("Execution timeout in seconds (10-1800). Defaults to server config (300s).");

export function makeTempOutputFile(): string {
  return path.join(os.tmpdir(), `mcp-to-codex-${crypto.randomUUID()}.txt`);
}

export function buildProgressHandler(extra: ProgressContext): RunCodexOptions["onProgress"] {
  const token = extra._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return undefined;
  const send = extra.sendNotification;
  return ({ progress, message }) => {
    void send({
      method: "notifications/progress",
      params: { progressToken: token, progress, message },
    }).catch(() => {
      // ignore notification transport failures
    });
  };
}

export function formatSuccessResult(params: {
  runResult: RunCodexResult;
  sandbox: SandboxMode;
  codexVersion: string | null;
  includeReasoning: boolean;
  degradedReviewMode?: boolean;
}): CallToolResult {
  const { runResult, sandbox, codexVersion, includeReasoning, degradedReviewMode } = params;
  const reasoningText =
    includeReasoning && runResult.reasoning.length > 0
      ? runResult.reasoning.join("\n\n")
      : undefined;

  const meta: Record<string, unknown> = {
    sandbox,
    durationMs: runResult.durationMs,
    exitCode: runResult.exitCode,
    codexVersion,
  };
  if (degradedReviewMode !== undefined) {
    meta.degradedReviewMode = degradedReviewMode;
  }

  const structuredContent: Record<string, unknown> = {
    sessionId: runResult.sessionId,
    reply: runResult.reply,
    ...(reasoningText ? { reasoning: reasoningText } : {}),
    meta,
  };

  const sections: string[] = [];
  if (runResult.sessionId) {
    sections.push(`**sessionId**: \`${runResult.sessionId}\``);
  }
  sections.push(runResult.reply);
  if (reasoningText) {
    sections.push(`---\n**Reasoning Summary**:\n${reasoningText}`);
  }

  return {
    content: [{ type: "text", text: sections.join("\n\n") }],
    structuredContent,
  };
}

export function formatErrorResult(err: unknown): CallToolResult {
  if (err instanceof CodexMcpError) {
    const detailLines: string[] = [];
    if (err.details?.sessionId) {
      detailLines.push(`sessionId: ${String(err.details.sessionId)}`);
    }
    if (err.details?.codexVersion) {
      detailLines.push(`codexVersion: ${String(err.details.codexVersion)}`);
    }
    const suffix = detailLines.length > 0 ? `\n(${detailLines.join(", ")})` : "";
    return {
      isError: true,
      content: [{ type: "text", text: `[${err.code}] ${err.message}${suffix}` }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `[CODEX_EXEC_FAILED] ${message}` }],
  };
}

import { readDefaults, selectModel } from "../codex/models.js";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { REASONING_EFFORT_PATTERN, type ServerConfig } from "../config.js";
import type { Logger } from "../utils/logger.js";
import type { CodexCapabilities, Subcommand } from "../codex/capabilities.js";
import type { RunCodexOptions, RunCodexResult } from "../codex/runner.js";
import type { JobManager, JobResult, JobSnapshot, JobSpec } from "../codex/job-manager.js";
import type { BuiltCodexCommand } from "../codex/command-builder.js";
import { CodexMcpError } from "../codex/errors.js";

export interface ToolRuntimeDeps {
  jobs: JobManager;
  config: ServerConfig;
  logger: Logger;
  selectCli: (command?: Subcommand) => Promise<{ bin: string; caps: CodexCapabilities }>;
  probeCapabilities: (codexBin: string, command?: Subcommand) => Promise<CodexCapabilities>;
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
  .describe("Execution timeout in seconds (10-1800). Defaults to server config.");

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

export function formatSuccessResult(params: JobResult): CallToolResult {
  const { runResult, sandbox, codexVersion, includeReasoning, degradedReviewMode } = params;
  const reasoningText =
    includeReasoning && runResult.reasoning.length > 0
      ? runResult.reasoning.join("\n\n")
      : undefined;

  const meta: Record<string, unknown> = {
    sandbox,
    ...params.execution,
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
  if (degradedReviewMode) {
    meta.degradationReason = params.degradationReason;
    sections.push(`> Note: Executed via read-only codex exec fallback (${params.degradationReason}).`);
  }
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
      structuredContent: { error: { ...err.details, code: err.code, message: err.message } },
      content: [{ type: "text", text: `[${err.code}] ${err.message}${suffix}` }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return formatErrorResult(new CodexMcpError("CODEX_EXEC_FAILED", message));
}

export const waitSecSchema = z.number().int().min(0).max(120).optional()
  .describe("Seconds to wait for a result. Use 0 to return immediately and poll with codex_job.");

export async function runCommand(
  deps: ToolRuntimeDeps,
  context: Parameters<JobSpec["run"]>[0],
  cwd: string,
  args: { model?: string; reasoningEffort?: string; timeoutSec?: number; includeReasoning?: boolean },
  build: (caps: CodexCapabilities, outputFile: string, model?: string) => BuiltCodexCommand,
  command?: Subcommand,
): Promise<JobResult> {
  const defaults = readDefaults();
  const requested = args.model ?? deps.config.defaultModel;
  const { bin, caps } = await deps.selectCli(command);
  context.signal.throwIfAborted();
  const model = await selectModel(requested, bin, defaults.provider);
  context.signal.throwIfAborted();
  const outputFile = makeTempOutputFile();
  const cmd = build(caps, outputFile, model);
  const includeReasoning = args.includeReasoning ?? false;
  deps.logger.info("Selected Codex CLI", { bin, version: caps.version, model });
  const runResult = await deps.runCommand({
    plainText: !cmd.args.some(arg => arg === "--json" || arg === "--experimental-json"),
    ...context,
    codexBin: bin,
    args: cmd.args,
    cwd,
    stdinPrompt: cmd.stdinPrompt,
    outputLastMessageFile: cmd.usesOutputLastMessage ? outputFile : undefined,
    timeoutSec: args.timeoutSec ?? deps.config.defaultTimeoutSec,
    idleTimeoutSec: deps.config.idleTimeoutSec,
    heartbeatMs: deps.config.heartbeatMs,
    includeReasoning,
    logger: deps.logger,
  });
  return {
    execution: { requestedModel: requested, modelOverride: model, configuredModel: model ?? defaults.model,
      configuredReasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort ?? defaults.reasoningEffort },
    runResult, sandbox: cmd.sandbox, codexVersion: caps.version, includeReasoning,
    degradedReviewMode: cmd.degradedReviewMode,
    degradationReason: cmd.degradationReason,
  };
}

export function formatJobResult(snapshot: JobSnapshot, waitSec: number): CallToolResult {
  const { jobId, tool, state, summary } = snapshot;
  const info = { jobId, tool, state, summary, sessionId: snapshot.sessionId,
    phase: snapshot.phase, startedAt: snapshot.startedAt, lastActivityAt: snapshot.lastActivityAt };
  if (snapshot.state === "running") {
    const structuredContent = {
      ...info,
      nextAction: "codex_job",
      suggestedArgs: { jobId, action: "wait", waitSec },
    };
    return { isError: false, structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
  }
  const response = snapshot.state === "completed"
    ? formatSuccessResult({ ...snapshot.result, degradedReviewMode: tool === "codex_review" ? snapshot.result.degradedReviewMode : undefined })
    : formatErrorResult(snapshot.error);
  return { ...response, structuredContent: { ...info, ...response.structuredContent } };
}

export async function submitJob(
  deps: ToolRuntimeDeps, extra: ProgressContext, waitSec: number | undefined, spec: JobSpec,
): Promise<CallToolResult> {
  const { jobs, config } = deps;
  const jobId = jobs.submit(spec);
  // Only the submitting request owns cancellation until the first response.
  const abort = () => { void jobs.cancel(jobId); };
  if (extra.signal?.aborted) abort();
  else extra.signal?.addEventListener("abort", abort, { once: true });
  try {
    const snapshot = await jobs.wait(jobId, waitSec ?? config.defaultWaitSec, {
      signal: extra.signal, onProgress: buildProgressHandler(extra),
    });
    return formatJobResult(snapshot, config.defaultWaitSec);
  } finally {
    extra.signal?.removeEventListener("abort", abort);
  }
}

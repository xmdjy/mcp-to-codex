import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildExecCommand } from "../codex/command-builder.js";
import { validateWorkingDirectory } from "../utils/path-guard.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  makeTempOutputFile,
  reasoningEffortSchema,
  timeoutSecSchema,
  type ProgressContext,
  type ToolRuntimeDeps,
} from "./shared.js";

export const execInputSchema = {
  prompt: z.string().min(1).describe("Coding, refactoring, or debugging task instructions for Codex."),
  cwd: z.string().min(1).describe("Target project directory path."),
  sandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .optional()
    .default("read-only")
    .describe(
      'Sandbox policy. Defaults to "read-only". Pass "workspace-write" explicitly when Codex needs to edit files or run write operations.',
    ),
  sessionId: z
    .string()
    .optional()
    .describe("Session ID from a previous codex_exec call to continue iterating in the same context."),
  worktree: z
    .boolean()
    .optional()
    .default(false)
    .describe("Run Codex in an isolated Git worktree (--worktree) to keep the main workspace clean."),
  addDirs: z
    .array(z.string().min(1))
    .optional()
    .describe("Additional writable directories (--add-dir). Only supported on new sessions."),
  images: z
    .array(z.string().min(1))
    .optional()
    .describe("Local image file paths to attach to the prompt (-i)."),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  includeReasoning: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include condensed reasoning steps in the output."),
  timeoutSec: timeoutSecSchema,
};

export function registerExecTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_exec",
    {
      title: "Run Codex Coding Task",
      description:
        'Delegate a coding, refactoring, or debugging task to Codex CLI in a workspace. Defaults to "read-only"; pass sandbox="workspace-write" explicitly to allow file edits.',
      inputSchema: execInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const cwd = validateWorkingDirectory(args.cwd);
        const caps = await deps.probeCapabilities(deps.config.codexBin);
        const outputFile = caps.hasOutputLastMessage ? makeTempOutputFile() : undefined;
        const cmd = buildExecCommand(
          {
            prompt: args.prompt,
            sandbox: args.sandbox ?? "read-only",
            sessionId: args.sessionId,
            worktree: args.worktree,
            addDirs: args.addDirs,
            images: args.images,
            model: args.model ?? deps.config.defaultModel,
            reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
          },
          caps,
          outputFile,
        );

        const runResult = await deps.runCommand({
          codexBin: deps.config.codexBin,
          args: cmd.args,
          cwd,
          stdinPrompt: cmd.stdinPrompt,
          outputLastMessageFile: cmd.usesOutputLastMessage ? outputFile : undefined,
          timeoutSec: args.timeoutSec ?? deps.config.defaultTimeoutSec,
          heartbeatMs: deps.config.heartbeatMs,
          signal: (extra as ProgressContext).signal,
          onProgress: buildProgressHandler(extra as ProgressContext),
          logger: deps.logger,
        });

        return formatSuccessResult({
          runResult,
          sandbox: cmd.sandbox,
          codexVersion: caps.version,
          includeReasoning: args.includeReasoning ?? false,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}

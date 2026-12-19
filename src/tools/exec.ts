import path from "node:path";
import { CodexMcpError } from "../codex/errors.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildExecCommand } from "../codex/command-builder.js";
import { validateAllowedPath, validateWorkingDirectory } from "../utils/path-guard.js";
import {
  submitJob,
  runCommand,
  waitSecSchema,
  formatErrorResult,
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
  model: z.string().optional().describe("Omit to inherit Codex defaults. Use codex_models for exact IDs."),
  reasoningEffort: reasoningEffortSchema,
  includeReasoning: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include condensed reasoning steps in the output."),
  timeoutSec: timeoutSecSchema,
  waitSec: waitSecSchema,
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
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        if (args.sandbox === "danger-full-access" && !deps.config.allowDangerFullAccess) {
          throw new CodexMcpError("POLICY_DENIED", "danger-full-access is disabled by server policy.");
        }
        const cwd = validateWorkingDirectory(args.cwd, deps.config.allowedRoots);
        const addDirs = args.addDirs?.map(dir =>
          validateAllowedPath(path.resolve(cwd, dir), deps.config.allowedRoots, "directory"));
        const images = args.images?.map(file =>
          validateAllowedPath(path.resolve(cwd, file), deps.config.allowedRoots, "file"));
        return await submitJob(deps, extra as ProgressContext, args.waitSec, {
          tool: "codex_exec",
          cwd,
          sessionId: args.sessionId,
          sandbox: args.sandbox,
          worktree: args.worktree,
          addDirs,
          run: context => runCommand(deps, context, cwd, args, (caps, outputFile, model) =>
            buildExecCommand(
              {
                prompt: args.prompt,
                sandbox: args.sandbox ?? "read-only",
                sessionId: args.sessionId,
                worktree: args.worktree,
                addDirs,
                images,
                model,
                reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
              },
              caps,
              outputFile,
            ),
            args.sessionId !== undefined ? "resume" : undefined,
          ),
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}

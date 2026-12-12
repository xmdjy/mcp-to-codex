import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildReviewCommand } from "../codex/command-builder.js";
import { validateWorkingDirectory } from "../utils/path-guard.js";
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

export const reviewInputSchema = {
  cwd: z.string().min(1).describe("Target Git repository directory path."),
  uncommitted: z
    .boolean()
    .optional()
    .describe("Review staged, unstaged, and untracked changes (default when no other target is set)."),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe("Review changes against this base branch (mutually exclusive with uncommitted and commit)."),
  commit: z
    .string()
    .min(1)
    .optional()
    .describe("Review changes introduced by this commit SHA (mutually exclusive with uncommitted and baseBranch)."),
  title: z.string().optional().describe("Optional title displayed in the review summary."),
  prompt: z.string().optional().describe("Custom review focus instructions."),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  timeoutSec: timeoutSecSchema,
  waitSec: waitSecSchema,
};

export function registerReviewTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_review",
    {
      title: "Code Review with Codex (Read-Only)",
      description:
        "Run a read-only code review using Codex CLI on uncommitted changes, a branch diff, or a specific commit. Automatically falls back gracefully on older Codex versions.",
      inputSchema: reviewInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const cwd = validateWorkingDirectory(args.cwd, deps.config.allowedRoots);
        return await submitJob(deps, extra as ProgressContext, args.waitSec, {
          tool: "codex_review",
          cwd,
          sandbox: "read-only",
          run: context => runCommand(deps, context, cwd, args, (caps, outputFile) =>
            buildReviewCommand(
              {
                uncommitted: args.uncommitted,
                baseBranch: args.baseBranch,
                commit: args.commit,
                title: args.title,
                prompt: args.prompt,
                model: args.model ?? deps.config.defaultModel,
                reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
              },
              caps,
              outputFile,
            ),
            args.prompt?.trim() ? undefined : "review",
          ),
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}

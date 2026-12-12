import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildDiscussCommand } from "../codex/command-builder.js";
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

function discussionDirectory(): string {
  const root = path.join(os.homedir(), ".mcp-to-codex");
  const directory = path.join(root, "discuss");
  for (const entry of [root, directory]) {
    fs.mkdirSync(entry, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(entry).isDirectory()) {
      throw new Error(`Expected a private directory, not a symbolic link: ${entry}`);
    }
  }
  if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
  return directory;
}

export const discussInputSchema = {
  prompt: z.string().min(1).describe("Discussion topic, open-ended question, or follow-up message for GPT via Codex."),
  cwd: z
    .string()
    .optional()
    .describe("Optional project directory so Codex can read files during discussion. Omit for pure conceptual brainstorming."),
  sessionId: z
    .string()
    .optional()
    .describe("Session ID from a previous codex_discuss call to continue the multi-turn discussion."),
  forkFromSessionId: z
    .string()
    .optional()
    .describe("Session ID to fork into a new exploration branch (mutually exclusive with sessionId)."),
  perspective: z
    .string()
    .optional()
    .describe('Optional lens/role for GPT, e.g. "devil\'s advocate", "architect", or "security reviewer".'),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  includeReasoning: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include condensed reasoning steps in the output."),
  timeoutSec: timeoutSecSchema,
  waitSec: waitSecSchema,
};

export function registerDiscussTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_discuss",
    {
      title: "Discuss with Codex (Read-Only)",
      description:
        "Start, continue, or fork a read-only brainstorming or technical discussion with GPT via Codex CLI. Locked to read-only sandbox; never modifies files.",
      inputSchema: discussInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const cwd = args.cwd === undefined ? undefined : validateWorkingDirectory(args.cwd, deps.config.allowedRoots);
        return await submitJob(deps, extra as ProgressContext, args.waitSec, {
          tool: "codex_discuss",
          cwd,
          sessionId: args.sessionId,
          sandbox: "read-only",
          async run(context) {
            const directory = cwd ?? discussionDirectory();
            return await runCommand(deps, context, directory, args, (caps, outputFile) =>
              buildDiscussCommand(
                {
                  prompt: args.prompt,
                  sessionId: args.sessionId,
                  forkFromSessionId: args.forkFromSessionId,
                  perspective: args.perspective,
                  model: args.model ?? deps.config.defaultModel,
                  reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
                  skipGitRepoCheck: !args.cwd,
                },
                caps,
                outputFile,
              ),
              args.forkFromSessionId !== undefined ? "fork" : args.sessionId !== undefined ? "resume" : undefined,
            );
          },
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}

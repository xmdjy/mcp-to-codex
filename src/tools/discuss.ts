import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildDiscussCommand } from "../codex/command-builder.js";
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
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      let tempCwd: string | undefined;
      try {
        const cwd =
          args.cwd !== undefined
            ? validateWorkingDirectory(args.cwd)
            : (tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-discuss-")));

        const caps = await deps.probeCapabilities(deps.config.codexBin);
        const outputFile = caps.hasOutputLastMessage ? makeTempOutputFile() : undefined;
        const cmd = buildDiscussCommand(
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
      } finally {
        if (tempCwd) {
          fs.rmSync(tempCwd, { recursive: true, force: true });
        }
      }
    },
  );
}

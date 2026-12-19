import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CodexMcpError } from "../codex/errors.js";
import {
  buildProgressHandler, formatErrorResult, formatJobResult, waitSecSchema,
  type ProgressContext, type ToolRuntimeDeps,
} from "./shared.js";

export const jobInputSchema = {
  jobId: z.string().uuid(),
  action: z.enum(["wait", "status", "cancel"]).default("wait"),
  waitSec: waitSecSchema,
};

export function registerJobTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool("codex_job", {
    title: "Manage Codex Job",
    description: "Wait for a Codex job, check its status, or cancel it. Only wait accepts waitSec.",
    inputSchema: jobInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async ({ jobId, action, waitSec }, extra) => {
    try {
      if (action !== "wait" && waitSec !== undefined) {
        throw new CodexMcpError("INVALID_ARGS", "waitSec is only valid with action=wait.");
      }
      if (action === "status") return formatJobResult(deps.jobs.status(jobId), deps.config.defaultWaitSec);
      if (action === "cancel") return formatJobResult(await deps.jobs.cancel(jobId), deps.config.defaultWaitSec);
      return formatJobResult(await deps.jobs.wait(jobId, waitSec ?? deps.config.defaultWaitSec, {
        signal: extra.signal,
        onProgress: buildProgressHandler(extra as ProgressContext),
      }), deps.config.defaultWaitSec);
    } catch (err) {
      return formatErrorResult(err);
    }
  });
}

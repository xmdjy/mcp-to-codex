import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { probeCodexCapabilities, createCliSelector } from "./codex/capabilities.js";
import { runCodexCommand } from "./codex/runner.js";
import type { ToolRuntimeDeps } from "./tools/shared.js";
import { registerDiscussTool } from "./tools/discuss.js";
import { registerExecTool } from "./tools/exec.js";
import { registerReviewTool } from "./tools/review.js";

import { registerDiagnostics } from "./tools/diagnostics.js";
import { JobManager } from "./codex/job-manager.js";
import { registerJobTool } from "./tools/job.js";

class CodexServer extends McpServer {
  constructor(readonly jobs: JobManager) {
    super({ name: "mcp-to-codex", version: "0.2.0" });
  }

  override async close(): Promise<void> {
    const shutdown = this.jobs.shutdown();
    try {
      await super.close();
    } finally {
      await shutdown;
    }
  }
}

export function createMcpCodexServer(
  overrides: Partial<ToolRuntimeDeps> = {},
): CodexServer {
  const config = overrides.config ?? loadConfig();
  const probe: ToolRuntimeDeps["probeCapabilities"] = overrides.probeCapabilities ??
    ((bin, command) => probeCodexCapabilities(bin, undefined, command));
  const logger = overrides.logger ?? createLogger(config.logLevel);
  const deps: ToolRuntimeDeps = {
    jobs: overrides.jobs ?? new JobManager(config),
    config,
    logger,
    probeCapabilities: probe,
    selectCli: overrides.selectCli ?? createCliSelector(config.codexBin, probe),
    runCommand: overrides.runCommand ?? runCodexCommand,
  };

  const server = new CodexServer(deps.jobs);
  registerDiagnostics(server, deps);
  registerJobTool(server, deps);
  registerDiscussTool(server, deps);
  registerExecTool(server, deps);
  registerReviewTool(server, deps);

  return server;
}

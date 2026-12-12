import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { probeCodexCapabilities, resolveCodexBin } from "./codex/capabilities.js";
import { runCodexCommand } from "./codex/runner.js";
import type { ToolRuntimeDeps } from "./tools/shared.js";
import { registerDiscussTool } from "./tools/discuss.js";
import { registerExecTool } from "./tools/exec.js";
import { registerReviewTool } from "./tools/review.js";

import { JobManager } from "./codex/job-manager.js";
import { registerJobTool } from "./tools/job.js";

class CodexServer extends McpServer {
  constructor(readonly jobs: JobManager) {
    super({ name: "mcp-to-codex", version: "0.1.0" });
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
  const baseConfig = overrides.config ?? loadConfig();
  const config = {
    ...baseConfig,
    codexBin: resolveCodexBin(baseConfig.codexBin),
  };
  const logger = overrides.logger ?? createLogger(config.logLevel);
  const deps: ToolRuntimeDeps = {
    jobs: overrides.jobs ?? new JobManager(config),
    config,
    logger,
    probeCapabilities: overrides.probeCapabilities ?? ((bin, command) => probeCodexCapabilities(bin, undefined, command)),
    runCommand: overrides.runCommand ?? runCodexCommand,
  };

  const server = new CodexServer(deps.jobs);
  registerJobTool(server, deps);
  registerDiscussTool(server, deps);
  registerExecTool(server, deps);
  registerReviewTool(server, deps);

  return server;
}

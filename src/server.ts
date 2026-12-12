import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { probeCodexCapabilities, resolveCodexBin } from "./codex/capabilities.js";
import { runCodexCommand } from "./codex/runner.js";
import type { ToolRuntimeDeps } from "./tools/shared.js";
import { registerDiscussTool } from "./tools/discuss.js";
import { registerExecTool } from "./tools/exec.js";
import { registerReviewTool } from "./tools/review.js";

export function createMcpCodexServer(
  overrides: Partial<ToolRuntimeDeps> = {},
): McpServer {
  const baseConfig = overrides.config ?? loadConfig();
  const config = {
    ...baseConfig,
    codexBin: resolveCodexBin(baseConfig.codexBin),
  };
  const logger = overrides.logger ?? createLogger(config.logLevel);
  const deps: ToolRuntimeDeps = {
    config,
    logger,
    probeCapabilities: overrides.probeCapabilities ?? probeCodexCapabilities,
    runCommand: overrides.runCommand ?? runCodexCommand,
  };

  const server = new McpServer({
    name: "mcp-to-codex",
    version: "0.1.0",
  });

  registerDiscussTool(server, deps);
  registerExecTool(server, deps);
  registerReviewTool(server, deps);

  return server;
}

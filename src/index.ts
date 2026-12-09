#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { createMcpCodexServer } from "./server.js";
import { waitForActiveRuns } from "./codex/runner.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const server = createMcpCodexServer({ config, logger });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down mcp-to-codex`);
    try {
      await server.close();
      await waitForActiveRuns(4000);
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(transport);
  logger.info("mcp-to-codex started on stdio", { codexBin: config.codexBin });
}

main().catch((err) => {
  process.stderr.write(
    `[FATAL] mcp-to-codex failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

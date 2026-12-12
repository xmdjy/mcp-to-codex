#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { resolveCodexBin } from "./codex/capabilities.js";
import { createLogger } from "./utils/logger.js";
import { createMcpCodexServer } from "./server.js";

async function main(): Promise<void> {
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    codexBin: resolveCodexBin(baseConfig.codexBin),
  };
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
    } catch (err) {
      logger.error("Shutdown failed", { error: String(err) });
      process.exitCode = 1;
    } finally {
      process.exit(process.exitCode ?? 0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.stdin.once("end", () => void shutdown("stdin end"));
  process.stdin.once("close", () => void shutdown("stdin close"));

  await server.connect(transport);
  logger.info("mcp-to-codex started on stdio", { codexBin: config.codexBin });
}

main().catch((err) => {
  process.stderr.write(
    `[FATAL] mcp-to-codex failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

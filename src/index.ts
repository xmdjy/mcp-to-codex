#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import os from "node:os";
import path from "node:path";
import { JobStore } from "./codex/job-store.js";
import { JobManager } from "./codex/job-manager.js";
import { codexHome } from "./codex/models.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { createMcpCodexServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const store = new JobStore(path.join(os.homedir(), ".mcp-to-codex"), config.jobTtlMs,
    JSON.stringify([codexHome(), config.allowedRoots, config.allowDangerFullAccess]));
  const jobs = new JobManager(config, store);
  const server = createMcpCodexServer({ config, logger, jobs });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      if (signal.startsWith("SIG")) await jobs.shutdown();
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down mcp-to-codex`);
    try {
      // A client reconnect may close stdin after receiving a background job ID.
      if (signal.startsWith("stdin")) await jobs.drain();
      await server.close();
      store.close();
    } catch (err) {
      logger.error("Shutdown failed", { error: String(err) });
      process.exitCode = 1;
    } finally {
      process.exit(process.exitCode ?? 0);
    }
  };

  process.stdout.on("error", err => {
    if ((err as NodeJS.ErrnoException).code === "EPIPE") void shutdown("stdin disconnect");
    else void shutdown("stdout error");
  });
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.stdin.once("end", () => void shutdown("stdin end"));
  process.stdin.once("close", () => void shutdown("stdin close"));

  await server.connect(transport);
  logger.info("mcp-to-codex started on stdio", { configuredBin: config.codexBin });
}

main().catch((err) => {
  process.stderr.write(
    `[FATAL] mcp-to-codex failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

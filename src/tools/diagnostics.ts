import { execFile } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cachedModels, listLiveModels, readDefaults } from "../codex/models.js";
import { formatErrorResult, type ToolRuntimeDeps } from "./shared.js";

function loginStatus(bin: string): Promise<string> {
  return new Promise(resolve => {
    execFile(bin, ["login", "status"], { timeout: 4000, killSignal: "SIGKILL", windowsHide: true },
      (err, out, stderr) => {
        const text = out + stderr;
        resolve(/not logged in/i.test(text) ? "signed_out" :
          !err && /logged in/i.test(text) ? "signed_in" : "unknown");
      });
  });
}

export function registerDiagnostics(server: McpServer, deps: ToolRuntimeDeps) {
  for (const name of ["codex_status", "codex_models"]) {
    server.registerTool(name, {
      description: name === "codex_status" ? "Check CLI version, login and configured defaults without running a turn."
        : "List visible Codex model IDs. Use before specifying an override. A cached list may be stale.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    }, async () => {
      try {
        const { config } = deps;
        const defaults = readDefaults();
        const info: Record<string, unknown> = {
          configuredModel: config.defaultModel ?? defaults.model ?? null,
          configuredReasoningEffort: config.defaultReasoningEffort ?? defaults.reasoningEffort ?? null,
        };
        if (name === "codex_models") {
          try {
            const { bin } = await deps.selectCli();
            const models = await listLiveModels(bin);
            Object.assign(info, { models, source: "app-server" });
          } catch {
            Object.assign(info, cachedModels(), { source: "cache", warning: "Live listing unavailable. Cache may be stale or empty." });
          }
        } else {
          const { bin, caps } = await deps.selectCli();
          Object.assign(info, { codexBin: bin, codexVersion: caps.version, login: await loginStatus(bin),
            idleTimeoutSec: config.idleTimeoutSec ?? 0, timeoutSec: config.defaultTimeoutSec, waitSec: config.defaultWaitSec });
        }
        return { structuredContent: info, content: [{ type: "text" as const, text: JSON.stringify(info) }] };
      } catch (err) { return formatErrorResult(err); }
    });
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "cross-spawn";
import { CodexMcpError } from "./errors.js";

export function codexHome() {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

export function readDefaults(home = codexHome()) {
  // Only report simple top-level settings. Profiles and workspace overrides belong to the CLI.
  let root = "";
  try {
    root = fs.readFileSync(path.join(home, "config.toml"), "utf8").split(/^\s*\[/m)[0];
  } catch { /* no local config */ }
  const setting = (key: string) =>
    root.match(new RegExp(String.raw`^\s*${key}\s*=\s*["']([^"']+)["']`, "m"))?.[1];
  return { model: setting("model"), reasoningEffort: setting("model_reasoning_effort"), provider: setting("model_provider") };
}

export function cachedModels(home = codexHome()): { models: string[]; fetchedAt?: string } {
  try {
    const data: { models: { slug: string; visibility: string }[]; fetched_at?: string } = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    const models = data.models.filter(m => m?.visibility === "list" && typeof m.slug === "string")
      .map(m => m.slug);
    return { models, fetchedAt: typeof data.fetched_at === "string" ? data.fetched_at : undefined };
  } catch { return { models: [] }; }
}

export function resolveModel(input: string | undefined, models: string[]): string | undefined {
  if (input === undefined) return;
  const model = input.trim();
  if (!model || /^-|\s/.test(model)) throw new CodexMcpError("INVALID_ARGS", "Invalid Codex model ID.");
  if (models.includes(model) || !/^gpt-\d+(?:\.\d+)?$/i.test(model)) return model;
  const matches = [...new Set(models.filter(id => id.startsWith(model.toLowerCase() + "-")))];
  if (matches.length > 1) throw new CodexMcpError("AMBIGUOUS_MODEL",
    "Specify a complete model ID: " + matches.join(", "), { candidates: matches });
  // Unknown IDs may belong to a custom provider or a newer CLI.
  return matches[0] ?? model;
}

// Use the structured protocol for discovery only. Never start a turn or grant approvals.
export function listLiveModels(bin: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    let pending = "", bytes = 0, done = false, id = 1;
    const models = new Set<string>();
    const finish = (ok = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        const force = setTimeout(() => child.kill("SIGKILL"), 500).unref();
        child.once("close", () => clearTimeout(force));
      }
      if (ok && models.size) resolve([...models]);
      else reject(new Error("Model discovery unavailable"));
    };
    const timer = setTimeout(() => finish(), 6000);
    const send = (request: object) => child.stdin.write(JSON.stringify(request) + "\n");
    child.on("error", () => finish()).on("close", () => finish());
    child.stdin.on("error", () => finish());
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 4 * 1024 * 1024) return finish();
      pending += chunk;
      while (!done && pending.includes("\n")) {
        const end = pending.indexOf("\n");
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.id !== id || msg.method) continue;
          if (msg.error) return finish();
          if (id === 1) send({ method: "initialized" });
          else {
            for (const m of msg.result.data) {
              const slug = m.model ?? m.id;
              if (!m.hidden && typeof slug === "string") models.add(slug);
            }
            if (!msg.result.nextCursor) return finish(true);
          }
          send({ id: ++id, method: "model/list", params: { cursor: msg.result.nextCursor ?? null } });
        } catch { return finish(); }
      }
    });
    send({ id, method: "initialize", params: { clientInfo: { name: "mcp-to-codex", version: "0.2.0" } } });
  });
}

export async function selectModel(input: string | undefined, bin: string, provider?: string) {
  const model = resolveModel(input, []);
  if (!model || !/^gpt-\d+(?:\.\d+)?$/i.test(model) || (provider && provider !== "openai")) return model;
  const cached = cachedModels();
  const age = Date.now() - Date.parse(cached.fetchedAt ?? "");
  if (cached.models.length && age >= 0 && age < 300_000) return resolveModel(model, cached.models);
  const models = await listLiveModels(bin).catch(() => cached.models);
  return resolveModel(model, models);
}

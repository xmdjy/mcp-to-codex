import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "cross-spawn";
import { CodexMcpError } from "./errors.js";

export type Subcommand = "resume" | "fork" | "review";

export interface SubcommandCapabilities {
  jsonFlag: "--json" | "--experimental-json" | null;
  hasOutputLastMessage: boolean;
  hasSkipGitRepoCheck: boolean;
  hasImageFlag: boolean;
  hasConfigOverride: boolean;
  modelFlag?: "-m" | "--model" | null;
  configFlag?: "-c" | "--config";
  outputFlag?: "-o" | "--output-last-message";
  imageFlag?: "-i" | "--image";
}

export interface CodexCapabilities extends SubcommandCapabilities {
  version: string | null;
  hasWorktree: boolean;
  hasAddDir: boolean;
  hasResume: boolean;
  hasFork: boolean;
  hasReview: boolean;
  subcommands?: Partial<Record<Subcommand, SubcommandCapabilities>>;
}

export type HelpCommandRunner = (
  bin: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

type Probes = Map<Subcommand | "exec", Promise<CodexCapabilities>>;
const cache = new Map<string, { fingerprint: string; probes: Probes }>();

export function clearCapabilitiesCache(): void {
  cache.clear();
}

function parseSemverTuple(name: string): [number, number, number] | null {
  const m = name.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverDesc(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return b[0] - a[0];
  if (a[1] !== b[1]) return b[1] - a[1];
  return b[2] - a[2];
}

/**
 * When configuredBin is "codex" or "auto", prefers the newest Codex App managed
 * daemon release under `$CODEX_HOME/packages/app-server-daemon/releases/<ver>/bin/codex`
 * so `mcp-to-codex` stays in sync with models configured by Codex Desktop App.
 * Explicit custom paths are returned unchanged.
 */
export function resolveCodexBin(
  configuredBin: string,
  codexHome: string = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"),
): string {
  const trimmed = configuredBin.trim();
  if (trimmed !== "codex" && trimmed !== "auto") {
    return trimmed;
  }

  const releasesDir = path.join(codexHome, "packages", "app-server-daemon", "releases");
  const binName = process.platform === "win32" ? "codex.exe" : "codex";

  try {
    const entries = fs.readdirSync(releasesDir, { withFileTypes: true });
    const candidates: Array<{ ver: [number, number, number]; binPath: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const ver = parseSemverTuple(entry.name);
      if (!ver) continue;
      const binPath = path.join(releasesDir, entry.name, "bin", binName);
      if (fs.existsSync(binPath)) {
        candidates.push({ ver, binPath });
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => compareSemverDesc(a.ver, b.ver));
      return path.resolve(candidates[0].binPath);
    }
  } catch {
    // releasesDir does not exist or is unreadable; fall back to PATH "codex"
  }

  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  for (const dir of process.env.PATH?.split(path.delimiter) ?? []) {
    for (const extension of extensions) {
      const candidate = path.resolve(dir.replace(/^"|"$/g, ""), "codex" + extension);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return "codex";
}

export function parseCodexVersion(output: string): string | null {
  const match = output.match(/codex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/i);
  if (match) return match[1];
  const bare = output.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/);
  return bare ? bare[1] : null;
}

function extractCommandsSection(helpOutput: string): string {
  const lines = helpOutput.split(/\r?\n/);
  const collected: string[] = [];
  let inCommands = false;
  for (const line of lines) {
    if (!inCommands) {
      if (/^Commands:\s*$/.test(line)) {
        inCommands = true;
      }
      continue;
    }
    if (line.trim() === "") {
      if (collected.length > 0) break;
      continue;
    }
    if (!/^\s/.test(line)) break;
    collected.push(line);
  }
  return collected.join("\n");
}

function hasSubcommand(helpOutput: string, name: string): boolean {
  const section = extractCommandsSection(helpOutput);
  if (!section) return false;
  const pattern = new RegExp(`^\\s{2,}${name}(?:\\s+|$)`, "m");
  return pattern.test(section);
}

function optionFlags(help: string): Set<string> {
  const flags = new Set<string>();
  for (const line of help.split(/\r?\n/)) {
    const options = line.trimStart().match(/^(-{1,2}[\w-]+)(?:,\s*(-{1,2}[\w-]+))?/);
    if (options) {
      flags.add(options[1]);
      if (options[2]) flags.add(options[2]);
    }
  }
  return flags;
}

function commonFlags(flags: Set<string>): SubcommandCapabilities {
  return {
    jsonFlag: flags.has("--json") ? "--json" : flags.has("--experimental-json") ? "--experimental-json" : null,
    hasOutputLastMessage: flags.has("-o") || flags.has("--output-last-message"),
    hasSkipGitRepoCheck: flags.has("--skip-git-repo-check"),
    hasImageFlag: flags.has("-i") || flags.has("--image"),
    hasConfigOverride: flags.has("-c") || flags.has("--config"),
  };
}

export function parseExecHelpCapabilities(
  helpOutput: string,
  version: string | null,
): CodexCapabilities {
  const flags = optionFlags(helpOutput);
  return {
    version,
    ...commonFlags(flags),
    hasWorktree: flags.has("--worktree"),
    hasAddDir: flags.has("--add-dir"),
    hasResume: hasSubcommand(helpOutput, "resume"),
    hasFork: hasSubcommand(helpOutput, "fork"),
    hasReview: hasSubcommand(helpOutput, "review"),
  };
}

const defaultHelpRunner: HelpCommandRunner = (bin, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const maxBytes = 1024 * 1024;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      reject(new Error(`Timed out probing ${bin} ${args.join(" ")}`));
    }, 10000);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
    });
    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `${bin} exited with code ${code}`));
      }
    });
  });

export function probeCodexCapabilities(
  codexBin: string,
  runner: HelpCommandRunner = defaultHelpRunner,
  subcommand?: Subcommand,
): Promise<CodexCapabilities> {
  const stat = fs.statSync(codexBin, { throwIfNoEntry: false });
  const fingerprint = stat ? String(stat.mtimeMs) + ":" + stat.size : "unknown";
  let entry = cache.get(codexBin);
  if (entry?.fingerprint !== fingerprint) {
    entry = { fingerprint, probes: new Map() };
    cache.set(codexBin, entry);
  }
  const { probes } = entry;
  function probe(key: Subcommand | "exec"): Promise<CodexCapabilities> {
    const cached = probes.get(key);
    if (cached) return cached;
    const pending = runProbe(codexBin, runner, key === "exec" ? undefined : key,
      key === "exec" ? undefined : probe("exec"));
    probes.set(key, pending);
    pending.catch(() => probes.delete(key));
    return pending;
  }
  return probe(subcommand ?? "exec");
}

async function runProbe(
  codexBin: string,
  runner: HelpCommandRunner,
  command?: Subcommand,
  base?: Promise<CodexCapabilities>,
): Promise<CodexCapabilities> {
  const caps = await base;
  try {
    if (command && caps) {
      const supported = { resume: caps.hasResume, fork: caps.hasFork, review: caps.hasReview };
      if (!supported[command]) return caps;
      const { stdout, stderr } = await runner(codexBin, ["exec", command, "--help"]);
      const help = stdout + "\n" + stderr;
      const flags = optionFlags(help);
      const options: SubcommandCapabilities = {
        ...commonFlags(flags),
        modelFlag: flags.has("-m") ? "-m" : flags.has("--model") ? "--model" : null,
        configFlag: flags.has("-c") ? "-c" : "--config",
        outputFlag: flags.has("-o") ? "-o" : "--output-last-message",
        imageFlag: flags.has("-i") ? "-i" : "--image",
      };
      return { ...caps, subcommands: { [command]: options } };
    }

    const [verRes, helpRes] = await Promise.all([
      runner(codexBin, ["--version"]).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === "ENOENT") throw err;
        return { stdout: "", stderr: "" };
      }),
      runner(codexBin, ["exec", "--help"]),
    ]);

    const version = parseCodexVersion(`${verRes.stdout}\n${verRes.stderr}`);
    return parseExecHelpCapabilities(
      `${helpRes.stdout}\n${helpRes.stderr}`,
      version,
    );
  } catch (err) {
    const errno = err as NodeJS.ErrnoException;
    if (errno?.code === "ENOENT") {
      throw new CodexMcpError(
        "CODEX_NOT_FOUND",
        `Codex CLI executable not found: "${codexBin}". Install @openai/codex or set CODEX_BIN.`,
        { codexBin },
      );
    }
    throw new CodexMcpError(
      "CODEX_EXEC_FAILED",
      `Failed to probe Codex CLI capabilities: ${errno?.message ?? String(err)}`,
      { codexBin },
    );
  }
}

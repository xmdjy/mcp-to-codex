import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexMcpError } from "./errors.js";

const execFileAsync = promisify(execFile);

export interface CodexCapabilities {
  version: string | null;
  jsonFlag: "--json" | "--experimental-json" | null;
  hasOutputLastMessage: boolean;
  hasSkipGitRepoCheck: boolean;
  hasWorktree: boolean;
  hasAddDir: boolean;
  hasImageFlag: boolean;
  hasResume: boolean;
  hasFork: boolean;
  hasReview: boolean;
  hasConfigOverride: boolean;
}

export type HelpCommandRunner = (
  bin: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const cache = new Map<string, CodexCapabilities>();

export function clearCapabilitiesCache(): void {
  cache.clear();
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

export function parseExecHelpCapabilities(
  helpOutput: string,
  version: string | null,
): CodexCapabilities {
  let jsonFlag: "--json" | "--experimental-json" | null = null;
  if (/(?:^|\s)--json(?:\s|,|$)/m.test(helpOutput)) {
    jsonFlag = "--json";
  } else if (/(?:^|\s)--experimental-json(?:\s|,|$)/m.test(helpOutput)) {
    jsonFlag = "--experimental-json";
  }

  return {
    version,
    jsonFlag,
    hasOutputLastMessage: /--output-last-message\b/.test(helpOutput),
    hasSkipGitRepoCheck: /--skip-git-repo-check\b/.test(helpOutput),
    hasWorktree: /--worktree\b/.test(helpOutput),
    hasAddDir: /--add-dir\b/.test(helpOutput),
    hasImageFlag: /--image\b/.test(helpOutput),
    hasResume: hasSubcommand(helpOutput, "resume"),
    hasFork: hasSubcommand(helpOutput, "fork"),
    hasReview: hasSubcommand(helpOutput, "review"),
    hasConfigOverride: /--config\b/.test(helpOutput),
  };
}

const defaultHelpRunner: HelpCommandRunner = async (bin, args) => {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  });
  return { stdout, stderr };
};

export async function probeCodexCapabilities(
  codexBin: string,
  runner: HelpCommandRunner = defaultHelpRunner,
): Promise<CodexCapabilities> {
  const cached = cache.get(codexBin);
  if (cached) return cached;

  try {
    const [verRes, helpRes] = await Promise.all([
      runner(codexBin, ["--version"]).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === "ENOENT") throw err;
        return { stdout: "", stderr: "" };
      }),
      runner(codexBin, ["exec", "--help"]),
    ]);

    const version = parseCodexVersion(`${verRes.stdout}\n${verRes.stderr}`);
    const capabilities = parseExecHelpCapabilities(
      `${helpRes.stdout}\n${helpRes.stderr}`,
      version,
    );
    cache.set(codexBin, capabilities);
    return capabilities;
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

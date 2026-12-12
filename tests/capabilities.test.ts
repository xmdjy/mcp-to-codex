import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseCodexVersion,
  parseExecHelpCapabilities,
  probeCodexCapabilities,
  clearCapabilitiesCache,
  resolveCodexBin,
} from "../src/codex/capabilities.js";
import { CodexMcpError } from "../src/codex/errors.js";

const MODERN_HELP = `
Run Codex non-interactively

Usage: codex exec [OPTIONS] [PROMPT]

Commands:
  resume  Resume a previous session
  fork    Fork a previous session
  review  Run a code review against the current repository

Options:
  -c, --config <key=value>
  -i, --image <FILE>...
  -m, --model <MODEL>
  -s, --sandbox <SANDBOX_MODE>
      --worktree
      --add-dir <DIR>
      --skip-git-repo-check
      --json
  -o, --output-last-message <FILE>
`;

const LEGACY_HELP = `
Run Codex non-interactively

Commands:
  resume  Resume a previous session

Options:
  -c, --config <key=value>
  -m, --model <MODEL>
  -s, --sandbox <SANDBOX_MODE>
      --experimental-json
`;

const MINIMAL_HELP = `
Run Codex non-interactively
Options:
  -m, --model <MODEL>
`;

describe("parseCodexVersion", () => {
  it("extracts version even when preceded by WARNING lines", () => {
    expect(
      parseCodexVersion("WARNING: something\ncodex-cli 0.174.0\n"),
    ).toBe("0.174.0");
  });

  it("returns null when version cannot be found", () => {
    expect(parseCodexVersion("unknown output")).toBeNull();
  });
});

describe("parseExecHelpCapabilities", () => {
  it("detects all modern 0.174.0 capabilities", () => {
    const caps = parseExecHelpCapabilities(MODERN_HELP, "0.174.0");
    expect(caps).toEqual({
      version: "0.174.0",
      jsonFlag: "--json",
      hasOutputLastMessage: true,
      hasSkipGitRepoCheck: true,
      hasWorktree: true,
      hasAddDir: true,
      hasImageFlag: true,
      hasResume: true,
      hasFork: true,
      hasReview: true,
      hasConfigOverride: true,
    });
  });

  it("detects legacy CLI with --experimental-json and no fork/review/worktree", () => {
    const caps = parseExecHelpCapabilities(LEGACY_HELP, "0.42.0");
    expect(caps).toEqual({
      version: "0.42.0",
      jsonFlag: "--experimental-json",
      hasOutputLastMessage: false,
      hasSkipGitRepoCheck: false,
      hasWorktree: false,
      hasAddDir: false,
      hasImageFlag: false,
      hasResume: true,
      hasFork: false,
      hasReview: false,
      hasConfigOverride: true,
    });
  });

  it("handles minimal CLI with no json flag", () => {
    const caps = parseExecHelpCapabilities(MINIMAL_HELP, "0.10.0");
    expect(caps.jsonFlag).toBeNull();
    expect(caps.hasResume).toBe(false);
  });

  it("scopes subcommand detection to Commands section so option prose does not false-positive", () => {
    const proseHelp = `
Usage: codex exec [OPTIONS]

Commands:
  resume  Resume a previous session

Options:
  --cyber-access-program <PROGRAM>
          Not supported with
          review or fork commands
`;
    const caps = parseExecHelpCapabilities(proseHelp, "0.99.0");
    expect(caps.hasResume).toBe(true);
    expect(caps.hasReview).toBe(false);
    expect(caps.hasFork).toBe(false);
  });
});

describe("probeCodexCapabilities", () => {
  beforeEach(() => clearCapabilitiesCache());

  it("caches results per codexBin", async () => {
    let calls = 0;
    const mockRunner = async (_bin: string, args: string[]) => {
      calls++;
      if (args[0] === "--version") return { stdout: "codex-cli 0.174.0\n", stderr: "" };
      return { stdout: MODERN_HELP, stderr: "" };
    };

    const first = await probeCodexCapabilities("codex", mockRunner);
    const second = await probeCodexCapabilities("codex", mockRunner);
    expect(first).toEqual(second);
    expect(calls).toBe(2);
  });

  it("throws CODEX_NOT_FOUND on ENOENT", async () => {
    const enoentRunner = async () => {
      const err = new Error("spawn codex ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    await expect(probeCodexCapabilities("missing-codex", enoentRunner)).rejects.toMatchObject({
      code: "CODEX_NOT_FOUND",
    } satisfies Partial<CodexMcpError>);
  });
});

describe("resolveCodexBin", () => {
  it("picks the newest semver release under CODEX_HOME app-server-daemon when configuredBin is auto or codex", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-home-"));
    try {
      const r1 = path.join(fakeHome, "packages", "app-server-daemon", "releases", "0.177.1-aarch64-apple-darwin", "bin");
      const r2 = path.join(fakeHome, "packages", "app-server-daemon", "releases", "0.177.3-aarch64-apple-darwin", "bin");
      fs.mkdirSync(r1, { recursive: true });
      fs.mkdirSync(r2, { recursive: true });
      fs.writeFileSync(path.join(r1, "codex"), "");
      fs.writeFileSync(path.join(r2, "codex"), "");

      expect(resolveCodexBin("auto", fakeHome)).toBe(path.join(r2, "codex"));
      expect(resolveCodexBin("codex", fakeHome)).toBe(path.join(r2, "codex"));
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("preserves explicit custom binary paths untouched", () => {
    expect(resolveCodexBin("/custom/bin/codex", "/nonexistent")).toBe("/custom/bin/codex");
  });

  it("falls back to 'codex' when auto finds no daemon releases", () => {
    expect(resolveCodexBin("auto", "/nonexistent-codex-home")).toBe("codex");
  });
});

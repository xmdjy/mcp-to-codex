import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseCodexVersion,
  parseExecHelpCapabilities,
  probeCodexCapabilities,
  clearCapabilitiesCache,
  discoverCandidates,
  createCliSelector,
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
    expect(caps).toMatchObject({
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
    expect(caps).toMatchObject({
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

describe("discoverCandidates", () => {
  async function first(name: string, home: string, version = "0.1.0") {
    return (await discoverCandidates(name, home, async () => parseExecHelpCapabilities(MODERN_HELP, version)))[0];
  }
  it("picks the newest semver release under CODEX_HOME app-server-daemon when configuredBin is auto or codex", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-home-"));
    try {
      const r1 = path.join(fakeHome, "packages", "app-server-daemon", "releases", "0.177.1-aarch64-apple-darwin", "bin");
      const r2 = path.join(fakeHome, "packages", "app-server-daemon", "releases", "0.177.3-aarch64-apple-darwin", "bin");
      fs.mkdirSync(r1, { recursive: true });
      fs.mkdirSync(r2, { recursive: true });
      fs.writeFileSync(path.join(r1, "codex"), "", { mode: 0o755 });
      fs.writeFileSync(path.join(r2, "codex"), "", { mode: 0o755 });

      expect(await first("auto", fakeHome)).toBe(path.join(r2, "codex"));
      expect(await first("codex", fakeHome)).toBe(path.join(r2, "codex"));
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("preserves explicit custom binary paths untouched", async () => {
    expect(await first("/custom/bin/codex", "/nonexistent")).toBe("/custom/bin/codex");
  });

  it("pins the first executable on PATH and keeps the bare fallback if missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-path-"));
    try {
      vi.stubEnv("PATH", dir);
      expect(await first("auto", dir)).toBe("codex");
      const bin = path.join(dir, process.platform === "win32" ? "codex.EXE" : "codex");
      fs.writeFileSync(bin, "", { mode: 0o755 });
      expect(await first("codex", dir)).toBe(bin);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers newer CODEX_CLI_PATH from config.toml over older app-server-daemon and standalone releases", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-desktop-"));
    try {
      const daemonBinDir = path.join(fakeHome, "packages", "app-server-daemon", "releases", "0.177.0-x86_64-unknown-linux-musl", "bin");
      const standaloneBinDir = path.join(fakeHome, "packages", "standalone", "releases", "0.175.0-x86_64-unknown-linux-musl", "bin");
      const desktopBin = path.join(fakeHome, "desktop-codex");
      fs.mkdirSync(daemonBinDir, { recursive: true });
      fs.mkdirSync(standaloneBinDir, { recursive: true });
      fs.writeFileSync(path.join(daemonBinDir, "codex"), "", { mode: 0o755 });
      fs.writeFileSync(path.join(standaloneBinDir, "codex"), "", { mode: 0o755 });
      fs.writeFileSync(desktopBin, "", { mode: 0o755 });
      fs.writeFileSync(
        path.join(fakeHome, "config.toml"),
        `[mcp_servers.node_repl.env]\nCODEX_CLI_PATH = ${JSON.stringify(desktopBin)}\n`,
      );

      expect(
        await first("auto", fakeHome, "0.177.3"),
      ).toBe(desktopBin);
      expect(
        await first("auto", fakeHome, "0.176.9"),
      ).toBe(path.join(daemonBinDir, "codex"));
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("uses CODEX_CLI_PATH from config.toml directly when no managed package releases exist", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-cfg-only-"));
    try {
      const desktopBin = path.join(fakeHome, "desktop-codex");
      fs.writeFileSync(desktopBin, "", { mode: 0o755 });
      fs.writeFileSync(
        path.join(fakeHome, "config.toml"),
        `CODEX_CLI_PATH = '${desktopBin}'\n`,
      );

      expect(await first("auto", fakeHome)).toBe(desktopBin);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

it("shares probes, retries failed help, and invalidates all commands on upgrade", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
  const bin = path.join(dir, "cli");
  const calls: string[] = [];
  let fail = true;
  const runner = async (_: string, args: string[]) => {
    calls.push(args.join(" "));
    if (args.length === 3 && fail) throw new Error("failed");
    return { stdout: args.length === 3 ? "-c\n-i\n-o\n--experimental-json" : MODERN_HELP, stderr: "" };
  };
  const probe = (command?: "resume" | "fork" | "review") => probeCodexCapabilities(bin, runner, command);
  try {
    fs.writeFileSync(bin, "");
    const base = probe();
    expect(probe()).toBe(base);
    await base;
    expect(calls).toEqual(["--version", "exec --help"]);
    const first = probe("resume");
    expect(probe("resume")).toBe(first);
    await expect(first).rejects.toMatchObject({ code: "CODEX_EXEC_FAILED" });
    fail = false;
    for (const name of ["resume", "fork", "review"] as const) {
      const result = await probe(name);
      expect(result.subcommands?.[name]).toMatchObject({
        hasConfigOverride: true, hasImageFlag: true, hasOutputLastMessage: true,
        hasSkipGitRepoCheck: false, jsonFlag: "--experimental-json",
      });
      expect(await probe(name)).toBe(result);
    }
    expect(calls.slice(2)).toEqual(["exec resume --help", "exec resume --help", "exec fork --help", "exec review --help"]);
    fs.appendFileSync(bin, "upgrade");
    await probe("review");
    expect(calls.slice(6)).toEqual(["--version", "exec --help", "exec review --help"]);
    fs.utimesSync(bin, 1, 1);
    expect(probe()).not.toBe(base);
    await probe();
    expect(calls).toHaveLength(11);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("honors long-only flags and retries a failed base probe", async () => {
  const { buildExecCommand } = await import("../src/codex/command-builder.js");
  let fail = true;
  const runner = async (_: string, args: string[]) => {
    if (fail) throw new Error("unavailable");
    return { stdout: args.length === 3 ? "--config\n--image\n--output-last-message" : MODERN_HELP, stderr: "" };
  };
  const probe = () => probeCodexCapabilities("long-only", runner, "resume");
  await expect(probe()).rejects.toMatchObject({ code: "CODEX_EXEC_FAILED" });
  fail = false;
  const cmd = buildExecCommand({
    prompt: "hi", sessionId: "s", sandbox: "read-only", images: ["photo"], model: "test",
  }, await probe(), "out");
  expect(cmd.args).toEqual(["exec", "resume", "--config", 'sandbox_mode="read-only"',
    "--image", "photo", "--config", 'model="test"', "--output-last-message", "out", "s", "-"]);
});

it("rediscovers upgraded binaries, skips broken releases and prefers stable over previews", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-upgrade-"));
  function install(version: string) {
    const dir = path.join(home, "packages", "standalone", "releases", version, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, process.platform === "win32" ? "codex.exe" : "codex");
    fs.writeFileSync(bin, "", { mode: 0o755 });
    return bin;
  }
  try {
    const old = install("0.178.0");
    const bad = install("0.180.0");
    install("0.181.0-alpha.1");
    const select = createCliSelector("auto", async bin => {
      if (bin === bad) throw new Error("bad binary");
      return parseExecHelpCapabilities(MODERN_HELP, "0.178.0");
    }, home);
    expect((await select()).bin).toBe(old);
    const next = install("0.179.0");
    expect((await select()).bin).toBe(next);
    fs.unlinkSync(next);
    expect((await select()).bin).toBe(old);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it("honors long-only exec options and rejects unsupported explicit overrides", async () => {
  const { buildExecCommand } = await import("../src/codex/command-builder.js");
  const caps = parseExecHelpCapabilities("--sandbox\n--config\n--image\n--model\n--output-last-message", null);
  const input = { prompt: "test", sandbox: "read-only" as const, model: "foo" };
  expect(buildExecCommand({ ...input, images: ["file"], reasoningEffort: "high" }, caps, "out").args)
    .toEqual(["exec", "--sandbox", "read-only", "--image", "file", "--model", "foo", "--config",
      'model_reasoning_effort="high"', "--output-last-message", "out", "-"]);
  expect(() => buildExecCommand(input, parseExecHelpCapabilities("--sandbox", null))).toThrow(/model override/);
});

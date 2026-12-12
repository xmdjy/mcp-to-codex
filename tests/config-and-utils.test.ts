import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { loadConfig } from "../src/config.js";
import { CodexMcpError } from "../src/codex/errors.js";
import { createLogger } from "../src/utils/logger.js";
import { validateAllowedPath, validateWorkingDirectory } from "../src/utils/path-guard.js";

describe("loadConfig", () => {
  it("returns sensible defaults when env is empty", () => {
    const cfg = loadConfig({});
    expect(cfg).toEqual({
      codexBin: "codex",
      defaultModel: undefined,
      defaultReasoningEffort: undefined,
      defaultTimeoutSec: 900,
      allowDangerFullAccess: false,
      maxConcurrentJobs: 4,
      defaultWaitSec: 120,
      jobTtlMs: 1800000,
      heartbeatMs: 15000,
      logLevel: "info",
    });
  });

  it("parses valid environment overrides", () => {
    const cfg = loadConfig({
      CODEX_BIN: "/opt/homebrew/bin/codex",
      CODEX_MCP_DEFAULT_MODEL: "gpt-5-codex",
      CODEX_MCP_DEFAULT_REASONING_EFFORT: "xhigh",
      CODEX_MCP_TIMEOUT_SEC: "600",
      CODEX_MCP_ALLOW_DANGER_FULL_ACCESS: "true",
      CODEX_MCP_MAX_CONCURRENT_JOBS: "32",
      CODEX_MCP_DEFAULT_WAIT_SEC: "0",
      CODEX_MCP_JOB_TTL_MS: "60000",
      CODEX_MCP_HEARTBEAT_MS: "5000",
      CODEX_MCP_LOG_LEVEL: "debug",
    });
    expect(cfg).toEqual({
      codexBin: "/opt/homebrew/bin/codex",
      defaultModel: "gpt-5-codex",
      defaultReasoningEffort: "xhigh",
      defaultTimeoutSec: 600,
      allowDangerFullAccess: true,
      maxConcurrentJobs: 32,
      defaultWaitSec: 0,
      jobTtlMs: 60000,
      heartbeatMs: 5000,
      logLevel: "debug",
    });
  });

  it.each([
    ["CODEX_MCP_TIMEOUT_SEC", 10, 1800],
    ["CODEX_MCP_MAX_CONCURRENT_JOBS", 1, 32],
    ["CODEX_MCP_DEFAULT_WAIT_SEC", 0, 120],
    ["CODEX_MCP_JOB_TTL_MS", 60000, 86400000],
  ] as const)("strictly validates %s", (key, min, max) => {
    for (const raw of ["", "120abc", "1.5", "1e2", " 10", String(min - 1), String(max + 1)]) {
      expect(() => loadConfig({ [key]: raw })).toThrow(key);
    }
    for (const value of [min, max]) {
      expect(() => loadConfig({ [key]: String(value) })).not.toThrow();
    }
  });

  it("accepts only literal boolean values", () => {
    const key = "CODEX_MCP_ALLOW_DANGER_FULL_ACCESS";
    expect(loadConfig({ [key]: "false" }).allowDangerFullAccess).toBe(false);
    for (const raw of ["", "1", "TRUE", "yes", "false "]) {
      expect(() => loadConfig({ [key]: raw })).toThrow(key);
    }
  });

  it("ignores unsafe reasoning effort values containing quotes or spaces", () => {
    const cfg = loadConfig({
      CODEX_MCP_DEFAULT_REASONING_EFFORT: 'high"; rm -rf /',
    });
    expect(cfg.defaultReasoningEffort).toBeUndefined();
  });
});

describe("createLogger", () => {
  it("writes only entries at or above configured level to the target stream", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString("utf8"));
        cb();
      },
    });
    const logger = createLogger("warn", stream);
    logger.info("ignored");
    logger.warn("visible", { code: 1 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("[WARN]");
    expect(chunks[0]).toContain("visible");
  });
});

describe("validateWorkingDirectory", () => {
  it("resolves an existing directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-cwd-"));
    try {
      expect(validateWorkingDirectory(dir)).toBe(fs.realpathSync(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws INVALID_CWD for non-existent path", () => {
    expect(() => validateWorkingDirectory("/nonexistent/path/for/mcp-codex")).toThrow(
      CodexMcpError,
    );
    try {
      validateWorkingDirectory("/nonexistent/path/for/mcp-codex");
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_CWD");
    }
  });

  it("throws INVALID_CWD when path is a file instead of a directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-file-"));
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "hi");
    try {
      expect(() => validateWorkingDirectory(file)).toThrow(CodexMcpError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("validates each configured root and denies sibling prefixes and symlink escapes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "roots-"));
  const root = path.join(tmp, "work");
  const sibling = root + "2";
  const file = path.join(root, "image");
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(sibling);
    fs.writeFileSync(file, "");
    const config = (...entries: string[]) =>
      loadConfig({ CODEX_MCP_ALLOWED_ROOTS: entries.join(path.delimiter) });
    for (const invalid of ["", " ", file, file + ".missing"]) {
      expect(() => config(invalid)).toThrow(/CODEX_MCP_ALLOWED_ROOTS/);
      expect(() => config(root, invalid)).toThrow(/CODEX_MCP_ALLOWED_ROOTS/);
    }
    const roots = config(root).allowedRoots;
    expect(validateWorkingDirectory(root, roots)).toBe(fs.realpathSync(root));
    expect(validateAllowedPath(file, roots, "file")).toBe(fs.realpathSync(file));
    expect(validateWorkingDirectory(sibling, config(root, sibling).allowedRoots)).toBe(fs.realpathSync(sibling));
    expect(() => validateAllowedPath(root, roots, "file")).toThrow(CodexMcpError);
    expect(() => validateAllowedPath(file, roots, "directory")).toThrow(CodexMcpError);
    const link = path.join(root, "link");
    fs.symlinkSync(sibling, link, "junction");
    fs.writeFileSync(path.join(sibling, "outside"), "");
    const denied = expect.objectContaining({ code: "POLICY_DENIED" });
    expect(() => validateWorkingDirectory(sibling, roots)).toThrow(denied);
    expect(() => validateAllowedPath(link, roots)).toThrow(denied);
    expect(() => validateAllowedPath(path.join(link, "outside"), roots, "file")).toThrow(denied);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

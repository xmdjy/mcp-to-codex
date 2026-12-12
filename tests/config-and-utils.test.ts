import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { loadConfig } from "../src/config.js";
import { CodexMcpError } from "../src/codex/errors.js";
import { createLogger } from "../src/utils/logger.js";
import { validateWorkingDirectory } from "../src/utils/path-guard.js";

describe("loadConfig", () => {
  it("returns sensible defaults when env is empty", () => {
    const cfg = loadConfig({});
    expect(cfg).toEqual({
      codexBin: "codex",
      defaultModel: undefined,
      defaultReasoningEffort: undefined,
      defaultTimeoutSec: 300,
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
      CODEX_MCP_HEARTBEAT_MS: "5000",
      CODEX_MCP_LOG_LEVEL: "debug",
    });
    expect(cfg).toEqual({
      codexBin: "/opt/homebrew/bin/codex",
      defaultModel: "gpt-5-codex",
      defaultReasoningEffort: "xhigh",
      defaultTimeoutSec: 600,
      heartbeatMs: 5000,
      logLevel: "debug",
    });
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
      expect(validateWorkingDirectory(dir)).toBe(path.resolve(dir));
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

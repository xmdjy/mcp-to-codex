import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpCodexServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/utils/logger.js";
import type { CodexCapabilities } from "../src/codex/capabilities.js";
import type { RunCodexOptions, RunCodexResult } from "../src/codex/runner.js";

const MOCK_CAPS: CodexCapabilities = {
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
};

const silentLogger = createLogger(
  "error",
  new Writable({ write(_c, _e, cb) { cb(); } }),
);

async function setupClientAndServer(
  runImpl: (opts: RunCodexOptions) => Promise<RunCodexResult>,
) {
  const server = createMcpCodexServer({
    config: loadConfig({}),
    logger: silentLogger,
    probeCapabilities: async () => MOCK_CAPS,
    runCommand: runImpl,
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server };
}

describe("MCP Server integration", () => {
  it("lists exactly 3 tools with expected readOnlyHint annotations", async () => {
    const { client } = await setupClientAndServer(async () => ({
      sessionId: "s-1",
      reply: "ok",
      reasoning: [],
      exitCode: 0,
      durationMs: 10,
    }));

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["codex_discuss", "codex_exec", "codex_review"]);

    const discuss = tools.find((t) => t.name === "codex_discuss");
    const exec = tools.find((t) => t.name === "codex_exec");
    const review = tools.find((t) => t.name === "codex_review");

    expect(discuss?.annotations?.readOnlyHint).toBe(true);
    expect(review?.annotations?.readOnlyHint).toBe(true);
    expect(exec?.annotations?.readOnlyHint).toBe(false);
  });

  it("runs codex_discuss without cwd using a temporary directory and cleans it up", async () => {
    let observedCwd = "";
    let observedArgs: string[] = [];
    const { client } = await setupClientAndServer(async (opts) => {
      observedCwd = opts.cwd;
      observedArgs = opts.args;
      expect(fs.existsSync(observedCwd)).toBe(true);
      expect(opts.args).toContain("read-only");
      return {
        sessionId: "disc-1",
        reply: "Two architecture options...",
        reasoning: ["Thought A"],
        exitCode: 0,
        durationMs: 42,
      };
    });

    const result = await client.callTool({
      name: "codex_discuss",
      arguments: {
        prompt: "How should we design the plugin system?",
        perspective: "architect",
        model: "gpt-6.3-astra",
        reasoningEffort: "xhigh",
        includeReasoning: true,
      },
    });

    expect(result.isError).not.toBe(true);
    expect(observedArgs).toContain('model_reasoning_effort="xhigh"');
    expect(observedArgs).toContain("gpt-6.3-astra");
    expect(fs.existsSync(observedCwd)).toBe(false);
    expect(result.structuredContent).toMatchObject({
      sessionId: "disc-1",
      reply: "Two architecture options...",
      reasoning: "Thought A",
      meta: { sandbox: "read-only", codexVersion: "0.174.0" },
    });
  });

  it("returns INVALID_CWD error for codex_exec with nonexistent directory", async () => {
    const { client } = await setupClientAndServer(async () => {
      throw new Error("should not be called");
    });

    const result = await client.callTool({
      name: "codex_exec",
      arguments: {
        prompt: "Fix tests",
        cwd: "/definitely/does/not/exist/12345",
      },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("[INVALID_CWD]");
  });

  it("runs codex_review with default uncommitted target", async () => {
    const tmpDir = fs.mkdtempSync(`${os.tmpdir()}/mcp-codex-rev-`);
    try {
      const { client } = await setupClientAndServer(async (opts) => {
        expect(opts.args).toContain("review");
        expect(opts.args).toContain("--uncommitted");
        return {
          sessionId: "rev-1",
          reply: "No critical issues found.",
          reasoning: [],
          exitCode: 0,
          durationMs: 30,
        };
      });

      const result = await client.callTool({
        name: "codex_review",
        arguments: { cwd: tmpDir },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        sessionId: "rev-1",
        reply: "No critical issues found.",
        meta: { sandbox: "read-only", degradedReviewMode: false },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns INVALID_CWD when codex_discuss receives explicit empty cwd string", async () => {
    const { client } = await setupClientAndServer(async () => {
      throw new Error("should not be called");
    });

    const result = await client.callTool({
      name: "codex_discuss",
      arguments: { prompt: "hi", cwd: "" },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("[INVALID_CWD]");
  });

  it("runs codex_exec with workspace-write and forwards progress notifications", async () => {
    const tmpDir = fs.mkdtempSync(`${os.tmpdir()}/mcp-codex-exec-`);
    try {
      const progressReceived: string[] = [];
      const { client } = await setupClientAndServer(async (opts) => {
        expect(opts.args).toContain("workspace-write");
        opts.onProgress?.({ progress: 1, message: "Editing files" });
        return {
          sessionId: "exec-1",
          reply: "Updated src/app.ts",
          reasoning: [],
          exitCode: 0,
          durationMs: 50,
        };
      });

      const result = await client.callTool(
        {
          name: "codex_exec",
          arguments: {
            prompt: "Update app.ts",
            cwd: tmpDir,
            sandbox: "workspace-write",
          },
        },
        undefined,
        {
          onprogress: (p) => {
            if (p.message) progressReceived.push(p.message);
          },
        },
      );

      expect(result.isError).not.toBe(true);
      expect(progressReceived).toContain("Editing files");
      expect(result.structuredContent).toMatchObject({
        sessionId: "exec-1",
        reply: "Updated src/app.ts",
        meta: { sandbox: "workspace-write" },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

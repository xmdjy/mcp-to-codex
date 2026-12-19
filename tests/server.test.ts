import path from "node:path";
import { describe, it, expect, vi, onTestFinished } from "vitest";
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
  config = loadConfig({}),
) {
  const server = createMcpCodexServer({
    config,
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

function mockDiscussionHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "discussion-home-"));
  const spy = vi.spyOn(os, "homedir").mockReturnValue(home);
  onTestFinished(() => {
    spy.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return path.join(home, ".mcp-to-codex", "discuss");
}

describe("MCP Server integration", () => {
  it("lists exactly 6 tools with expected annotations", async () => {
    const { client } = await setupClientAndServer(async () => ({
      sessionId: "s-1",
      reply: "ok",
      reasoning: [],
      exitCode: 0,
      durationMs: 10,
    }));

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["codex_discuss", "codex_exec", "codex_job", "codex_models", "codex_review", "codex_status"]);

    const discuss = tools.find((t) => t.name === "codex_discuss");
    const exec = tools.find((t) => t.name === "codex_exec");
    const review = tools.find((t) => t.name === "codex_review");

    for (const tool of [discuss, exec, review]) {
      expect(tool?.annotations?.openWorldHint).toBe(true);
    }
    expect(discuss?.annotations?.readOnlyHint).toBe(true);
    expect(review?.annotations?.readOnlyHint).toBe(true);
    expect(exec?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find(t => t.name === "codex_job")?.annotations).toEqual({
      readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false,
    });
  });

  it("reuses the private discussion directory outside allowedRoots when cwd is omitted", async () => {
    const directory = mockDiscussionHome();
    const observed: string[] = [];
    let observedArgs: string[] = [];
    const { client } = await setupClientAndServer(async (opts) => {
      observed.push(opts.cwd);
      observedArgs = opts.args;
      expect(fs.existsSync(opts.cwd)).toBe(true);
      expect(opts.args).toContain(observed.length === 1 ? "read-only" : 'sandbox_mode="read-only"');
      return {
        sessionId: "disc-1",
        reply: "Two architecture options...",
        reasoning: ["Thought A"],
        exitCode: 0,
        durationMs: 42,
      };
    }, loadConfig({ CODEX_MCP_ALLOWED_ROOTS: process.cwd() }));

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
    expect(fs.readdirSync(directory)).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    const followUp = await client.callTool({
      name: "codex_discuss", arguments: { prompt: "Continue", sessionId: "disc-1" },
    });
    expect(followUp.isError).not.toBe(true);
    expect(observed).toEqual([directory, directory]);
    expect(fs.existsSync(directory)).toBe(true);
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

  it("shows the review fallback reason in Markdown and metadata across job reads", async () => {
    const { client } = await setupClientAndServer(async () => ({ ...success, sessionId: "rev-2" }));
    const result = await client.callTool({
      name: "codex_review", arguments: { cwd: ".", prompt: "Focus on tests" },
    });
    expect(result.structuredContent).toMatchObject({
      reply: "finished",
      meta: { degradedReviewMode: true, degradationReason: "TARGET_WITH_CUSTOM_PROMPT" },
    });
    expect(result.content).toEqual([{
      type: "text",
      text: expect.stringMatching(/^> Note: Executed via read-only codex exec fallback \(TARGET_WITH_CUSTOM_PROMPT\)\.\n\n/),
    }]);
    expect(await client.callTool({
      name: "codex_job", arguments: { jobId: result.structuredContent?.jobId },
    })).toEqual(result);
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

const success = { sessionId: null, reply: "finished", reasoning: [], exitCode: 0, durationMs: 5 };

it("keeps discussion cwd after background completion and supports repeated reads", async () => {
  const gate = Promise.withResolvers<RunCodexResult>();
  mockDiscussionHome();
  const started = Promise.withResolvers<string>();
  const { client } = await setupClientAndServer(async ({ cwd }) => {
    started.resolve(cwd);
    return gate.promise;
  });
  const first = await client.callTool({ name: "codex_discuss", arguments: { prompt: "hi", waitSec: 0 } });
  const jobId = first.structuredContent?.jobId;
  expect(first).toMatchObject({ isError: false, structuredContent: {
    state: "running", nextAction: "codex_job", suggestedArgs: { jobId, action: "wait", waitSec: 30 },
  } });
  const cwd = await started.promise;
  expect(fs.existsSync(cwd)).toBe(true);
  const job = (args: Record<string, unknown>) => client.callTool({ name: "codex_job", arguments: { jobId, ...args } });
  for (const action of ["cancel", "status"]) {
    expect((await job({ action, waitSec: 0 })).structuredContent).toMatchObject({ error: { code: "INVALID_ARGS" } });
  }
  expect((await job({ action: "status" })).structuredContent).toMatchObject({ state: "running" });
  gate.resolve(success);
  const done = await job({});
  expect(done.structuredContent).toMatchObject({ state: "completed", reply: "finished" });
  expect(fs.existsSync(cwd)).toBe(true);
  expect(await job({ action: "cancel" })).toEqual(done);
}, 2000);

it("denies full access by default before launching Codex", async () => {
  let runs = 0;
  const { client } = await setupClientAndServer(async () => { runs++; return success; });
  const denied = await client.callTool({ name: "codex_exec", arguments: {
    cwd: ".", prompt: "hi", sandbox: "danger-full-access", waitSec: 0,
  } });
  expect(denied).toMatchObject({ isError: true, structuredContent: { error: { code: "POLICY_DENIED", message: expect.any(String) } } });
  expect(runs).toBe(0);
});

it("cancels a background review through codex_job", async () => {
  const { client } = await setupClientAndServer(async ({ signal }) => {
    await new Promise(resolve => signal!.addEventListener("abort", resolve));
    return success;
  });
  const first = await client.callTool({ name: "codex_review", arguments: { cwd: ".", waitSec: 0 } });
  const jobId = first.structuredContent?.jobId;
  const cancel = await client.callTool({ name: "codex_job", arguments: { jobId, action: "cancel" } });
  expect(cancel.structuredContent).toMatchObject({ state: "cancelled", error: { code: "CANCELLED" } });
}, 2000);

it("applies configured wait and sandbox opt-in, and exposes admission errors across tools", async () => {
  const gate = Promise.withResolvers<RunCodexResult>();
  const { client, server } = await setupClientAndServer(async () => gate.promise, {
    ...loadConfig({}), defaultWaitSec: 0, allowDangerFullAccess: true, maxConcurrentJobs: 1,
  });
  const exec = (args: Record<string, unknown>) => client.callTool({
    name: "codex_exec", arguments: { prompt: "hi", cwd: ".", ...args },
  });
  try {
    const first = await exec({ sessionId: "session", sandbox: "danger-full-access" });
    expect(first.structuredContent).toMatchObject({ state: "running" });
    const sameSession = await client.callTool({
      name: "codex_discuss", arguments: { prompt: "hi", sessionId: " session " },
    });
    expect(sameSession.structuredContent).toMatchObject({ error: { code: "SESSION_BUSY" } });
    expect((await exec({ sandbox: "workspace-write", cwd: process.cwd() })).structuredContent)
      .toMatchObject({ error: { code: "WORKSPACE_BUSY" } });
    expect((await exec({ sandbox: "workspace-write", worktree: true })).structuredContent)
      .toMatchObject({ error: { code: "BUSY" } });
  } finally {
    gate.resolve(success);
    await server.close();
  }
});

it("aborts an initial request cancelled before handoff", async () => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const { client } = await setupClientAndServer(async ({ signal }) => {
    signal!.addEventListener("abort", () => stopped.resolve());
    started.resolve();
    await stopped.promise;
    return success;
  });
  const controller = new AbortController();
  const pending = client.callTool({ name: "codex_exec", arguments: { prompt: "hi", cwd: "." } },
    undefined, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toThrow();
  await stopped.promise;
});

it("does not abort after handoff until the server closes", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const { client, server } = await setupClientAndServer(async ({ signal }) => {
    started.resolve(signal!);
    await new Promise(resolve => signal!.addEventListener("abort", resolve));
    return success;
  });
  const initial = new AbortController();
  const first = await client.callTool({ name: "codex_exec", arguments: { prompt: "hi", cwd: ".", waitSec: 0 } },
    undefined, { signal: initial.signal });
  initial.abort();
  const signal = await started.promise;
  const poll = new AbortController();
  const jobId = first.structuredContent?.jobId as string;
  const pending = client.callTool({ name: "codex_job", arguments: { jobId } }, undefined, { signal: poll.signal });
  await new Promise<void>(resolve => setImmediate(resolve));
  poll.abort();
  await expect(pending).rejects.toThrow();
  const status = await client.callTool({ name: "codex_job", arguments: { jobId, action: "status" } });
  expect(status.structuredContent).toMatchObject({ state: "running" });
  expect(signal.aborted).toBe(false);
  await server.close();
  expect(signal.aborted).toBe(true);
  expect(server.jobs.status(jobId).state).toBe("cancelled");
});

it("checks all tools before launch and resolves attachments relative to the job cwd", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "policy-"));
  const calls: string[][] = [];
  const { client } = await setupClientAndServer(async opts => {
    calls.push(opts.args);
    return success;
  }, loadConfig({ CODEX_MCP_ALLOWED_ROOTS: cwd }));
  try {
    const outside = path.dirname(cwd);
    const image = path.join(cwd, "image.png");
    fs.writeFileSync(image, "");
    for (const name of ["codex_discuss", "codex_review", "codex_exec"]) {
      const result = await client.callTool({ name, arguments: { cwd: outside, prompt: "hi" } });
      expect(result.structuredContent).toMatchObject({ error: { code: "POLICY_DENIED" } });
    }
    for (const extra of [{ addDirs: [".."] }, { images: [process.execPath] }]) {
      const result = await client.callTool({ name: "codex_exec", arguments: { cwd, prompt: "hi", ...extra } });
      expect(result.structuredContent).toMatchObject({ error: { code: "POLICY_DENIED" } });
    }
    expect(calls).toHaveLength(0);
    await client.callTool({ name: "codex_exec", arguments: {
      cwd, prompt: "hi", addDirs: ["."], images: ["image.png"],
    } });
    expect(calls[0]).toEqual(expect.arrayContaining([fs.realpathSync(cwd), fs.realpathSync(image)]));
  } finally {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

import { describe, it, expect, vi } from "vitest";
import * as crossSpawn from "cross-spawn";
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { MAX_PROMPT_BYTES, MAX_REPLY_BYTES, MAX_STDERR_BYTES } from "../src/config.js";
import { runCodexCommand, type RunCodexOptions } from "../src/codex/runner.js";
import { createLogger } from "../src/utils/logger.js";
import { CodexMcpError } from "../src/codex/errors.js";

vi.mock("cross-spawn", { spy: true });

const silentLogger = createLogger(
  "error",
  new Writable({ write(_c, _e, cb) { cb(); } }),
);

function makeMockScript(body: string): { dir: string; script: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-mock-"));
  const script = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(script, body, "utf8");
  return { dir, script };
}

describe("runCodexCommand", () => {
  it("pipes stdin prompt, parses JSONL, and emits progress", async () => {
    const { dir, script } = makeMockScript(`
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => (input += c));
      process.stdin.on("end", () => {
        console.log(JSON.stringify({ type: "thread.started", thread_id: "t-1" }));
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Echo: " + input.trim() } }));
      });
    `);
    try {
      const progressEvents: string[] = [];
      const res = await runCodexCommand({
        codexBin: process.execPath,
        args: [script],
        cwd: dir,
        stdinPrompt: "Hello Codex",
        timeoutSec: 10,
        heartbeatMs: 5000,
        onProgress: (p) => progressEvents.push(p.message),
        logger: silentLogger,
      });
      expect(res.sessionId).toBe("t-1");
      expect(res.reply).toBe("Echo: Hello Codex");
      expect(res.exitCode).toBe(0);
      expect(progressEvents.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to -o output file when JSONL has no agent_message and cleans up temp file", async () => {
    const { dir, script } = makeMockScript(`
      import fs from "node:fs";
      const outPath = process.argv[2];
      fs.writeFileSync(outPath, "Recovered from file", "utf8");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-2" }));
    `);
    const outFile = path.join(dir, "last-message.txt");
    try {
      const res = await runCodexCommand({
        codexBin: process.execPath,
        args: [script, outFile],
        cwd: dir,
        outputLastMessageFile: outFile,
        timeoutSec: 10,
        heartbeatMs: 5000,
        logger: silentLogger,
      });
      expect(res.reply).toBe("Recovered from file");
      expect(fs.existsSync(outFile)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles immediate exit without crashing on stdin EPIPE", async () => {
    const { dir, script } = makeMockScript(`
      process.stderr.write("not logged in\\n");
      process.exit(1);
    `);
    try {
      await expect(
        runCodexCommand({
          codexBin: process.execPath,
          args: [script],
          cwd: dir,
          stdinPrompt: "x".repeat(65536),
          timeoutSec: 10,
          heartbeatMs: 5000,
          logger: silentLogger,
        }),
      ).rejects.toMatchObject({ code: "AUTH_REQUIRED" } satisfies Partial<CodexMcpError>);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits heartbeat progress and terminates cleanly on timeout with partial sessionId", async () => {
    const { dir, script } = makeMockScript(`
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-timeout" }));
      setTimeout(() => {}, 30000);
    `);
    try {
      const heartbeats: string[] = [];
      let caught: CodexMcpError | null = null;
      try {
        await runCodexCommand({
          codexBin: process.execPath,
          args: [script],
          cwd: dir,
          timeoutSec: 1,
          heartbeatMs: 250,
          onProgress: (p) => heartbeats.push(p.message),
          logger: silentLogger,
        });
      } catch (err) {
        caught = err as CodexMcpError;
      }
      expect(caught).toBeInstanceOf(CodexMcpError);
      expect(caught?.code).toBe("TIMEOUT");
      expect(caught?.details?.sessionId).toBe("t-timeout");
      expect(heartbeats.some((m) => m.includes("still running"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns CODEX_NOT_FOUND when binary does not exist", async () => {
    await expect(
      runCodexCommand({
        codexBin: "/nonexistent/codex-bin-xyz",
        args: [],
        cwd: os.tmpdir(),
        timeoutSec: 5,
        heartbeatMs: 5000,
        logger: silentLogger,
      }),
    ).rejects.toMatchObject({ code: "CODEX_NOT_FOUND" } satisfies Partial<CodexMcpError>);
  });

  it("preserves JSONL error details even when stderr contains WARNING lines", async () => {
    const { dir, script } = makeMockScript(`
      process.stderr.write("WARNING: could not create PATH aliases\\n");
      console.log(JSON.stringify({ type: "turn.failed", error: { message: "Invalid API key" } }));
      process.exit(1);
    `);
    try {
      let caught: CodexMcpError | null = null;
      try {
        await runCodexCommand({
          codexBin: process.execPath,
          args: [script],
          cwd: dir,
          timeoutSec: 10,
          heartbeatMs: 5000,
          logger: silentLogger,
        });
      } catch (err) {
        caught = err as CodexMcpError;
      }
      expect(caught?.code).toBe("CODEX_EXEC_FAILED");
      expect(caught?.message).toContain("Invalid API key");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels execution via AbortSignal and returns CANCELLED with partial sessionId", async () => {
    const { dir, script } = makeMockScript(`
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-abort" }));
      setTimeout(() => {}, 30000);
    `);
    const controller = new AbortController();
    try {
      const promise = runCodexCommand({
        codexBin: process.execPath,
        args: [script],
        cwd: dir,
        timeoutSec: 10,
        heartbeatMs: 5000,
        signal: controller.signal,
        onProgress: () => controller.abort(),
        logger: silentLogger,
      });
      await expect(promise).rejects.toMatchObject({
        code: "CANCELLED",
        details: { sessionId: "t-abort" },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("execution limits and result precedence", () => {
  async function run(body: string, options: Partial<RunCodexOptions> = {}) {
    const { dir, script } = makeMockScript(body);
    const file = path.join(dir, "reply");
    try {
      return await runCodexCommand({
        codexBin: process.execPath, args: [script, file], cwd: dir,
        outputLastMessageFile: file, timeoutSec: 5, heartbeatMs: 5000,
        logger: silentLogger, ...options,
      });
    } finally {
      const leftover = fs.existsSync(file);
      fs.rmSync(dir, { recursive: true, force: true });
      expect(leftover).toBe(false);
    }
  }

  const oversizedFile = `
    import fs from "node:fs";
    fs.writeFileSync(process.argv[2], "界".repeat(${Math.ceil(MAX_REPLY_BYTES / 3)}));
  `;
  const failed = 'console.log(JSON.stringify({ type: "turn.failed", message: "quota" }));';

  it("rejects oversized UTF-8 prompts before spawning", async () => {
    await expect(run("", {
      codexBin: "/nonexistent/codex", stdinPrompt: "界".repeat(Math.ceil(MAX_PROMPT_BYTES / 3)),
    })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });

  it("prefers the file over JSONL and passes through reasoning opt-in", async () => {
    const body = `
      import fs from "node:fs";
      fs.writeFileSync(process.argv[2], "final");
      console.log(JSON.stringify({ msg: { type: "agent_message", text: "partial" } }));
      console.log(JSON.stringify({ msg: { type: "agent_reasoning", text: "step" } }));
    `;
    await expect(run(body)).resolves.toMatchObject({ reply: "final", reasoning: [] });
    await expect(run(body, { includeReasoning: true })).resolves.toMatchObject({
      reply: "final", reasoning: ["step"],
    });
  });

  it("treats turn.failed as fatal even with exit 0 and an oversized file", async () => {
    await expect(run(oversizedFile + failed)).rejects.toMatchObject({
      code: "CODEX_EXEC_FAILED", message: expect.stringContaining("quota"),
    });
  });

  it("prioritizes cancellation over failure and file size", async () => {
    const controller = new AbortController();
    await expect(run(oversizedFile + failed + "setTimeout(() => {}, 10000);", {
      signal: controller.signal, onProgress: () => controller.abort(),
    })).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it.each([oversizedFile, `console.log("x".repeat(${MAX_REPLY_BYTES + 1}));`])(
    "prioritizes output limits over nonzero exit", async (body) => {
      await expect(run(body + "process.exitCode = 1;")).rejects.toMatchObject({
        code: "OUTPUT_LIMIT_EXCEEDED",
      });
    },
  );

  it.skipIf(process.platform === "win32")("signals the detached group on cancellation", async () => {
    const controller = new AbortController();
    const kill = vi.spyOn(process, "kill");
    try {
      const result = run(`
        console.log(JSON.stringify({ type: "thread.started", thread_id: String(process.pid) }));
        setTimeout(() => {}, 5000);
      `, { signal: controller.signal, onProgress: () => controller.abort() });
      const err = await result.catch((error: CodexMcpError) => error);
      expect(err).toMatchObject({ code: "CANCELLED" });
      expect(kill).toHaveBeenCalledWith(-Number((err as CodexMcpError).details?.sessionId), "SIGTERM");
    } finally {
      kill.mockRestore();
    }
  });

  it("waits for Windows taskkill before falling back to child.kill", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const controller = new AbortController();
    const child = Object.assign(new ChildProcess(), {
      pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: vi.fn(() => { child.emit("close", null); return true; }),
    });
    const killer = new ChildProcess();
    const spawn = vi.mocked(crossSpawn.spawn).mockReturnValueOnce(child).mockReturnValueOnce(killer);
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const result = run("", { signal: controller.signal });
      controller.abort();
      expect(spawn).toHaveBeenLastCalledWith("taskkill", ["/pid", "123", "/T", "/F"], expect.anything());
      expect(child.kill).not.toHaveBeenCalled();
      killer.emit("close", 1);
      await expect(result).rejects.toMatchObject({ code: "CANCELLED" });
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "platform", platform);
      spawn.mockRestore();
    }
  });

  it("bounds stderr without cutting UTF-8 characters", async () => {
    await expect(run(`
      process.stderr.write("界".repeat(${MAX_STDERR_BYTES}));
      process.exitCode = 1;
    `)).rejects.toMatchObject({
      message: expect.stringMatching(new RegExp("界{" + Math.floor(MAX_STDERR_BYTES / 3) + "}$")),
    });
  });
});

it("counts idle time independently of progress heartbeats", async () => {
  const { dir, script } = makeMockScript("setTimeout(() => {}, 5000)");
  try {
    await expect(runCodexCommand({ codexBin: process.execPath, args: [script], cwd: dir,
      timeoutSec: 5, idleTimeoutSec: 0.3, heartbeatMs: 100, onProgress: () => {}, logger: silentLogger,
    })).rejects.toMatchObject({ code: "IDLE_TIMEOUT" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

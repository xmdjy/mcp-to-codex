import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { runCodexCommand } from "../src/codex/runner.js";
import { createLogger } from "../src/utils/logger.js";
import { CodexMcpError } from "../src/codex/errors.js";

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
      ).rejects.toMatchObject({ code: "CODEX_EXEC_FAILED" } satisfies Partial<CodexMcpError>);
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

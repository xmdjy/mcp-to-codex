import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("stdio reconnect, model discovery, alias, concurrent wait and persisted result", {
  skip: process.platform === "win32", timeout: 20000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "codex-stdio-"));
  const bin = join(home, "codex");
  writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("codex-cli 0.179.0");
else if (args[0] === "login") console.error("Logged in using ChatGPT");
else if (args.includes("--help")) console.log("--json\\n--sandbox\\n--model\\n--skip-git-repo-check");
else if (args[0] === "app-server") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id) console.log(JSON.stringify({ id, result: method === "initialize" ? {} : {
      data: [{ model: "gpt-6.3-astra" }, { model: "hidden", hidden: true }]
    }}));
  });
} else {
  if (args[args.indexOf("--model") + 1] !== "gpt-6.3-astra") process.exit(2);
  console.log(JSON.stringify({ type: "thread.started", thread_id: "persist-me" }));
  setTimeout(() => console.log(JSON.stringify({
    type: "item.completed", item: { type: "agent_message", text: "OK" }
  })), 800);
}
`, { mode: 0o700 });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    rmSync(home, { recursive: true, force: true });
  });
  async function connect() {
    const c = new Client({ name: "probe", version: "1" });
    clients.push(c);
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")],
      env: { HOME: home, CODEX_HOME: home, CODEX_BIN: bin, CODEX_MCP_DEFAULT_WAIT_SEC: "5" } }));
    return c;
  }
  const first = await connect();
  const call = async (c, name, args = {}) => (await c.callTool({ name, arguments: args })).structuredContent;
  assert.equal((await call(first, "codex_status")).login, "signed_in");
  assert.deepEqual((await call(first, "codex_models")).models, ["gpt-6.3-astra"]);
  const task = await call(first, "codex_discuss", { model: "gpt-6.3", prompt: "test", waitSec: 0 });
  assert.equal(task.suggestedArgs.waitSec, 5);
  const close = first.close();
  const peer = await connect();
  const done = await call(peer, "codex_job", task.suggestedArgs);
  assert.equal(done.reply, "OK");
  assert.equal(done.sessionId, "persist-me");
  await close;
  assert.deepEqual(await call(await connect(), "codex_job", { jobId: task.jobId, action: "status" }), done);
});

# mcp-to-codex Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a multi-version compatible TypeScript MCP Server (`stdio`) exposing `codex_discuss`, `codex_exec`, and `codex_review` so Gemini (Antigravity and `agy` CLI) can collaborate with and delegate work to local OpenAI Codex CLI.

**Architecture:** The server uses `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport`) and `zod` for tool schemas. Each tool delegates to a clean pipeline: runtime capability probing (`capabilities.ts`) → pure CLI argument construction (`command-builder.ts`) → subprocess execution with stdin prompt piping, MCP `progress` heartbeats, and timeout cleanup (`runner.ts`) → multi-version tolerant JSONL parsing (`jsonl-parser.ts`) with `-o` file fallback.

**Tech Stack:** TypeScript (ESM, `NodeNext`), Node.js >= 20 (tested on Node.js 24), `@modelcontextprotocol/sdk`, `zod`, `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-10-mcp-to-codex-design.md`

## Global Constraints

- Language/Runtime: TypeScript (ESM, `NodeNext`), Node.js >= 20.
- Transport purity: MCP `stdio` uses `stdout` exclusively for JSON-RPC; all server logs MUST go to `stderr`.
- Subprocess safety: Always use `spawn(codexBin, argv, { cwd, shell: false })` and pipe prompts via `stdin` (`-`) when supported.
- Permission boundaries: `codex_discuss` and `codex_review` are locked to `read-only` with `readOnlyHint: true`; `codex_exec` defaults to `read-only`.
- Multi-version compatibility: Never hardcode `0.174.0`-only flags without checking `CodexCapabilities`; degrade gracefully where possible and return `UNSUPPORTED_BY_CODEX_VERSION` for explicitly requested unsupported features.
- Unified error codes: `CODEX_NOT_FOUND`, `INVALID_CWD`, `INVALID_ARGS`, `UNSUPPORTED_BY_CODEX_VERSION`, `TIMEOUT`, `CANCELLED`, `CODEX_EXEC_FAILED`.

## Review Focus

1. **Non-JSON `WARNING:` lines on stdout before/between JSONL** (observed directly on local `codex-cli 0.174.0`) — must be ignored cleanly without breaking JSONL parsing (tested in Task 4).
2. **Multi-byte UTF-8 (Chinese) characters split across stdout chunk boundaries** — must decode cleanly without `U+FFFD` corruption (tested in Task 4).
3. **`EPIPE` on `child.stdin` if `codex` exits immediately before reading stdin** — must not crash the MCP Server with an uncaught error; must surface `CODEX_EXEC_FAILED` cleanly (tested in Task 5).
4. **Empty JSONL assistant reply when `-o <tmpFile>` has the final message** — must fall back to the `-o` file and clean up the temp file even on failure (tested in Task 5).
5. **`codex_discuss` called without `cwd`** — must create an isolated empty temp directory, pass `--skip-git-repo-check` when supported, and remove the temp directory after completion (tested in Task 6).

---

### Task 1: Project Scaffolding, Config, Errors, Logger & Path Guard

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `.gitignore`
- Create: `src/config.ts`
- Create: `src/codex/errors.ts`
- Create: `src/utils/logger.ts`
- Create: `src/utils/path-guard.ts`
- Test: `tests/config-and-utils.test.ts`

**Interfaces:**
- Consumes: Node.js built-ins (`node:fs`, `node:path`).
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): ServerConfig`
  - `ServerConfig`: `{ codexBin: string; defaultModel?: string; defaultReasoningEffort?: "low" | "medium" | "high"; defaultTimeoutSec: number; heartbeatMs: number; logLevel: LogLevel }`
  - `CodexMcpErrorCode`: `"CODEX_NOT_FOUND" | "INVALID_CWD" | "INVALID_ARGS" | "UNSUPPORTED_BY_CODEX_VERSION" | "TIMEOUT" | "CANCELLED" | "CODEX_EXEC_FAILED"`
  - `CodexMcpError extends Error` with `code: CodexMcpErrorCode`, `details?: Record<string, unknown>`
  - `createLogger(level: LogLevel, stream?: NodeJS.WritableStream): Logger`
  - `validateWorkingDirectory(cwd: string): string` (returns resolved absolute path or throws `CodexMcpError("INVALID_CWD", ...)`)

- [ ] **Step 1: Create project config files (`package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`) and install dependencies**

Create `package.json`:
```json
{
  "name": "mcp-to-codex",
  "version": "0.1.0",
  "description": "MCP server enabling Gemini (Antigravity & agy CLI) to collaborate with and delegate work to local OpenAI Codex CLI",
  "type": "module",
  "main": "dist/index.js",
  "bin": {
    "mcp-to-codex": "dist/index.js"
  },
  "files": [
    "dist",
    "README.md"
  ],
  "engines": {
    "node": ">=20.0.0"
  },
  "scripts": {
    "build": "tsc",
    "dev": "tsc --watch",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.25.0",
    "zod": "^3.24.0"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "typescript": "^5.7.0",
    "vitest": "^3.0.0"
  }
}
```

Create `tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "declaration": true,
    "sourceMap": true
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

Create `vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
```

Create `.gitignore`:
```text
node_modules/
dist/
coverage/
*.log
.DS_Store
```

Run: `npm install`
Expected: `node_modules/` created and `package-lock.json` generated with exit code 0.

- [ ] **Step 2: Write the failing test (`tests/config-and-utils.test.ts`)**

```ts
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
      CODEX_MCP_DEFAULT_REASONING_EFFORT: "high",
      CODEX_MCP_TIMEOUT_SEC: "600",
      CODEX_MCP_HEARTBEAT_MS: "5000",
      CODEX_MCP_LOG_LEVEL: "debug",
    });
    expect(cfg).toEqual({
      codexBin: "/opt/homebrew/bin/codex",
      defaultModel: "gpt-5-codex",
      defaultReasoningEffort: "high",
      defaultTimeoutSec: 600,
      heartbeatMs: 5000,
      logLevel: "debug",
    });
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
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run tests/config-and-utils.test.ts`
Expected: FAIL (cannot find modules `../src/config.js`, etc.).

- [ ] **Step 4: Implement `src/codex/errors.ts`, `src/config.ts`, `src/utils/logger.ts`, and `src/utils/path-guard.ts`**

Create `src/codex/errors.ts`:
```ts
export type CodexMcpErrorCode =
  | "CODEX_NOT_FOUND"
  | "INVALID_CWD"
  | "INVALID_ARGS"
  | "UNSUPPORTED_BY_CODEX_VERSION"
  | "TIMEOUT"
  | "CANCELLED"
  | "CODEX_EXEC_FAILED";

export class CodexMcpError extends Error {
  public readonly code: CodexMcpErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: CodexMcpErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CodexMcpError";
    this.code = code;
    this.details = details;
  }
}
```

Create `src/config.ts`:
```ts
export type ReasoningEffort = "low" | "medium" | "high";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface ServerConfig {
  codexBin: string;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultTimeoutSec: number;
  heartbeatMs: number;
  logLevel: LogLevel;
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high"]);
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const effortRaw = env.CODEX_MCP_DEFAULT_REASONING_EFFORT?.trim() as
    | ReasoningEffort
    | undefined;
  const logRaw = env.CODEX_MCP_LOG_LEVEL?.trim() as LogLevel | undefined;

  return {
    codexBin: env.CODEX_BIN?.trim() || "codex",
    defaultModel: env.CODEX_MCP_DEFAULT_MODEL?.trim() || undefined,
    defaultReasoningEffort:
      effortRaw && VALID_EFFORTS.has(effortRaw) ? effortRaw : undefined,
    defaultTimeoutSec: parsePositiveInt(env.CODEX_MCP_TIMEOUT_SEC, 300),
    heartbeatMs: parsePositiveInt(env.CODEX_MCP_HEARTBEAT_MS, 15000),
    logLevel: logRaw && VALID_LOG_LEVELS.has(logRaw) ? logRaw : "info",
  };
}
```

Create `src/utils/logger.ts`:
```ts
import type { LogLevel } from "../config.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(
  level: LogLevel = "info",
  stream: NodeJS.WritableStream = process.stderr,
): Logger {
  const threshold = LEVEL_RANK[level];

  const write = (
    entryLevel: LogLevel,
    message: string,
    meta?: Record<string, unknown>,
  ): void => {
    if (LEVEL_RANK[entryLevel] < threshold) return;
    const ts = new Date().toISOString();
    const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
    stream.write(`${ts} [${entryLevel.toUpperCase()}] ${message}${suffix}\n`);
  };

  return {
    debug: (m, meta) => write("debug", m, meta),
    info: (m, meta) => write("info", m, meta),
    warn: (m, meta) => write("warn", m, meta),
    error: (m, meta) => write("error", m, meta),
  };
}
```

Create `src/utils/path-guard.ts`:
```ts
import fs from "node:fs";
import path from "node:path";
import { CodexMcpError } from "../codex/errors.js";

export function validateWorkingDirectory(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    throw new CodexMcpError("INVALID_CWD", "Working directory (cwd) cannot be empty.");
  }
  const resolved = path.resolve(trimmed);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new CodexMcpError(
      "INVALID_CWD",
      `Working directory does not exist: ${resolved}`,
      { cwd: resolved },
    );
  }
  if (!stat.isDirectory()) {
    throw new CodexMcpError(
      "INVALID_CWD",
      `Working directory path is not a directory: ${resolved}`,
      { cwd: resolved },
    );
  }
  return resolved;
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run tests/config-and-utils.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts .gitignore src/ tests/config-and-utils.test.ts
git commit -m "chore: scaffold TypeScript project with config, errors, logger, and path guard"
```

---

### Task 2: Multi-Version Capability Probing (`src/codex/capabilities.ts`)

**Files:**
- Create: `src/codex/capabilities.ts`
- Test: `tests/capabilities.test.ts`

**Interfaces:**
- Consumes: `CodexMcpError` from `src/codex/errors.ts`.
- Produces:
  - `CodexCapabilities`:
    ```ts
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
    ```
  - `parseCodexVersion(output: string): string | null`
  - `parseExecHelpCapabilities(helpOutput: string, version: string | null): CodexCapabilities`
  - `probeCodexCapabilities(codexBin: string, execHelper?: HelpCommandRunner): Promise<CodexCapabilities>`
  - `clearCapabilitiesCache(): void`

- [ ] **Step 1: Write the failing test (`tests/capabilities.test.ts`)**

```ts
import { describe, it, expect, beforeEach } from "vitest";
import {
  parseCodexVersion,
  parseExecHelpCapabilities,
  probeCodexCapabilities,
  clearCapabilitiesCache,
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/capabilities.test.ts`
Expected: FAIL (cannot find module `../src/codex/capabilities.js`).

- [ ] **Step 3: Implement `src/codex/capabilities.ts`**

```ts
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

function hasSubcommand(helpOutput: string, name: string): boolean {
  const pattern = new RegExp(`^\\s{2,}${name}\\s+`, "m");
  return pattern.test(helpOutput);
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/capabilities.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/codex/capabilities.ts tests/capabilities.test.ts
git commit -m "feat: add multi-version Codex CLI capability probing with cache"
```

---

### Task 3: Multi-Version Command Builder (`src/codex/command-builder.ts`)

**Files:**
- Create: `src/codex/command-builder.ts`
- Test: `tests/command-builder.test.ts`

**Interfaces:**
- Consumes:
  - `CodexCapabilities` from `src/codex/capabilities.ts`
  - `CodexMcpError` from `src/codex/errors.ts`
  - `ReasoningEffort` from `src/config.ts`
- Produces:
  - `SandboxMode`: `"read-only" | "workspace-write" | "danger-full-access"`
  - `BuiltCodexCommand`:
    ```ts
    export interface BuiltCodexCommand {
      args: string[];
      stdinPrompt?: string;
      sandbox: SandboxMode;
      degradedReviewMode: boolean;
      usesOutputLastMessage: boolean;
    }
    ```
  - `buildDiscussCommand(input: DiscussCommandInput, caps: CodexCapabilities, outputFile?: string): BuiltCodexCommand`
  - `buildExecCommand(input: ExecCommandInput, caps: CodexCapabilities, outputFile?: string): BuiltCodexCommand`
  - `buildReviewCommand(input: ReviewCommandInput, caps: CodexCapabilities, outputFile?: string): BuiltCodexCommand`

- [ ] **Step 1: Write the failing test (`tests/command-builder.test.ts`)**

```ts
import { describe, it, expect } from "vitest";
import type { CodexCapabilities } from "../src/codex/capabilities.js";
import {
  buildDiscussCommand,
  buildExecCommand,
  buildReviewCommand,
} from "../src/codex/command-builder.js";
import { CodexMcpError } from "../src/codex/errors.js";

const MODERN_CAPS: CodexCapabilities = {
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

const LEGACY_CAPS: CodexCapabilities = {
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
};

describe("buildDiscussCommand", () => {
  it("locks read-only and prepends perspective on new discussion", () => {
    const cmd = buildDiscussCommand(
      {
        prompt: "Compare event sourcing vs CRUD",
        perspective: "devil's advocate",
        model: "gpt-5",
        reasoningEffort: "high",
        skipGitRepoCheck: true,
      },
      MODERN_CAPS,
      "/tmp/out.txt",
    );
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args).toContain("--json");
    expect(cmd.args).toContain("-s");
    expect(cmd.args).toContain("read-only");
    expect(cmd.args).toContain("--skip-git-repo-check");
    expect(cmd.args).toContain("-o");
    expect(cmd.args).toContain("/tmp/out.txt");
    expect(cmd.args.at(-1)).toBe("-");
    expect(cmd.stdinPrompt).toContain("devil's advocate");
    expect(cmd.stdinPrompt).toContain("Compare event sourcing vs CRUD");
  });

  it("uses codex exec fork when forkFromSessionId is provided", () => {
    const cmd = buildDiscussCommand(
      { prompt: "Try an alternative", forkFromSessionId: "sess-123" },
      MODERN_CAPS,
    );
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "fork"]);
    expect(cmd.args).toContain('sandbox_mode="read-only"');
    expect(cmd.args.slice(-2)).toEqual(["sess-123", "-"]);
  });

  it("rejects both sessionId and forkFromSessionId", () => {
    expect(() =>
      buildDiscussCommand(
        { prompt: "hi", sessionId: "a", forkFromSessionId: "b" },
        MODERN_CAPS,
      ),
    ).toThrow(CodexMcpError);
  });

  it("throws UNSUPPORTED_BY_CODEX_VERSION when forking on legacy CLI", () => {
    expect(() =>
      buildDiscussCommand(
        { prompt: "hi", forkFromSessionId: "a" },
        LEGACY_CAPS,
      ),
    ).toThrow(/UNSUPPORTED_BY_CODEX_VERSION|does not support/i);
  });
});

describe("buildExecCommand", () => {
  it("builds modern workspace-write command with worktree and addDirs", () => {
    const cmd = buildExecCommand(
      {
        prompt: "Fix bug",
        sandbox: "workspace-write",
        worktree: true,
        addDirs: ["/extra/dir"],
        images: ["/tmp/shot.png"],
      },
      MODERN_CAPS,
    );
    expect(cmd.sandbox).toBe("workspace-write");
    expect(cmd.args).toContain("--worktree");
    expect(cmd.args).toContain("--add-dir");
    expect(cmd.args).toContain("/extra/dir");
    expect(cmd.args).toContain("-i");
    expect(cmd.args).toContain("/tmp/shot.png");
  });

  it("throws UNSUPPORTED_BY_CODEX_VERSION if worktree requested on legacy CLI", () => {
    try {
      buildExecCommand(
        { prompt: "Fix", sandbox: "workspace-write", worktree: true },
        LEGACY_CAPS,
      );
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("UNSUPPORTED_BY_CODEX_VERSION");
    }
  });
});

describe("buildReviewCommand", () => {
  it("uses native codex exec review on modern CLI", () => {
    const cmd = buildReviewCommand(
      { baseBranch: "main", title: "Auth refactor", prompt: "Check races" },
      MODERN_CAPS,
      "/tmp/rev.txt",
    );
    expect(cmd.degradedReviewMode).toBe(false);
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "review"]);
    expect(cmd.args).toContain("--base");
    expect(cmd.args).toContain("main");
    expect(cmd.args).toContain("--title");
    expect(cmd.args).toContain("Auth refactor");
    expect(cmd.args.at(-1)).toBe("-");
    expect(cmd.stdinPrompt).toBe("Check races");
  });

  it("degrades cleanly to codex exec read-only on legacy CLI without review subcommand", () => {
    const cmd = buildReviewCommand({ commit: "abc1234" }, LEGACY_CAPS);
    expect(cmd.degradedReviewMode).toBe(true);
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args[0]).toBe("exec");
    expect(cmd.args).toContain("--experimental-json");
    expect(cmd.stdinPrompt).toContain("abc1234");
  });

  it("throws INVALID_ARGS when multiple review targets are supplied", () => {
    try {
      buildReviewCommand({ uncommitted: true, baseBranch: "main" }, MODERN_CAPS);
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_ARGS");
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/command-builder.test.ts`
Expected: FAIL (cannot find module `../src/codex/command-builder.js`).

- [ ] **Step 3: Implement `src/codex/command-builder.ts`**

```ts
import type { CodexCapabilities } from "./capabilities.js";
import type { ReasoningEffort } from "../config.js";
import { CodexMcpError } from "./errors.js";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface BuiltCodexCommand {
  args: string[];
  stdinPrompt?: string;
  sandbox: SandboxMode;
  degradedReviewMode: boolean;
  usesOutputLastMessage: boolean;
}

export interface DiscussCommandInput {
  prompt: string;
  sessionId?: string;
  forkFromSessionId?: string;
  perspective?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  skipGitRepoCheck?: boolean;
}

export interface ExecCommandInput {
  prompt: string;
  sandbox: SandboxMode;
  sessionId?: string;
  worktree?: boolean;
  addDirs?: string[];
  images?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  skipGitRepoCheck?: boolean;
}

export interface ReviewCommandInput {
  uncommitted?: boolean;
  baseBranch?: string;
  commit?: string;
  title?: string;
  prompt?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

function assertSupported(
  condition: boolean,
  featureName: string,
  caps: CodexCapabilities,
): void {
  if (!condition) {
    throw new CodexMcpError(
      "UNSUPPORTED_BY_CODEX_VERSION",
      `Installed codex-cli (${caps.version ?? "unknown"}) does not support ${featureName}. Please upgrade @openai/codex.`,
      { featureName, codexVersion: caps.version },
    );
  }
}

function appendCommonFlags(
  args: string[],
  caps: CodexCapabilities,
  opts: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    skipGitRepoCheck?: boolean;
    outputFile?: string;
  },
): boolean {
  if (caps.jsonFlag) args.push(caps.jsonFlag);
  if (opts.model) args.push("-m", opts.model);
  if (opts.reasoningEffort && caps.hasConfigOverride) {
    args.push("-c", `model_reasoning_effort="${opts.reasoningEffort}"`);
  }
  if (opts.skipGitRepoCheck && caps.hasSkipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  let usesOutputLastMessage = false;
  if (opts.outputFile && caps.hasOutputLastMessage) {
    args.push("-o", opts.outputFile);
    usesOutputLastMessage = true;
  }
  return usesOutputLastMessage;
}

function formatDiscussPrompt(prompt: string, perspective?: string): string {
  const guidance = [
    "Discussion mode (read-only): do not attempt to modify files.",
    perspective ? `Adopt this perspective/lens for your response: ${perspective}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${guidance}\n\n${prompt}`;
}

export function buildDiscussCommand(
  input: DiscussCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  if (input.sessionId && input.forkFromSessionId) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "Cannot specify both sessionId and forkFromSessionId in codex_discuss.",
    );
  }

  const sandbox: SandboxMode = "read-only";
  const stdinPrompt = formatDiscussPrompt(input.prompt, input.perspective);
  const args: string[] = ["exec"];

  if (input.forkFromSessionId) {
    assertSupported(caps.hasFork, "`codex exec fork`", caps);
    args.push("fork");
    if (caps.hasConfigOverride) args.push("-c", 'sandbox_mode="read-only"');
    const usesOutputLastMessage = appendCommonFlags(args, caps, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(input.forkFromSessionId, "-");
    return {
      args,
      stdinPrompt,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  if (input.sessionId) {
    assertSupported(caps.hasResume, "`codex exec resume`", caps);
    args.push("resume");
    if (caps.hasConfigOverride) args.push("-c", 'sandbox_mode="read-only"');
    const usesOutputLastMessage = appendCommonFlags(args, caps, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(input.sessionId, "-");
    return {
      args,
      stdinPrompt,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  args.push("-s", sandbox);
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    skipGitRepoCheck: input.skipGitRepoCheck,
    outputFile,
  });
  args.push("-");
  return {
    args,
    stdinPrompt,
    sandbox,
    degradedReviewMode: false,
    usesOutputLastMessage,
  };
}

export function buildExecCommand(
  input: ExecCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  if (input.worktree) assertSupported(caps.hasWorktree, "`--worktree`", caps);
  if (input.addDirs?.length) {
    if (input.sessionId) {
      throw new CodexMcpError(
        "INVALID_ARGS",
        "`addDirs` is only supported when starting a new session (cannot be combined with `sessionId`).",
      );
    }
    assertSupported(caps.hasAddDir, "`--add-dir`", caps);
  }
  if (input.images?.length) assertSupported(caps.hasImageFlag, "`--image`", caps);

  const args: string[] = ["exec"];
  if (input.sessionId) {
    assertSupported(caps.hasResume, "`codex exec resume`", caps);
    args.push("resume");
    if (caps.hasConfigOverride) args.push("-c", `sandbox_mode="${input.sandbox}"`);
    if (input.worktree) args.push("--worktree");
    if (input.images?.length) {
      for (const img of input.images) args.push("-i", img);
    }
    const usesOutputLastMessage = appendCommonFlags(args, caps, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(input.sessionId, "-");
    return {
      args,
      stdinPrompt: input.prompt,
      sandbox: input.sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  args.push("-s", input.sandbox);
  if (input.worktree) args.push("--worktree");
  if (input.addDirs?.length) {
    for (const dir of input.addDirs) args.push("--add-dir", dir);
  }
  if (input.images?.length) {
    for (const img of input.images) args.push("-i", img);
  }
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    skipGitRepoCheck: input.skipGitRepoCheck,
    outputFile,
  });
  args.push("-");
  return {
    args,
    stdinPrompt: input.prompt,
    sandbox: input.sandbox,
    degradedReviewMode: false,
    usesOutputLastMessage,
  };
}

export function buildReviewCommand(
  input: ReviewCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  const targetCount = [
    input.uncommitted === true,
    Boolean(input.baseBranch),
    Boolean(input.commit),
  ].filter(Boolean).length;

  if (targetCount > 1) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "Specify at most one review target: uncommitted, baseBranch, or commit.",
    );
  }

  const useUncommitted =
    targetCount === 0 ? true : input.uncommitted === true;

  const sandbox: SandboxMode = "read-only";

  if (caps.hasReview) {
    const args: string[] = ["exec", "review"];
    if (caps.hasConfigOverride) args.push("-c", 'sandbox_mode="read-only"');
    if (useUncommitted) args.push("--uncommitted");
    if (input.baseBranch) args.push("--base", input.baseBranch);
    if (input.commit) args.push("--commit", input.commit);
    if (input.title) args.push("--title", input.title);

    const usesOutputLastMessage = appendCommonFlags(args, caps, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      outputFile,
    });

    if (input.prompt?.trim()) {
      args.push("-");
      return {
        args,
        stdinPrompt: input.prompt.trim(),
        sandbox,
        degradedReviewMode: false,
        usesOutputLastMessage,
      };
    }

    return {
      args,
      stdinPrompt: undefined,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  // Degraded fallback for older codex-cli versions without `codex exec review`
  const scopeDesc = input.baseBranch
    ? `git diff against base branch "${input.baseBranch}"`
    : input.commit
      ? `commit ${input.commit} (using git show ${input.commit})`
      : "all uncommitted changes (staged, unstaged, and untracked files via git status & git diff)";
  const fallbackPrompt = [
    `Perform a thorough read-only code review of ${scopeDesc}.`,
    input.title ? `Review title: ${input.title}.` : "",
    input.prompt?.trim() ? `Additional focus instructions: ${input.prompt.trim()}` : "",
    "Report concrete bugs, regressions, security/edge-case risks, and actionable recommendations with file paths and line numbers.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const args: string[] = ["exec", "-s", sandbox];
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    outputFile,
  });
  args.push("-");

  return {
    args,
    stdinPrompt: fallbackPrompt,
    sandbox,
    degradedReviewMode: true,
    usesOutputLastMessage,
  };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/command-builder.test.ts`
Expected: PASS (9 tests).

- [ ] **Step 5: Commit**

```bash
git add src/codex/command-builder.ts tests/command-builder.test.ts
git commit -m "feat: add multi-version command builder with review fallback and capability guards"
```

---

### Task 4: Tolerant Multi-Version JSONL Stream Parser (`src/codex/jsonl-parser.ts`)

**Files:**
- Create: `src/codex/jsonl-parser.ts`
- Test: `tests/jsonl-parser.test.ts`

**Interfaces:**
- Consumes: `node:string_decoder` (`StringDecoder`).
- Produces:
  - `ParsedCodexEvent`: `{ type: string; progressMessage?: string }`
  - `ParsedCodexResult`: `{ sessionId: string | null; reply: string; reasoning: string[]; errors: string[]; rawNonJsonLines: string[]; sawJsonEvent: boolean }`
  - `class CodexJsonlParser`:
    - `push(chunk: Buffer | string): ParsedCodexEvent[]`
    - `flush(): ParsedCodexEvent[]`
    - `getResult(): ParsedCodexResult`

- [ ] **Step 1: Write the failing test (`tests/jsonl-parser.test.ts`)**

```ts
import { describe, it, expect } from "vitest";
import { CodexJsonlParser } from "../src/codex/jsonl-parser.js";

describe("CodexJsonlParser", () => {
  it("parses modern 0.174.0 JSONL events while ignoring WARNING lines", () => {
    const parser = new CodexJsonlParser();
    const lines = [
      "WARNING: proceeding, even though we could not create PATH aliases",
      JSON.stringify({ type: "thread.started", thread_id: "019c-abc" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "reasoning", text: "Comparing two designs" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Here is my analysis." },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n") + "\n";

    const events = parser.push(Buffer.from(lines, "utf8"));
    parser.flush();

    expect(events.length).toBeGreaterThanOrEqual(3);
    const res = parser.getResult();
    expect(res.sessionId).toBe("019c-abc");
    expect(res.reply).toBe("Here is my analysis.");
    expect(res.reasoning).toEqual(["Comparing two designs"]);
    expect(res.sawJsonEvent).toBe(true);
  });

  it("handles legacy msg.type schema and session_id", () => {
    const parser = new CodexJsonlParser();
    const lines = [
      JSON.stringify({ session_id: "legacy-1", msg: { type: "agent_reasoning", text: "Step 1" } }),
      JSON.stringify({ msg: { type: "agent_message", message: "Legacy reply" } }),
    ].join("\n") + "\n";

    parser.push(lines);
    parser.flush();
    const res = parser.getResult();
    expect(res.sessionId).toBe("legacy-1");
    expect(res.reply).toBe("Legacy reply");
    expect(res.reasoning).toEqual(["Step 1"]);
  });

  it("handles multi-byte UTF-8 Chinese characters split across Buffer chunks", () => {
    const parser = new CodexJsonlParser();
    const full = Buffer.from(
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "你好世界，这是中文测试" },
      }) + "\n",
      "utf8",
    );

    // Split right in the middle of a multi-byte UTF-8 sequence
    const splitIndex = full.indexOf(Buffer.from("你", "utf8")) + 1;
    parser.push(full.subarray(0, splitIndex));
    parser.push(full.subarray(splitIndex));
    parser.flush();

    expect(parser.getResult().reply).toBe("你好世界，这是中文测试");
  });

  it("captures plain text lines when no JSON events exist (legacy non-JSON mode)", () => {
    const parser = new CodexJsonlParser();
    parser.push("WARNING: minor\nPlain text answer line 1\nLine 2\n");
    parser.flush();
    const res = parser.getResult();
    expect(res.sawJsonEvent).toBe(false);
    expect(res.reply).toBe("Plain text answer line 1\nLine 2");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/jsonl-parser.test.ts`
Expected: FAIL (cannot find module `../src/codex/jsonl-parser.js`).

- [ ] **Step 3: Implement `src/codex/jsonl-parser.ts`**

```ts
import { StringDecoder } from "node:string_decoder";

export interface ParsedCodexEvent {
  type: string;
  progressMessage?: string;
}

export interface ParsedCodexResult {
  sessionId: string | null;
  reply: string;
  reasoning: string[];
  errors: string[];
  rawNonJsonLines: string[];
  sawJsonEvent: boolean;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v : null;
}

function extractSessionId(obj: Record<string, unknown>): string | null {
  const candidates: Array<Record<string, unknown> | null> = [
    obj,
    asRecord(obj.msg),
    asRecord(obj.payload),
    asRecord(obj.thread),
  ];
  for (const c of candidates) {
    if (!c) continue;
    for (const key of ["thread_id", "session_id", "conversation_id", "threadId", "sessionId"]) {
      const val = asNonEmptyString(c[key]);
      if (val) return val;
    }
  }
  return null;
}

function extractTextFromContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    const text = asNonEmptyString(rec.text) ?? asNonEmptyString(rec.output_text);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export class CodexJsonlParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private sessionId: string | null = null;
  private readonly messages: string[] = [];
  private readonly reasoning: string[] = [];
  private readonly errors: string[] = [];
  private readonly rawNonJsonLines: string[] = [];
  private sawJsonEvent = false;

  public push(chunk: Buffer | string): ParsedCodexEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    return this.drainLines(false);
  }

  public flush(): ParsedCodexEvent[] {
    this.buffer += this.decoder.end();
    return this.drainLines(true);
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getResult(): ParsedCodexResult {
    let reply = this.messages.join("\n\n").trim();
    if (!reply && !this.sawJsonEvent) {
      reply = this.rawNonJsonLines
        .filter((line) => !line.startsWith("WARNING:"))
        .join("\n")
        .trim();
    }

    return {
      sessionId: this.sessionId,
      reply,
      reasoning: [...this.reasoning],
      errors: [...this.errors],
      rawNonJsonLines: [...this.rawNonJsonLines],
      sawJsonEvent: this.sawJsonEvent,
    };
  }

  private drainLines(flushAll: boolean): ParsedCodexEvent[] {
    const events: ParsedCodexEvent[] = [];
    const lines = this.buffer.split(/\r?\n/);
    if (!flushAll) {
      this.buffer = lines.pop() ?? "";
    } else {
      this.buffer = "";
    }

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith("{")) {
        this.rawNonJsonLines.push(trimmed);
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.rawNonJsonLines.push(trimmed);
        continue;
      }

      const obj = asRecord(parsed);
      if (!obj) continue;
      this.sawJsonEvent = true;

      const sid = extractSessionId(obj);
      if (sid) this.sessionId = sid;

      const evt = this.processObject(obj);
      if (evt) events.push(evt);
    }

    return events;
  }

  private processObject(obj: Record<string, unknown>): ParsedCodexEvent | null {
    const topType = asNonEmptyString(obj.type);
    const msg = asRecord(obj.msg);
    const msgType = msg ? asNonEmptyString(msg.type) : null;

    // Modern codex exec --json events
    if (topType === "thread.started") {
      return { type: topType, progressMessage: "Codex session started" };
    }
    if (topType === "turn.started") {
      return { type: topType, progressMessage: "Codex turn started" };
    }
    if (topType === "turn.completed") {
      return { type: topType, progressMessage: "Codex turn completed" };
    }
    if (topType === "error" || topType === "turn.failed") {
      const errMsg =
        asNonEmptyString(obj.message) ??
        asNonEmptyString(asRecord(obj.error)?.message) ??
        "Codex reported an error";
      this.errors.push(errMsg);
      return { type: topType, progressMessage: `Error: ${errMsg}` };
    }
    if (topType === "item.completed" || topType === "item.updated") {
      const item = asRecord(obj.item);
      if (item) {
        const itemType = asNonEmptyString(item.type) ?? "item";
        const text =
          asNonEmptyString(item.text) ??
          asNonEmptyString(item.message) ??
          extractTextFromContent(item.content);

        if (topType === "item.completed") {
          if (itemType === "agent_message" || itemType === "message") {
            if (text) this.messages.push(text);
            return { type: itemType, progressMessage: "Received Codex response" };
          }
          if (itemType === "reasoning") {
            if (text) this.reasoning.push(text);
            return { type: itemType, progressMessage: "Codex reasoning step completed" };
          }
        }
        return { type: `${topType}:${itemType}`, progressMessage: `Codex ${itemType} activity` };
      }
    }

    // Legacy codex exec --experimental-json events (msg.type)
    if (msg && msgType) {
      const text =
        asNonEmptyString(msg.message) ??
        asNonEmptyString(msg.text) ??
        extractTextFromContent(msg.content);
      if (msgType === "agent_message" && text) {
        this.messages.push(text);
        return { type: msgType, progressMessage: "Received Codex response" };
      }
      if ((msgType === "agent_reasoning" || msgType === "reasoning") && text) {
        this.reasoning.push(text);
        return { type: msgType, progressMessage: "Codex reasoning step completed" };
      }
      if (msgType === "error" && text) {
        this.errors.push(text);
        return { type: msgType, progressMessage: `Error: ${text}` };
      }
      return { type: msgType };
    }

    return topType ? { type: topType } : null;
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/jsonl-parser.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/codex/jsonl-parser.ts tests/jsonl-parser.test.ts
git commit -m "feat: add multi-version tolerant JSONL stream parser"
```

---

### Task 5: Subprocess Runner with Stdin Piping, Progress Heartbeats & Cleanup (`src/codex/runner.ts`)

**Files:**
- Create: `src/codex/runner.ts`
- Test: `tests/runner.test.ts`

**Interfaces:**
- Consumes:
  - `CodexJsonlParser` from `src/codex/jsonl-parser.ts`
  - `CodexMcpError` from `src/codex/errors.ts`
  - `Logger` from `src/utils/logger.ts`
- Produces:
  - `RunCodexOptions`:
    ```ts
    export interface RunCodexOptions {
      codexBin: string;
      args: string[];
      cwd: string;
      stdinPrompt?: string;
      outputLastMessageFile?: string;
      timeoutSec: number;
      heartbeatMs: number;
      signal?: AbortSignal;
      onProgress?: (info: { progress: number; message: string }) => void;
      logger: Logger;
    }
    ```
  - `RunCodexResult`:
    ```ts
    export interface RunCodexResult {
      sessionId: string | null;
      reply: string;
      reasoning: string[];
      exitCode: number;
      durationMs: number;
    }
    ```
  - `runCodexCommand(options: RunCodexOptions): Promise<RunCodexResult>`

- [ ] **Step 1: Write the failing test (`tests/runner.test.ts`)**

```ts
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/runner.test.ts`
Expected: FAIL (cannot find module `../src/codex/runner.js`).

- [ ] **Step 3: Implement `src/codex/runner.ts`**

```ts
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Logger } from "../utils/logger.js";
import { CodexMcpError } from "./errors.js";
import { CodexJsonlParser } from "./jsonl-parser.js";

export interface RunCodexOptions {
  codexBin: string;
  args: string[];
  cwd: string;
  stdinPrompt?: string;
  outputLastMessageFile?: string;
  timeoutSec: number;
  heartbeatMs: number;
  signal?: AbortSignal;
  onProgress?: (info: { progress: number; message: string }) => void;
  logger: Logger;
}

export interface RunCodexResult {
  sessionId: string | null;
  reply: string;
  reasoning: string[];
  exitCode: number;
  durationMs: number;
}

const MAX_STDERR_CHARS = 4000;

function readAndCleanupFile(filePath?: string): string | null {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, "utf8").trim();
    return text || null;
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function runCodexCommand(
  options: RunCodexOptions,
): Promise<RunCodexResult> {
  const startedAt = Date.now();
  const parser = new CodexJsonlParser();
  let stderrBuf = "";
  let progressCounter = 0;
  let lastProgressAt = startedAt;
  let settled = false;
  let terminatedReason: "TIMEOUT" | "CANCELLED" | null = null;

  const emitProgress = (message: string): void => {
    if (!options.onProgress) return;
    progressCounter += 1;
    lastProgressAt = Date.now();
    try {
      options.onProgress({ progress: progressCounter, message });
    } catch {
      // Never fail subprocess execution because of progress callback
    }
  };

  return new Promise<RunCodexResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      readAndCleanupFile(options.outputLastMessageFile);
      reject(new CodexMcpError("CANCELLED", "Request was cancelled before execution started."));
      return;
    }

    const child = spawn(options.codexBin, options.args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let killGraceTimer: NodeJS.Timeout | undefined;
    const stopChild = (reason: "TIMEOUT" | "CANCELLED"): void => {
      if (terminatedReason) return;
      terminatedReason = reason;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if already exited
      }
      killGraceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000);
      killGraceTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      stopChild("TIMEOUT");
    }, options.timeoutSec * 1000);
    timeoutTimer.unref();

    const heartbeatTimer = setInterval(() => {
      if (Date.now() - lastProgressAt >= options.heartbeatMs) {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        emitProgress(`Codex is still running (${elapsedSec}s elapsed)...`);
      }
    }, Math.max(100, Math.min(options.heartbeatMs, 5000)));
    heartbeatTimer.unref();

    const onAbort = (): void => stopChild("CANCELLED");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      clearInterval(heartbeatTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    // Guard against EPIPE if child exits before reading stdin
    child.stdin.on("error", () => {
      // handled via child exit code
    });
    if (options.stdinPrompt !== undefined) {
      child.stdin.end(options.stdinPrompt, "utf8");
    } else {
      child.stdin.end();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const events = parser.push(chunk);
      for (const evt of events) {
        if (evt.progressMessage) emitProgress(evt.progressMessage);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < MAX_STDERR_CHARS) {
        stderrBuf += chunk.toString("utf8");
        if (stderrBuf.length > MAX_STDERR_CHARS) {
          stderrBuf = stderrBuf.slice(0, MAX_STDERR_CHARS);
        }
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      readAndCleanupFile(options.outputLastMessageFile);
      if (err.code === "ENOENT") {
        reject(
          new CodexMcpError(
            "CODEX_NOT_FOUND",
            `Codex CLI executable not found: "${options.codexBin}". Install @openai/codex or set CODEX_BIN.`,
            { codexBin: options.codexBin },
          ),
        );
        return;
      }
      reject(
        new CodexMcpError(
          "CODEX_EXEC_FAILED",
          `Failed to spawn Codex CLI: ${err.message}`,
          { codexBin: options.codexBin },
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      parser.flush();

      const fallbackReply = readAndCleanupFile(options.outputLastMessageFile);
      const parsed = parser.getResult();
      const durationMs = Date.now() - startedAt;

      if (terminatedReason === "TIMEOUT") {
        reject(
          new CodexMcpError(
            "TIMEOUT",
            `Codex execution timed out after ${options.timeoutSec}s.`,
            { sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      if (terminatedReason === "CANCELLED") {
        reject(
          new CodexMcpError(
            "CANCELLED",
            "Codex execution was cancelled by the client.",
            { sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      const exitCode = code ?? 1;
      const reply = parsed.reply || fallbackReply || "";

      if (exitCode !== 0) {
        const stderrSummary = stderrBuf.trim() || parsed.errors.join("; ") || "No error output captured.";
        options.logger.warn("Codex CLI exited non-zero", { exitCode, durationMs });
        reject(
          new CodexMcpError(
            "CODEX_EXEC_FAILED",
            `Codex CLI exited with code ${exitCode}: ${stderrSummary}`,
            { exitCode, sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      if (!reply) {
        reject(
          new CodexMcpError(
            "CODEX_EXEC_FAILED",
            "Codex CLI completed with exit code 0 but produced no reply.",
            { exitCode, sessionId: parsed.sessionId, durationMs },
          ),
        );
        return;
      }

      resolve({
        sessionId: parsed.sessionId,
        reply,
        reasoning: parsed.reasoning,
        exitCode,
        durationMs,
      });
    });
  });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/runner.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/codex/runner.ts tests/runner.test.ts
git commit -m "feat: add subprocess runner with stdin piping, progress heartbeats, and timeout cleanup"
```

---

### Task 6: MCP Tools (`codex_discuss`, `codex_exec`, `codex_review`) & MCP Server (`src/tools/*`, `src/server.ts`)

**Files:**
- Create: `src/tools/shared.ts`
- Create: `src/tools/discuss.ts`
- Create: `src/tools/exec.ts`
- Create: `src/tools/review.ts`
- Create: `src/server.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Consumes:
  - `ServerConfig` from `src/config.ts`
  - `Logger` from `src/utils/logger.ts`
  - `validateWorkingDirectory` from `src/utils/path-guard.ts`
  - `probeCodexCapabilities` / `CodexCapabilities` from `src/codex/capabilities.ts`
  - `buildDiscussCommand` / `buildExecCommand` / `buildReviewCommand` from `src/codex/command-builder.ts`
  - `runCodexCommand` / `RunCodexOptions` / `RunCodexResult` from `src/codex/runner.ts`
- Produces:
  - `createMcpCodexServer(deps?: Partial<ServerDeps>): McpServer`

- [ ] **Step 1: Write the failing test (`tests/server.test.ts`)**

```ts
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
    const { client } = await setupClientAndServer(async (opts) => {
      observedCwd = opts.cwd;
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
        includeReasoning: true,
      },
    });

    expect(result.isError).not.toBe(true);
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/server.test.ts`
Expected: FAIL (cannot find module `../src/server.js`).

- [ ] **Step 3: Implement `src/tools/shared.ts`, `src/tools/discuss.ts`, `src/tools/exec.ts`, `src/tools/review.ts`, and `src/server.ts`**

Create `src/tools/shared.ts`:
```ts
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ServerConfig } from "../config.js";
import type { Logger } from "../utils/logger.js";
import type { CodexCapabilities } from "../codex/capabilities.js";
import type { RunCodexOptions, RunCodexResult } from "../codex/runner.js";
import type { SandboxMode } from "../codex/command-builder.js";
import { CodexMcpError } from "../codex/errors.js";

export interface ToolRuntimeDeps {
  config: ServerConfig;
  logger: Logger;
  probeCapabilities: (codexBin: string) => Promise<CodexCapabilities>;
  runCommand: (opts: RunCodexOptions) => Promise<RunCodexResult>;
}

export interface ProgressContext {
  signal?: AbortSignal;
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
  }) => Promise<void>;
  _meta?: { progressToken?: string | number };
}

export const reasoningEffortSchema = z
  .enum(["low", "medium", "high"])
  .optional()
  .describe("Reasoning effort override for Codex (low, medium, high).");

export const timeoutSecSchema = z
  .number()
  .int()
  .min(10)
  .max(1800)
  .optional()
  .describe("Execution timeout in seconds (10-1800). Defaults to server config (300s).");

export function makeTempOutputFile(): string {
  return path.join(os.tmpdir(), `mcp-to-codex-${crypto.randomUUID()}.txt`);
}

export function buildProgressHandler(extra: ProgressContext): RunCodexOptions["onProgress"] {
  const token = extra._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return undefined;
  const send = extra.sendNotification;
  return ({ progress, message }) => {
    void send({
      method: "notifications/progress",
      params: { progressToken: token, progress, message },
    }).catch(() => {
      // ignore notification transport failures
    });
  };
}

export function formatSuccessResult(params: {
  runResult: RunCodexResult;
  sandbox: SandboxMode;
  codexVersion: string | null;
  includeReasoning: boolean;
  degradedReviewMode?: boolean;
}): CallToolResult {
  const { runResult, sandbox, codexVersion, includeReasoning, degradedReviewMode } = params;
  const reasoningText =
    includeReasoning && runResult.reasoning.length > 0
      ? runResult.reasoning.join("\n\n")
      : undefined;

  const meta: Record<string, unknown> = {
    sandbox,
    durationMs: runResult.durationMs,
    exitCode: runResult.exitCode,
    codexVersion,
  };
  if (degradedReviewMode !== undefined) {
    meta.degradedReviewMode = degradedReviewMode;
  }

  const structuredContent: Record<string, unknown> = {
    sessionId: runResult.sessionId,
    reply: runResult.reply,
    ...(reasoningText ? { reasoning: reasoningText } : {}),
    meta,
  };

  const sections: string[] = [];
  if (runResult.sessionId) {
    sections.push(`**sessionId**: \`${runResult.sessionId}\``);
  }
  sections.push(runResult.reply);
  if (reasoningText) {
    sections.push(`---\n**Reasoning Summary**:\n${reasoningText}`);
  }

  return {
    content: [{ type: "text", text: sections.join("\n\n") }],
    structuredContent,
  };
}

export function formatErrorResult(err: unknown): CallToolResult {
  if (err instanceof CodexMcpError) {
    const detailLines: string[] = [];
    if (err.details?.sessionId) {
      detailLines.push(`sessionId: ${String(err.details.sessionId)}`);
    }
    if (err.details?.codexVersion) {
      detailLines.push(`codexVersion: ${String(err.details.codexVersion)}`);
    }
    const suffix = detailLines.length > 0 ? `\n(${detailLines.join(", ")})` : "";
    return {
      isError: true,
      content: [{ type: "text", text: `[${err.code}] ${err.message}${suffix}` }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `[CODEX_EXEC_FAILED] ${message}` }],
  };
}
```

Create `src/tools/discuss.ts`:
```ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildDiscussCommand } from "../codex/command-builder.js";
import { validateWorkingDirectory } from "../utils/path-guard.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  makeTempOutputFile,
  reasoningEffortSchema,
  timeoutSecSchema,
  type ProgressContext,
  type ToolRuntimeDeps,
} from "./shared.js";

export const discussInputSchema = {
  prompt: z.string().min(1).describe("Discussion topic, open-ended question, or follow-up message for GPT via Codex."),
  cwd: z
    .string()
    .optional()
    .describe("Optional project directory so Codex can read files during discussion. Omit for pure conceptual brainstorming."),
  sessionId: z
    .string()
    .optional()
    .describe("Session ID from a previous codex_discuss call to continue the multi-turn discussion."),
  forkFromSessionId: z
    .string()
    .optional()
    .describe("Session ID to fork into a new exploration branch (mutually exclusive with sessionId)."),
  perspective: z
    .string()
    .optional()
    .describe('Optional lens/role for GPT, e.g. "devil\'s advocate", "architect", or "security reviewer".'),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  includeReasoning: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include condensed reasoning steps in the output."),
  timeoutSec: timeoutSecSchema,
};

export function registerDiscussTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_discuss",
    {
      title: "Discuss with Codex (Read-Only)",
      description:
        "Start, continue, or fork a read-only brainstorming or technical discussion with GPT via Codex CLI. Locked to read-only sandbox; never modifies files.",
      inputSchema: discussInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      let tempCwd: string | undefined;
      try {
        const cwd = args.cwd
          ? validateWorkingDirectory(args.cwd)
          : (tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-discuss-")));

        const caps = await deps.probeCapabilities(deps.config.codexBin);
        const outputFile = caps.hasOutputLastMessage ? makeTempOutputFile() : undefined;
        const cmd = buildDiscussCommand(
          {
            prompt: args.prompt,
            sessionId: args.sessionId,
            forkFromSessionId: args.forkFromSessionId,
            perspective: args.perspective,
            model: args.model ?? deps.config.defaultModel,
            reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
            skipGitRepoCheck: !args.cwd,
          },
          caps,
          outputFile,
        );

        const runResult = await deps.runCommand({
          codexBin: deps.config.codexBin,
          args: cmd.args,
          cwd,
          stdinPrompt: cmd.stdinPrompt,
          outputLastMessageFile: cmd.usesOutputLastMessage ? outputFile : undefined,
          timeoutSec: args.timeoutSec ?? deps.config.defaultTimeoutSec,
          heartbeatMs: deps.config.heartbeatMs,
          signal: (extra as ProgressContext).signal,
          onProgress: buildProgressHandler(extra as ProgressContext),
          logger: deps.logger,
        });

        return formatSuccessResult({
          runResult,
          sandbox: cmd.sandbox,
          codexVersion: caps.version,
          includeReasoning: args.includeReasoning ?? false,
        });
      } catch (err) {
        return formatErrorResult(err);
      } finally {
        if (tempCwd) {
          fs.rmSync(tempCwd, { recursive: true, force: true });
        }
      }
    },
  );
}
```

Create `src/tools/exec.ts`:
```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildExecCommand } from "../codex/command-builder.js";
import { validateWorkingDirectory } from "../utils/path-guard.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  makeTempOutputFile,
  reasoningEffortSchema,
  timeoutSecSchema,
  type ProgressContext,
  type ToolRuntimeDeps,
} from "./shared.js";

export const execInputSchema = {
  prompt: z.string().min(1).describe("Coding, refactoring, or debugging task instructions for Codex."),
  cwd: z.string().min(1).describe("Target project directory path."),
  sandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .optional()
    .default("read-only")
    .describe(
      'Sandbox policy. Defaults to "read-only". Pass "workspace-write" explicitly when Codex needs to edit files or run write operations.',
    ),
  sessionId: z
    .string()
    .optional()
    .describe("Session ID from a previous codex_exec call to continue iterating in the same context."),
  worktree: z
    .boolean()
    .optional()
    .default(false)
    .describe("Run Codex in an isolated Git worktree (--worktree) to keep the main workspace clean."),
  addDirs: z
    .array(z.string().min(1))
    .optional()
    .describe("Additional writable directories (--add-dir). Only supported on new sessions."),
  images: z
    .array(z.string().min(1))
    .optional()
    .describe("Local image file paths to attach to the prompt (-i)."),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  includeReasoning: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include condensed reasoning steps in the output."),
  timeoutSec: timeoutSecSchema,
};

export function registerExecTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_exec",
    {
      title: "Run Codex Coding Task",
      description:
        'Delegate a coding, refactoring, or debugging task to Codex CLI in a workspace. Defaults to "read-only"; pass sandbox="workspace-write" explicitly to allow file edits.',
      inputSchema: execInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const cwd = validateWorkingDirectory(args.cwd);
        const caps = await deps.probeCapabilities(deps.config.codexBin);
        const outputFile = caps.hasOutputLastMessage ? makeTempOutputFile() : undefined;
        const cmd = buildExecCommand(
          {
            prompt: args.prompt,
            sandbox: args.sandbox ?? "read-only",
            sessionId: args.sessionId,
            worktree: args.worktree,
            addDirs: args.addDirs,
            images: args.images,
            model: args.model ?? deps.config.defaultModel,
            reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
          },
          caps,
          outputFile,
        );

        const runResult = await deps.runCommand({
          codexBin: deps.config.codexBin,
          args: cmd.args,
          cwd,
          stdinPrompt: cmd.stdinPrompt,
          outputLastMessageFile: cmd.usesOutputLastMessage ? outputFile : undefined,
          timeoutSec: args.timeoutSec ?? deps.config.defaultTimeoutSec,
          heartbeatMs: deps.config.heartbeatMs,
          signal: (extra as ProgressContext).signal,
          onProgress: buildProgressHandler(extra as ProgressContext),
          logger: deps.logger,
        });

        return formatSuccessResult({
          runResult,
          sandbox: cmd.sandbox,
          codexVersion: caps.version,
          includeReasoning: args.includeReasoning ?? false,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}
```

Create `src/tools/review.ts`:
```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildReviewCommand } from "../codex/command-builder.js";
import { validateWorkingDirectory } from "../utils/path-guard.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  makeTempOutputFile,
  reasoningEffortSchema,
  timeoutSecSchema,
  type ProgressContext,
  type ToolRuntimeDeps,
} from "./shared.js";

export const reviewInputSchema = {
  cwd: z.string().min(1).describe("Target Git repository directory path."),
  uncommitted: z
    .boolean()
    .optional()
    .describe("Review staged, unstaged, and untracked changes (default when no other target is set)."),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe("Review changes against this base branch (mutually exclusive with uncommitted and commit)."),
  commit: z
    .string()
    .min(1)
    .optional()
    .describe("Review changes introduced by this commit SHA (mutually exclusive with uncommitted and baseBranch)."),
  title: z.string().optional().describe("Optional title displayed in the review summary."),
  prompt: z.string().optional().describe("Custom review focus instructions."),
  model: z.string().optional().describe("Optional Codex model override."),
  reasoningEffort: reasoningEffortSchema,
  timeoutSec: timeoutSecSchema,
};

export function registerReviewTool(server: McpServer, deps: ToolRuntimeDeps): void {
  server.registerTool(
    "codex_review",
    {
      title: "Code Review with Codex (Read-Only)",
      description:
        "Run a read-only code review using Codex CLI on uncommitted changes, a branch diff, or a specific commit. Automatically falls back gracefully on older Codex versions.",
      inputSchema: reviewInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const cwd = validateWorkingDirectory(args.cwd);
        const caps = await deps.probeCapabilities(deps.config.codexBin);
        const outputFile = caps.hasOutputLastMessage ? makeTempOutputFile() : undefined;
        const cmd = buildReviewCommand(
          {
            uncommitted: args.uncommitted,
            baseBranch: args.baseBranch,
            commit: args.commit,
            title: args.title,
            prompt: args.prompt,
            model: args.model ?? deps.config.defaultModel,
            reasoningEffort: args.reasoningEffort ?? deps.config.defaultReasoningEffort,
          },
          caps,
          outputFile,
        );

        const runResult = await deps.runCommand({
          codexBin: deps.config.codexBin,
          args: cmd.args,
          cwd,
          stdinPrompt: cmd.stdinPrompt,
          outputLastMessageFile: cmd.usesOutputLastMessage ? outputFile : undefined,
          timeoutSec: args.timeoutSec ?? deps.config.defaultTimeoutSec,
          heartbeatMs: deps.config.heartbeatMs,
          signal: (extra as ProgressContext).signal,
          onProgress: buildProgressHandler(extra as ProgressContext),
          logger: deps.logger,
        });

        return formatSuccessResult({
          runResult,
          sandbox: cmd.sandbox,
          codexVersion: caps.version,
          includeReasoning: false,
          degradedReviewMode: cmd.degradedReviewMode,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}
```

Create `src/server.ts`:
```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { probeCodexCapabilities } from "./codex/capabilities.js";
import { runCodexCommand } from "./codex/runner.js";
import type { ToolRuntimeDeps } from "./tools/shared.js";
import { registerDiscussTool } from "./tools/discuss.js";
import { registerExecTool } from "./tools/exec.js";
import { registerReviewTool } from "./tools/review.js";

export function createMcpCodexServer(
  overrides: Partial<ToolRuntimeDeps> = {},
): McpServer {
  const config = overrides.config ?? loadConfig();
  const logger = overrides.logger ?? createLogger(config.logLevel);
  const deps: ToolRuntimeDeps = {
    config,
    logger,
    probeCapabilities: overrides.probeCapabilities ?? probeCodexCapabilities,
    runCommand: overrides.runCommand ?? runCodexCommand,
  };

  const server = new McpServer({
    name: "mcp-to-codex",
    version: "0.1.0",
  });

  registerDiscussTool(server, deps);
  registerExecTool(server, deps);
  registerReviewTool(server, deps);

  return server;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/server.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/tools/ src/server.ts tests/server.test.ts
git commit -m "feat: register codex_discuss, codex_exec, and codex_review MCP tools"
```

---

### Task 7: CLI Entrypoint, Build, Live Smoke Test & README (`src/index.ts`, `README.md`)

**Files:**
- Create: `src/index.ts`
- Create: `README.md`

**Interfaces:**
- Consumes: `createMcpCodexServer` from `src/server.ts`, `loadConfig` from `src/config.ts`, `createLogger` from `src/utils/logger.ts`.
- Produces: Executable `dist/index.js` speaking MCP over `StdioServerTransport`.

- [ ] **Step 1: Create `src/index.ts`**

```ts
#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./utils/logger.js";
import { createMcpCodexServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const server = createMcpCodexServer({ config, logger });
  const transport = new StdioServerTransport();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}, shutting down mcp-to-codex`);
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(transport);
  logger.info("mcp-to-codex started on stdio", { codexBin: config.codexBin });
}

main().catch((err) => {
  process.stderr.write(
    `[FATAL] mcp-to-codex failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
```

- [ ] **Step 2: Create `README.md` with Antigravity and `agy` CLI configuration instructions**

Document:
- Overview & 3 tools (`codex_discuss`, `codex_exec`, `codex_review`)
- Multi-version `codex-cli` compatibility behavior
- Build steps (`npm install && npm run build`)
- Configuration snippets for Antigravity (`mcp_config.json`) and `agy` CLI
- Environment variables (`CODEX_BIN`, `CODEX_MCP_DEFAULT_MODEL`, `CODEX_MCP_DEFAULT_REASONING_EFFORT`, `CODEX_MCP_TIMEOUT_SEC`, `CODEX_MCP_HEARTBEAT_MS`, `CODEX_MCP_LOG_LEVEL`)

- [ ] **Step 3: Build, typecheck, and run full test suite**

Run: `npm run typecheck && npm run build && npm test`
Expected: Typecheck passes, `dist/index.js` built cleanly, all unit & integration tests pass.

- [ ] **Step 4: Run a live MCP stdio smoke test against `dist/index.js`**

Verify `dist/index.js` responds to MCP `initialize` + `tools/list` over real `stdio` (and verify `probeCodexCapabilities` detects local `codex-cli 0.174.0` cleanly).

- [ ] **Step 5: Commit**

```bash
git add src/index.ts README.md
git commit -m "feat: add stdio CLI entrypoint and setup documentation"
```

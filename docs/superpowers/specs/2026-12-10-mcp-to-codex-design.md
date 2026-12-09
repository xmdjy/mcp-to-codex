# mcp-to-codex Design Specification

- **Date**: 2026-12-10
- **Status**: Draft for Review
- **Repository**: `https://github.com/xmdjy/mcp-to-codex.git`
- **Target Clients**: Gemini (Antigravity & `agy` CLI) and any standard MCP stdio client
- **Backend**: Local OpenAI Codex CLI (`codex-cli`, multi-version compatible)

---

## 1. Purpose & Scope

### Goal
Build a lightweight, reliable TypeScript MCP Server (`stdio` transport) that allows Gemini (in Antigravity and `agy` CLI) to delegate work to and collaborate with the local OpenAI Codex CLI.

### Core Scenarios
1. **Coding Delegation & Multi-Turn Iteration (`codex_exec`)**: Delegate implementation, refactoring, and debugging tasks to Codex in a workspace, resuming the same session across turns.
2. **Divergent Discussion & Read-Only Analysis (`codex_discuss`)**: Allow Gemini to brainstorm and debate open-ended problems with GPT inside Codex across multiple turns (including forking a discussion branch) without any risk of modifying files.
3. **Dedicated Code Review (`codex_review`)**: Run focused, read-only code reviews on uncommitted changes, branch diffs, or specific commits.

### Explicit Non-Goals (YAGNI)
- No redundant tools that overlap with Antigravity / Gemini host capabilities (no `websearch`, `help`, or `ping` tools).
- No MCP Prompt slash-command templates in v1.
- No async background job queue (`submit`/`poll`) in v1; synchronous calls with MCP `progress` heartbeats and configurable timeouts are used instead.
- No dependency on Codex's experimental `codex app-server` daemon.

### Constraints
- **Language / Runtime**: TypeScript (ESM, `NodeNext`), Node.js >= 20 (developed and verified on Node.js 24).
- **Multi-Version Codex Compatibility**: Must work across older `codex-cli` releases, current `0.174.0`, and future versions via runtime capability probing and tolerant JSONL parsing.
- **Permission Boundaries**: Discussion and Code Review are strictly locked to `read-only`; `codex_exec` defaults to `read-only` and requires explicit `workspace-write` (or `danger-full-access`) to modify files.
- **Protocol Purity**: MCP `stdio` uses `stdout` exclusively for JSON-RPC frames; all server logs go to `stderr`.

---

## 2. Architecture & Module Layout

```text
src/
├── index.ts                  # CLI entry: load config, start McpServer on StdioServerTransport, handle SIGINT/SIGTERM
├── config.ts                 # Environment variables & defaults (CODEX_BIN, default model, timeout, log level)
├── server.ts                 # MCP Server factory, tool registration, unified result & error formatting
├── tools/
│   ├── discuss.ts            # codex_discuss schema, validation, and execution orchestration
│   ├── exec.ts               # codex_exec schema, validation, and execution orchestration
│   └── review.ts             # codex_review schema, validation, and execution orchestration
├── codex/
│   ├── capabilities.ts       # Runtime probing of codex --version & help flags with in-memory caching
│   ├── command-builder.ts    # Pure function mapping tool inputs + CodexCapabilities -> CLI argv & stdin prompt
│   ├── jsonl-parser.ts       # Multi-version tolerant JSONL stream parser + reasoning/session/reply extraction
│   └── runner.ts             # Subprocess execution (spawn, stdin piping, progress heartbeats, timeout/abort cleanup)
└── utils/
    ├── logger.ts             # Structured stderr-only logger
    └── path-guard.ts         # Working directory & file path validation helpers
```

### Data Flow
```text
Gemini (Antigravity / agy CLI)
  │  JSON-RPC over stdio
  ▼
server.ts (McpServer)
  │  Zod validation + tool dispatch
  ▼
tools/{discuss,exec,review}.ts
  │  probe/read cached CodexCapabilities
  ▼
codex/command-builder.ts  ──▶  argv + stdinPrompt + fallbackOutputFile
  ▼
codex/runner.ts           ──▶  spawn(codexBin, argv, { cwd, shell: false })
  │  stdout chunks             ▲ stdin prompt
  ▼                            │
codex/jsonl-parser.ts     ──▶  MCP notifications/progress (events + 15s heartbeat)
  │
  ▼
Unified ToolResult (Markdown text content + structuredContent)
```

---

## 3. Tool Specifications

### 3.1 `codex_discuss`
Designed for multi-turn brainstorming, architectural debate, and read-only codebase analysis between Gemini and GPT (via Codex).

- **MCP Annotations**: `{ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }`
- **Sandbox Policy**: Locked to `read-only` (cannot be overridden).
- **Input Schema**:
  | Field | Type | Required | Default | Description |
  | :--- | :--- | :---: | :---: | :--- |
  | `prompt` | `string` (non-empty) | Yes | — | Discussion topic, context, or follow-up question |
  | `cwd` | `string` | No | temp dir | Optional repo path so Codex can read files during discussion; if omitted, runs in an empty temp dir with `--skip-git-repo-check` (when supported) |
  | `sessionId` | `string` | No | — | Existing session ID to continue the discussion (`codex exec resume`) |
  | `forkFromSessionId` | `string` | No | — | Existing session ID to branch into a new exploration path (`codex exec fork`); mutually exclusive with `sessionId` |
  | `perspective` | `string` | No | — | Optional role/lens for GPT (e.g. `"devil's advocate"`, `"architect"`, `"security reviewer"`), prepended cleanly to the prompt |
  | `model` | `string` | No | env / CLI default | Optional model override |
  | `reasoningEffort` | `"low" \| "medium" \| "high"` | No | CLI default | Maps to `-c model_reasoning_effort="<value>"` |
  | `includeReasoning` | `boolean` | No | `false` | Whether to include condensed reasoning output in the response |
  | `timeoutSec` | `number` (10–1800) | No | `300` | Execution timeout in seconds |

### 3.2 `codex_exec`
Designed for delegating concrete coding, refactoring, and debugging tasks.

- **MCP Annotations**: `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }`
- **Sandbox Policy**: Defaults to `read-only`. Tool description explicitly instructs Gemini to pass `sandbox: "workspace-write"` whenever file edits or test execution are needed.
- **Input Schema**:
  | Field | Type | Required | Default | Description |
  | :--- | :--- | :---: | :---: | :--- |
  | `prompt` | `string` (non-empty) | Yes | — | Coding, refactoring, or debugging instructions |
  | `cwd` | `string` | Yes | — | Target project directory (must exist and be a directory) |
  | `sandbox` | `"read-only" \| "workspace-write" \| "danger-full-access"` | No | `"read-only"` | Execution sandbox mode |
  | `sessionId` | `string` | No | — | Existing session ID to continue work in the same context |
  | `worktree` | `boolean` | No | `false` | Run in an isolated Git worktree (`--worktree`); returns `UNSUPPORTED_BY_CODEX_VERSION` if local CLI lacks `--worktree` |
  | `addDirs` | `string[]` | No | — | Extra writable directories (`--add-dir`) |
  | `images` | `string[]` | No | — | Local image file paths to attach (`-i`) |
  | `model` | `string` | No | env / CLI default | Optional model override |
  | `reasoningEffort` | `"low" \| "medium" \| "high"` | No | CLI default | Maps to `-c model_reasoning_effort="<value>"` |
  | `includeReasoning` | `boolean` | No | `false` | Whether to include condensed reasoning output |
  | `timeoutSec` | `number` (10–1800) | No | `300` | Execution timeout in seconds |

### 3.3 `codex_review`
Designed for read-only Git code reviews.

- **MCP Annotations**: `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`
- **Sandbox Policy**: Locked to `read-only`.
- **Input Schema**:
  | Field | Type | Required | Default | Description |
  | :--- | :--- | :---: | :---: | :--- |
  | `cwd` | `string` | Yes | — | Target Git repository directory |
  | `uncommitted` | `boolean` | No | `true` (if no other target) | Review staged, unstaged, and untracked changes |
  | `baseBranch` | `string` | No | — | Review diff against the specified base branch (`--base`) |
  | `commit` | `string` | No | — | Review changes introduced by a specific commit SHA (`--commit`) |
  | `title` | `string` | No | — | Optional title displayed in review summary (`--title`) |
  | `prompt` | `string` | No | — | Custom review instructions or focus areas |
  | `model` | `string` | No | env / CLI default | Optional model override |
  | `reasoningEffort` | `"low" \| "medium" \| "high"` | No | CLI default | Maps to `-c model_reasoning_effort="<value>"` |
  | `timeoutSec` | `number` (10–1800) | No | `300` | Execution timeout in seconds |
- **Target Mutual Exclusion**: At most one of `uncommitted: true`, `baseBranch`, or `commit` may be specified. If none are specified, defaults to `uncommitted: true`.

### 3.4 Unified Response Format
All three tools return both human/LLM-readable Markdown in `content[0].text` and structured JSON in `structuredContent`:

```ts
interface CodexToolOutput {
  sessionId: string | null;
  reply: string;
  reasoning?: string;
  meta: {
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    durationMs: number;
    exitCode: number;
    codexVersion: string | null;
    degradedReviewMode?: boolean;
  };
}
```

The Markdown `content` block always places `sessionId` prominently when available so Gemini reliably captures and passes it back in multi-turn conversations.

---

## 4. Multi-Version Codex Compatibility

### 4.1 Runtime Capability Probing (`src/codex/capabilities.ts`)
On the first Codex invocation (cached in memory per `codexBin` path), the server runs:
- `codex --version`
- `codex exec --help`

It parses the help output into a `CodexCapabilities` structure:
```ts
interface CodexCapabilities {
  version: string | null;
  jsonFlag: "--json" | "--experimental-json" | null;
  hasOutputLastMessage: boolean;   // -o / --output-last-message
  hasSkipGitRepoCheck: boolean;    // --skip-git-repo-check
  hasWorktree: boolean;            // --worktree
  hasAddDir: boolean;              // --add-dir
  hasImageFlag: boolean;           // -i / --image
  hasResume: boolean;              // `resume` subcommand under `exec`
  hasFork: boolean;                // `fork` subcommand under `exec`
  hasReview: boolean;              // `review` subcommand under `exec`
  hasConfigOverride: boolean;      // -c / --config
}
```

### 4.2 Degradation & Failure Matrix
- **Automatic Silent Adaptation**:
  - JSON streaming flag: prefers `--json`, falls back to `--experimental-json`, or falls back to plain-text `stdout` capture if neither exists.
  - `-o <tmpFile>` and `--skip-git-repo-check`: included only when supported.
  - `codex_review` on older CLIs without `codex exec review`: automatically falls back to `codex exec` in `read-only` mode with a structured review prompt instructing Codex to inspect the requested git diff/commit, setting `meta.degradedReviewMode = true`.
- **Explicit Version Errors (`UNSUPPORTED_BY_CODEX_VERSION`)**:
  - If the caller explicitly requests `worktree: true`, `forkFromSessionId`, `sessionId` (when `resume` is unavailable), `addDirs`, or `images`, and the detected CLI does not support that feature, the server returns a clear `UNSUPPORTED_BY_CODEX_VERSION` error including the detected `codexVersion` and an upgrade hint.

### 4.3 Tolerant Multi-Version JSONL Parser (`src/codex/jsonl-parser.ts`)
- Processes `stdout` line by line across arbitrary stream chunk boundaries.
- Safely ignores non-JSON lines (e.g., CLI `WARNING: ...` preambles on stderr/stdout).
- Extracts `sessionId` from any known field shape (`thread_id`, `session_id`, `conversation_id` at top level or nested under `msg`/`payload`).
- Extracts final assistant text from both newer (`type: "item.completed"` with `item.type: "agent_message"`) and older (`msg.type: "agent_message"`, `response.completed`) event schemas.
- Extracts reasoning snippets when `includeReasoning: true`.
- Unknown event types never throw; they refresh activity state for progress notifications.
- **Fallback Chain for `reply`**:
  1. Parsed assistant message(s) from JSONL stream.
  2. Contents of `-o <tmpFile>` (if `-o` was supported and the file is non-empty).
  3. Cleaned plain-text `stdout` (when running without JSON mode on legacy CLIs).

---

## 5. Execution Engine, Progress & Error Handling

### 5.1 Subprocess Execution (`src/codex/runner.ts`)
- Uses `child_process.spawn(codexBin, argv, { cwd, shell: false, env })`.
- Writes `prompt` via `child.stdin` (using `-` as the CLI prompt placeholder) and closes `stdin` immediately, avoiding OS argv length limits and shell escaping issues.
- Creates a unique temporary file in `os.tmpdir()` when `-o` is supported and guarantees removal in a `finally` block.
- On `codex_discuss` without `cwd`, uses a temporary empty directory and removes it in `finally`.

### 5.2 MCP Progress Heartbeats & Cancellation
- If the MCP client sends `_meta.progressToken`:
  - Emits `notifications/progress` on meaningful lifecycle milestones (started, thinking/tool activity, completed).
  - Runs a `15s` keepalive interval timer that emits a heartbeat progress notification whenever no event has arrived recently, preventing client-side tool timeouts during long reasoning turns.
- Honors both `timeoutSec` (default `300s`, overridable via `CODEX_MCP_TIMEOUT_SEC`) and MCP request `AbortSignal`:
  - Sends `SIGTERM`, waits up to `3s` grace period, then sends `SIGKILL` if the process is still alive.
  - Clears all timers and temp files before returning.

### 5.3 Configuration (`src/config.ts`)
Environment variables (all optional):
- `CODEX_BIN`: Path or executable name for Codex CLI (default: `"codex"`).
- `CODEX_MCP_DEFAULT_MODEL`: Default model override if tool caller omits `model`.
- `CODEX_MCP_DEFAULT_REASONING_EFFORT`: Default reasoning effort (`low` | `medium` | `high`).
- `CODEX_MCP_TIMEOUT_SEC`: Default timeout in seconds (default: `300`).
- `CODEX_MCP_HEARTBEAT_MS`: Progress heartbeat interval in milliseconds (default: `15000`).
- `CODEX_MCP_LOG_LEVEL`: `debug` | `info` | `warn` | `error` (default: `info`, written only to `stderr`).

### 5.4 Structured Error Codes
All tool errors return `{ isError: true, content: [{ type: "text", text: ... }] }` with a standardized prefix `[ERROR_CODE]`:
- `CODEX_NOT_FOUND`: `codex` binary not found in `PATH` / `CODEX_BIN`.
- `INVALID_CWD`: Directory does not exist or is not a directory.
- `INVALID_ARGS`: Mutually exclusive or invalid parameter combination.
- `UNSUPPORTED_BY_CODEX_VERSION`: Requested feature unavailable in detected local `codex-cli` version.
- `TIMEOUT`: Subprocess exceeded `timeoutSec` (includes partial `sessionId` if already emitted).
- `CANCELLED`: Client aborted the request (includes partial `sessionId` if already emitted).
- `CODEX_EXEC_FAILED`: Non-zero exit code from Codex CLI (includes truncated `stderr` diagnostics, e.g., auth/login or quota errors).

---

## 6. Testing & Verification Strategy

### Automated Test Suite (`vitest`, offline & deterministic)
1. `tests/capabilities.test.ts`: Parses version strings and `--help` outputs across legacy, `0.174.0`, and minimal fixtures; verifies caching behavior.
2. `tests/command-builder.test.ts`: Tests all 3 tools across modern (`0.174.0`) and legacy capability profiles (new session, resume, fork, worktree, review native vs degraded fallback, sandbox locking, mutual-exclusion validation, unsupported feature errors).
3. `tests/jsonl-parser.test.ts`: Tests chunked streams, non-JSON `WARNING` lines, new & legacy event schemas, reasoning extraction, and `-o` / plain-text fallback precedence.
4. `tests/runner.test.ts`: Uses a tiny Node.js mock script as `codexBin` to verify `stdin` prompt delivery, `progress` event + heartbeat firing, `timeoutSec` SIGTERM/SIGKILL termination, `AbortSignal` cancellation, and temp file cleanup.
5. `tests/server.test.ts`: Uses `@modelcontextprotocol/sdk`'s `InMemoryTransport` to verify MCP tool listing, annotations (`readOnlyHint`), Zod validation errors, structured outputs, and error formatting end to end.

### Live Verification & Documentation
- Build with `npm run build` (`tsc`) and run a real smoke test against local `codex-cli 0.174.0` for `codex_discuss` to verify live JSONL parsing and session resume.
- Document Antigravity and `agy` CLI MCP configuration snippets in `README.md`.

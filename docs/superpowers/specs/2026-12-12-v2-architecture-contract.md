# mcp-to-codex V2 Architecture Implementation Contract

- **Date**: 2026-12-12
- **Co-authored by**: Gemini (Antigravity) & GPT-6.3-astra (via Codex MCP)
- **Base Commit**: `6795469`
- **Prerequisite Verified**: Antigravity keeps a single persistent `stdio` MCP Server process alive across consecutive tool calls (`ps aux` verified PID reuse), validating an in-memory `JobManager`.

---

## 1. Error Codes (`src/codex/errors.ts`)

Retain existing 7 codes and add 6 new codes:

```ts
export type CodexMcpErrorCode =
  | "CODEX_NOT_FOUND"
  | "INVALID_CWD"
  | "INVALID_ARGS"
  | "UNSUPPORTED_BY_CODEX_VERSION"
  | "TIMEOUT"
  | "CANCELLED"
  | "CODEX_EXEC_FAILED"
  | "BUSY"
  | "SESSION_BUSY"
  | "WORKSPACE_BUSY"
  | "POLICY_DENIED"
  | "JOB_NOT_FOUND"
  | "OUTPUT_LIMIT_EXCEEDED";
```

- `BUSY`: active job count reached `maxConcurrentJobs`
- `SESSION_BUSY`: same `sessionId` already has a running job
- `WORKSPACE_BUSY`: same normalized `cwd` already has a running write job (`workspace-write` / `danger-full-access`, unless `worktree: true`)
- `POLICY_DENIED`: sandbox or path violates server policy
- `JOB_NOT_FOUND`: `jobId` unknown, expired, or evicted
- `OUTPUT_LIMIT_EXCEEDED`: prompt, single JSONL line, or final reply exceeds hard UTF-8 byte limit
- `turn.failed` maps to `CODEX_EXEC_FAILED` even if CLI exit code is `0`

---

## 2. Configuration & Constants (`src/config.ts`)

| Env Var | Type | Default | Valid Range | Phase |
| :--- | :--- | ---: | :--- | :---: |
| `CODEX_MCP_ALLOW_DANGER_FULL_ACCESS` | boolean | `false` | `true` / `false` | 1A |
| `CODEX_MCP_MAX_CONCURRENT_JOBS` | int | `4` | `1–32` | 1A |
| `CODEX_MCP_DEFAULT_WAIT_SEC` | int | `120` | `0–120` | 1A |
| `CODEX_MCP_JOB_TTL_MS` | int | `1800000` | `60000–86400000` | 1A |
| `CODEX_MCP_TIMEOUT_SEC` | int | `900` | `10–1800` | 1A |
| `CODEX_MCP_ALLOWED_ROOTS` | string | unset | `path.delimiter`-separated existing dirs | 2A |

Strict parsing:
- Unset env vars use defaults.
- Explicitly set invalid values (non-integer like `120abc`, float, out-of-range, invalid boolean, empty/non-existent `CODEX_MCP_ALLOWED_ROOTS`) throw an error at startup.

Hard-coded UTF-8 byte & lifecycle constants:
```ts
export const MAX_COMPLETED_JOBS = 64;
export const MAX_RETAINED_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_PROMPT_BYTES = 1 * 1024 * 1024;
export const MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_REPLY_BYTES = 1 * 1024 * 1024;
export const MAX_REASONING_BYTES = 128 * 1024;
export const MAX_STDERR_BYTES = 16 * 1024;
export const MAX_DIAGNOSTIC_BYTES = 32 * 1024;
export const KILL_GRACE_MS = 3000;
export const EXIT_DRAIN_MS = 500;
```

---

## 3. Execution Reliability (Phase 1A)

- `package.json`: `"engines": { "node": ">=22.13.0" }`, remove redundant `@types/cross-spawn` (v8 ships built-in types).
- `src/codex/jsonl-parser.ts`:
  - Accept `{ includeReasoning?: boolean }` constructor option (default `false`; when `false`, do not retain reasoning text in memory).
  - Enforce `MAX_JSONL_LINE_BYTES`, `MAX_REPLY_BYTES`, `MAX_REASONING_BYTES` (bounded with truncation marker), `MAX_DIAGNOSTIC_BYTES`.
  - Track `turnFailed: boolean` when `type === "turn.failed"`.
  - Track `outputLimitExceeded: string | null` when single line or reply exceeds hard byte limit.
- `src/codex/runner.ts`:
  - Reject prompts exceeding `MAX_PROMPT_BYTES` with `OUTPUT_LIMIT_EXCEEDED`.
  - POSIX: `spawn(..., { detached: true })` and terminate entire process group via `process.kill(-pid, signal)`.
  - Windows: await `taskkill /pid <pid> /T /F` before fallback `child.kill()`.
  - Bounded read of `-o` file (`<= MAX_REPLY_BYTES`, otherwise `OUTPUT_LIMIT_EXCEEDED`).
  - Result precedence: `CANCELLED / TIMEOUT` → `turnFailed` → `OUTPUT_LIMIT_EXCEEDED` → non-zero `exitCode` → `-o` file → JSONL reply → plain-text stdout fallback.

---

## 4. Async JobManager & `codex_job` Tool (Phase 1B)

- `src/codex/job-manager.ts`:
  - `JobTool = "codex_discuss" | "codex_exec" | "codex_review"`
  - `JobState = "running" | "completed" | "failed" | "cancelled" | "timed_out"`
  - Per-server `JobManager` instance in `ToolRuntimeDeps.jobs`.
  - Synchronous `submit(spec)` performs admission & locking (session lock → workspace write lock unless `worktree` → global concurrency `maxConcurrentJobs`) without `await`.
  - Each Job owns its own `AbortController`; cancelling `codex_job(wait)` ONLY stops waiting and detaches progress callback, never kills the background job.
  - Only `codex_job(cancel)`, initial pre-handoff cancellation, or `shutdown()` aborts the Job's `AbortController`.
  - Locks release only after job execution & cleanup settle.
  - Completed jobs retained for `jobTtlMs` (max `64` jobs, `32 MiB` total retained bytes), evicting oldest completed jobs first; reads are idempotent.
- `src/tools/job.ts`:
  - `codex_job` schema: `{ jobId: z.string().uuid(), action?: "wait" | "status" | "cancel" (default "wait"), waitSec?: int 0..120 }`.
  - `waitSec` with `status`/`cancel` returns `INVALID_ARGS`.
  - `running` snapshot returns `isError: false` with `nextAction: "codex_job"` and `suggestedArgs: { jobId, action: "wait", waitSec: 120 }`.
  - Annotations: `{ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }`.
- Business tools (`codex_discuss`, `codex_exec`, `codex_review`):
  - Add `waitSec?: int 0..120` (default from `config.defaultWaitSec`).
  - `codex_exec` rejects `sandbox: "danger-full-access"` with `POLICY_DENIED` unless `config.allowDangerFullAccess === true`.
- `src/index.ts`: handle `SIGINT`, `SIGTERM`, and `process.stdin` `end`/`close` via `jobs.shutdown()`.

---

## 5. Phase 2: Multi-Version Capabilities, Path Policy & Tool Semantics

- **Phase 2A**:
  - `src/codex/capabilities.ts`: resolve bare `"codex"` to fixed absolute path at startup; deduplicate concurrent probes; cache keyed by resolved path + file `mtimeMs`/`size`; lazily probe `exec resume --help`, `exec fork --help`, `exec review --help` on demand.
  - `src/codex/command-builder.ts`: consume per-subcommand capabilities; unify `codex_review` default target when `prompt` is given without explicit target (`uncommitted` + degraded fallback with `degradationReason`).
  - `src/utils/path-guard.ts` + `src/config.ts`: enforce optional `CODEX_MCP_ALLOWED_ROOTS` using `fs.realpathSync` across `cwd`, `addDirs`, and `images` (throwing `POLICY_DENIED`).
- **Phase 2B**:
  - `src/tools/discuss.ts`: when `cwd` is omitted, use stable private directory `~/.mcp-to-codex/discuss/` (`0700`) instead of random temp dirs.
  - `src/tools/review.ts`: prepend visible Markdown notice when `degradedReviewMode === true` and expose `meta.degradationReason`.
  - Set `openWorldHint: true` on `codex_discuss`, `codex_exec`, and `codex_review`.
  - Update `README.md` with Node `>=22.13.0`, `codex_job`, and all new environment variables.

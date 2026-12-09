# mcp-to-codex

一个轻量、跨版本兼容的 TypeScript MCP Server（`stdio`），让 **Gemini（Antigravity & `agy` CLI）** 或任意标准 MCP 客户端直接调用本机 **OpenAI Codex CLI** 协同干活。

## 核心工具（3 个）

| 工具名 | 场景 | 默认沙箱权限 | MCP `readOnlyHint` |
| :--- | :--- | :--- | :---: |
| `codex_discuss` | 发散性讨论、方案碰撞、只读代码分析；支持 `sessionId` 多轮续聊、`forkFromSessionId` 分叉探索、`perspective` 角色视角 | **锁定 `read-only`** | `true` |
| `codex_exec` | 编码派活、重构、调试修复；支持 `sessionId` 续聊、`--worktree` 隔离、`--add-dir`、`-i` 图片输入 | 默认 `read-only`（改代码时显式传 `workspace-write`） | `false` |
| `codex_review` | 代码审查（未提交改动 / `--base` 分支 / `--commit` 提交） | **锁定 `read-only`** | `true` |

## 特性亮点

- **跨版本兼容 `codex-cli`**：首次调用自动探测本机 `codex --version` 与 `codex exec --help` 并缓存能力；
  - JSON 流标志自动择优（`--json` → `--experimental-json` → 纯文本回退）；
  - 老版本缺少 `codex exec review` 时自动降级为 `read-only` 模式的 `codex exec` 审查；
  - 请求本机版本不支持的高级参数（如 `--worktree`、`codex exec fork`）时返回清晰的 `UNSUPPORTED_BY_CODEX_VERSION` 提示。
- **长任务防超时**：实时解析 JSONL 事件流并通过 MCP `notifications/progress` 推送进度，默认每 15 秒发送保活心跳，超时或取消时 `SIGTERM` → `SIGKILL` 干净清理子进程。
- **stdout 零污染**：所有内部日志仅写入 `stderr`，确保 MCP `stdio` JSON-RPC 帧绝对纯净。

## 快速开始

### 1. 构建

```bash
npm install
npm run build
```

### 2. 接入 Antigravity / `agy` CLI

在 Antigravity 的 MCP 配置文件（如 `~/.gemini/antigravity/mcp_config.json`）中添加：

```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["/Users/xmdjy/cs/mcp-to-codex/dist/index.js"],
      "env": {
        "CODEX_BIN": "codex",
        "CODEX_MCP_TIMEOUT_SEC": "300"
      }
    }
  }
}
```

> 如果 `codex` 不在默认 `PATH` 中，把 `CODEX_BIN` 改成绝对路径（例如 `/opt/homebrew/bin/codex`）。

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_BIN` | `codex` | Codex CLI 可执行文件名或绝对路径 |
| `CODEX_MCP_DEFAULT_MODEL` | *(CLI 默认)* | 工具未传 `model` 时的默认模型 |
| `CODEX_MCP_DEFAULT_REASONING_EFFORT` | *(CLI 默认)* | 默认推理深度（`low` / `medium` / `high`） |
| `CODEX_MCP_TIMEOUT_SEC` | `300` | 默认超时时间（秒） |
| `CODEX_MCP_HEARTBEAT_MS` | `15000` | 无事件时的 progress 保活心跳间隔（毫秒） |
| `CODEX_MCP_LOG_LEVEL` | `info` | `stderr` 日志级别（`debug` / `info` / `warn` / `error`） |

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
```

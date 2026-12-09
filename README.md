# mcp-to-codex

一个轻量、跨平台、跨版本兼容的 TypeScript MCP Server（`stdio`），让 **Gemini（Antigravity & `agy` CLI）** 或任意标准 MCP 客户端直接调用本机 **OpenAI Codex CLI** 协同干活。

## 核心工具（3 个）

| 工具名 | 场景 | 默认沙箱权限 | MCP `readOnlyHint` |
| :--- | :--- | :--- | :---: |
| `codex_discuss` | 发散性讨论、方案碰撞、只读代码分析；支持 `sessionId` 多轮续聊、`forkFromSessionId` 分叉探索、`perspective` 角色视角 | **锁定 `read-only`** | `true` |
| `codex_exec` | 编码派活、重构、调试修复；支持 `sessionId` 续聊、`--worktree` 隔离、`--add-dir`、`-i` 图片输入 | 默认 `read-only`（改代码时显式传 `workspace-write`） | `false` |
| `codex_review` | 代码审查（未提交改动 / `--base` 分支 / `--commit` 提交） | **锁定 `read-only`** | `true` |

## 特性亮点

- **跨版本兼容 `codex-cli`**：首次调用自动探测本机 `codex --version` 与 `codex exec --help` 并缓存能力；
  - JSON 流标志自动择优（`--json` → `--experimental-json` → 纯文本回退）；
  - 老版本缺少 `codex exec review` 或同时指定 review 目标与自定义 `prompt` 时，自动降级为 `read-only` 模式的 `codex exec` 审查；
  - 请求本机版本不支持的高级参数（如 `--worktree`、`codex exec fork`）时返回清晰的 `UNSUPPORTED_BY_CODEX_VERSION` 提示。
- **跨平台支持（macOS / Linux / Windows）**：基于 `cross-spawn` 启动本机 `codex`（自动兼容 Windows `.cmd` 入口），并在超时/取消时清理子进程树。
- **长任务防超时**：实时解析 JSONL 事件流并通过 MCP `notifications/progress` 推送进度，默认每 15 秒发送保活心跳。
- **自动复用本机 Codex 登录态**：无需在 MCP 里重复填写 API Key，直接复用你本机 `codex login` 与 `~/.codex/config.toml` 默认模型/推理强度配置。

---

## 前置要求

1. **Node.js >= 20**
2. 已安装并登录 **OpenAI Codex CLI**：
   ```bash
   npm install -g @openai/codex
   codex login
   codex --version
   ```

---

## 快速安装与接入 Antigravity / `agy` CLI

> **给 AI / Antigravity 自动安装的指引**：如果你把本仓库链接发给 Antigravity，让它按以下步骤完成即可：
> 1. 选择下方「方式 A（GitHub 全局安装）」或「方式 B（Clone 本地构建）」安装；
> 2. 探测本机稳定的 `node` 与 `codex` 绝对路径（若使用 `fnm`/`nvm`，请勿写入临时 multishell 路径，优先用稳定路径如 `~/.local/share/fnm/aliases/default/bin/node` 或 `/opt/homebrew/bin/node`）；
> 3. 将配置写入 Antigravity 全局 MCP 配置文件：
>    - **macOS / Linux**：`~/.gemini/config/mcp_config.json`
>    - **Windows**：`%USERPROFILE%\.gemini\config\mcp_config.json`
> 4. 在 Antigravity 右上角 **Additional Options (`...`) > MCP Servers** 刷新或重启客户端生效。

### 方式 A：直接从 GitHub 全局安装（最省事）

```bash
npm install -g git+https://github.com/xmdjy/mcp-to-codex.git
```

安装完成后，在 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`）中添加：

**macOS / Linux：**
```json
{
  "mcpServers": {
    "codex": {
      "command": "mcp-to-codex",
      "env": {
        "CODEX_BIN": "codex",
        "CODEX_MCP_TIMEOUT_SEC": "300"
      }
    }
  }
}
```

**Windows：**
```json
{
  "mcpServers": {
    "codex": {
      "command": "cmd",
      "args": ["/c", "mcp-to-codex"],
      "env": {
        "CODEX_BIN": "codex",
        "CODEX_MCP_TIMEOUT_SEC": "300"
      }
    }
  }
}
```

### 方式 B：本地 Clone 构建（推荐用于二次开发）

```bash
git clone https://github.com/xmdjy/mcp-to-codex.git
cd mcp-to-codex
npm install
npm run build
```

然后在 `~/.gemini/config/mcp_config.json` 中添加（将路径替换为你本机的实际路径）：

**macOS / Linux：**
```json
{
  "mcpServers": {
    "codex": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/mcp-to-codex/dist/index.js"],
      "env": {
        "CODEX_BIN": "/absolute/path/to/codex",
        "CODEX_MCP_TIMEOUT_SEC": "300"
      }
    }
  }
}
```

**Windows：**
```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["C:/path/to/mcp-to-codex/dist/index.js"],
      "env": {
        "CODEX_BIN": "codex",
        "CODEX_MCP_TIMEOUT_SEC": "300"
      }
    }
  }
}
```

> **提示**：GUI 启动的 Antigravity 可能不继承终端的 `PATH`。如果连接失败，请把 `command` 和 `CODEX_BIN` 都写成绝对路径（macOS/Linux 用 `which node` / `which codex` 查看，Windows 用 `where node` / `where codex` 查看）。

---

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_BIN` | `codex` | Codex CLI 可执行文件名或绝对路径 |
| `CODEX_MCP_DEFAULT_MODEL` | *(沿用 `~/.codex/config.toml`)* | 工具未传 `model` 时的默认模型 |
| `CODEX_MCP_DEFAULT_REASONING_EFFORT` | *(沿用 `~/.codex/config.toml`)* | 默认推理深度（`low` / `medium` / `high`） |
| `CODEX_MCP_TIMEOUT_SEC` | `300` | 默认超时时间（秒） |
| `CODEX_MCP_HEARTBEAT_MS` | `15000` | 无事件时的 progress 保活心跳间隔（毫秒） |
| `CODEX_MCP_LOG_LEVEL` | `info` | `stderr` 日志级别（`debug` / `info` / `warn` / `error`） |

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
```

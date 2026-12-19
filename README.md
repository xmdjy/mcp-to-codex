# mcp-to-codex

一个轻量、跨平台、跨版本兼容的 TypeScript MCP Server（`stdio`），让 **Gemini（Antigravity & `agy` CLI）** 或任意标准 MCP 客户端直接调用本机 **OpenAI Codex CLI** 协同干活。

## 核心工具（6 个）

| 工具名 | 场景 | 默认沙箱权限 | MCP `readOnlyHint` |
| :--- | :--- | :--- | :---: |
| `codex_discuss` | 发散性讨论、方案碰撞、只读代码分析；支持 `sessionId` 多轮续聊、`forkFromSessionId` 分叉探索、`perspective` 角色视角 | **锁定 `read-only`** | `true` |
| `codex_exec` | 编码派活、重构、调试修复；支持 `sessionId` 续聊、`--worktree` 隔离、`--add-dir`、`-i` 图片输入 | 默认 `read-only`（改代码时显式传 `workspace-write`） | `false` |
| `codex_review` | 代码审查（未提交改动 / `--base` 分支 / `--commit` 提交） | **锁定 `read-only`** | `true` |
| `codex_job` | 按 `jobId` 等待结果、查询状态或取消任务 | 沿用原任务沙箱 | `false` |
| `codex_status` | 查看选中的 CLI 路径、版本、登录状态、配置默认值和超时设置 | 无模型调用 | `true` |
| `codex_models` | 查询可见模型 ID 和列表来源 | 无模型调用 | `true` |

省略 `codex_discuss` 的 `cwd` 时，服务复用用户私有目录 `~/.mcp-to-codex/discuss/`（POSIX 权限 `0700`）。显式传入的目录仍受 `CODEX_MCP_ALLOWED_ROOTS` 限制。

### 模型和版本选择

默认省略 `model` 和 `reasoningEffort`，沿用 Codex 配置。要覆盖模型时，先调用 `codex_models`。它使用 App Server 的 `model/list`，失败时标注 `source: "cache"`，缓存可能过期或为空。模型可见性不保证账号额度或服务可用。执行仍由 CLI 负责。

例如，传入 `gpt-6.3`，若可见列表仅有 `gpt-6.3-astra` 匹配，则自动补全。精确 ID 优先，多项匹配返回 `AMBIGUOUS_MODEL`。简写解析优先使用五分钟内的本地缓存，否则尝试实时查询。未知 ID 交由 CLI 验证，显式自定义提供商跳过自动补全。`meta.modelOverride` 表示传给 CLI 的值。`configuredModel` 和 `configuredReasoningEffort` 仅反映请求、MCP 设置与简单的顶层 TOML 设置，工作区和 profile 可能另有覆盖。

`CODEX_BIN=auto` 或 `codex` 会在每次请求前检查桌面端配置及托管安装，优先选择正式版，再按版本号排序，PATH 作为后备。显式路径固定使用指定文件。探测失败才尝试下一候选，已开始的任务不会自动重跑。

### 长任务与后台查询

前三个工具默认最多等待 30 秒。届时尚未完成的任务会自动转入后台，客户端收到 `state: "running"`、`jobId` 和 `suggestedArgs`。传入 `waitSec: 0` 可立即返回。等待结束不会重启任务或重置执行超时。

将 `suggestedArgs` 直接传给同一用户及相同权限配置下的 `codex_job` 即可继续等待。如果仍在运行，重复调用即可，无需重新提交原任务。

```json
{ "jobId": "<返回的 jobId>", "action": "wait", "waitSec": 30 }
```

`action` 默认为 `wait`。仅查询状态用 `status`，取消任务用 `cancel`，这两种操作都应省略 `waitSec`。若默认等待为 0，建议显式传入正数等待时间，避免高频查询。

stdio 服务将任务状态、会话 ID、结果和错误保存到 `~/.mcp-to-codex/jobs.sqlite`，其中可能包含代码、摘要或诊断文本。POSIX 目录权限为 0700，文件为 0600。默认完成后可查询 30 分钟，磁盘最多保留 64 个完成记录、32 MiB 序列化快照。过期后由运行中的服务定期清理，或在下次启动时清理。

客户端关闭 stdin 后，原进程会尝试等待在途任务结束。新连接可使用原 jobId 查询、等待或取消。若客户端进一步发送 SIGTERM 或强制结束进程，任务可能取消或标为 `INTERRUPTED`。检查工作区后再决定是否用 sessionId 续聊。若原进程退出但记录的 CLI 子进程仍存活，任务标为 `owner_lost` 并保留写锁，直至该子进程结束。此时不对失去归属的进程执行远程取消。写任务按 Git 工作树和额外写目录互斥，跨进程共享并发上限。

`phase`、`startedAt` 和 `lastActivityAt` 用于判断进度，时间为 Unix 毫秒。心跳不会刷新业务活动时间。执行总上限与单次等待分开计时。可选的静默超时仅监控 CLI 标准输出，长时间推理也可能没有输出，默认关闭。常见错误包括 `AUTH_REQUIRED`、`MODEL_UNAVAILABLE`、`NETWORK_ERROR`、`RATE_LIMITED`、`IDLE_TIMEOUT` 和 `TIMEOUT`。

## 特性亮点

- **跨版本兼容 `codex-cli`**：首次调用自动探测本机 `codex --version` 与 `codex exec --help` 并缓存能力；
  - JSON 流标志自动择优（`--json` → `--experimental-json` → 纯文本回退）；
  - 老版本缺少 `codex exec review` 或传入非空自定义 `prompt` 时，自动降级为只读 `codex exec` 审查。Markdown 首行和 `meta.degradationReason` 会标明原因。未指定目标时默认审查未提交改动。
  - 请求本机版本不支持的高级参数（如 `--worktree`、`codex exec fork`）时返回清晰的 `UNSUPPORTED_BY_CODEX_VERSION` 提示。
- **跨平台支持（macOS / Linux / Windows）**：基于 `cross-spawn` 启动本机 `codex`（自动兼容 Windows `.cmd` 入口），并在超时/取消时清理子进程树。
- **长任务防超时**：实时解析 JSONL 事件流并通过 MCP `notifications/progress` 推送进度，默认每 15 秒发送保活心跳。
- **自动复用本机 Codex 登录态**：无需在 MCP 里重复填写 API Key，直接复用你本机 `codex login` 与 `~/.codex/config.toml` 默认模型/推理强度配置。

---

## 前置要求

1. **Node.js >= 22.13.0**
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
        "CODEX_MCP_TIMEOUT_SEC": "1800"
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
        "CODEX_MCP_TIMEOUT_SEC": "1800"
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
        "CODEX_MCP_TIMEOUT_SEC": "1800"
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
        "CODEX_MCP_TIMEOUT_SEC": "1800"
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
| `CODEX_MCP_DEFAULT_REASONING_EFFORT` | *(沿用 `~/.codex/config.toml`)* | 默认推理深度，支持值取决于模型 |
| `CODEX_MCP_IDLE_TIMEOUT_SEC` | `0` | 0 关闭，1–1800 秒无标准输出则终止 |
| `CODEX_MCP_TIMEOUT_SEC` | `1800` | Codex 执行超时（10–1800 秒），可用 `timeoutSec` 覆盖 |
| `CODEX_MCP_ALLOW_DANGER_FULL_ACCESS` | `false` | 设为 `true` 才允许 `codex_exec` 显式请求 `danger-full-access` |
| `CODEX_MCP_ALLOWED_ROOTS` | 未设置 | 限制显式 `cwd`、`addDirs` 和 `images` 的真实路径。填写已有目录，macOS/Linux 用 `:` 分隔，Windows 用 `;` 分隔 |
| `CODEX_MCP_MAX_CONCURRENT_JOBS` | `4` | 同时运行的任务上限（1–32） |
| `CODEX_MCP_DEFAULT_WAIT_SEC` | `30` | 提交任务或调用 `codex_job` 等待结果时的默认等待时间（0–120 秒） |
| `CODEX_MCP_JOB_TTL_MS` | `1800000` | 任务结束后的结果保留时间（60000–86400000 毫秒），默认 30 分钟 |
| `CODEX_MCP_HEARTBEAT_MS` | `15000` | 无事件时的 progress 保活心跳间隔（毫秒） |
| `CODEX_MCP_LOG_LEVEL` | `info` | `stderr` 日志级别（`debug` / `info` / `warn` / `error`） |

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
npm run test:stdio  # 需先构建，在 POSIX 下使用模拟 CLI 测试断线重连
```

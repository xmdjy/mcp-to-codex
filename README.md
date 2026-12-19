<p align="center">
  <img src="assets/icon.svg" width="88" height="88" alt="">
</p>

<h1 align="center">mcp-to-codex</h1>

<p align="center">让 Gemini 和其他 MCP 客户端调用本机 Codex CLI，讨论方案、修改代码、审查变更。</p>

> 试着对 Gemini 说「请 Codex 审查当前未提交的改动，找出可能导致测试失败的地方。」

| 工具 | 核心功能 |
| --- | --- |
| `codex_discuss` | 讨论方案、只读分析代码，支持多轮追问。 |
| `codex_exec` | 修复缺陷、重构代码。默认只读，写入需显式授权。 |
| `codex_review` | 只读审查未提交的改动、分支差异或指定提交。 |
| `codex_job` | 查看进度、取消任务，或在重连后取回结果。 |
| `codex_models` | 列出当前可见的模型及其完整 ID。 |
| `codex_status` | 查看 CLI 版本、登录状态、默认模型和超时设置。 |

[安装与配置](docs/guide.md#前置要求) · [模型选择](docs/guide.md#模型和版本选择) · [长任务与重连](docs/guide.md#长任务与后台查询)

# Agent Note: 统一运行时打开与已实测能力声明

Status: proposed

[English](2026-12-24-runtime-unified-open.md) | 中文

## 问题

`AgentRuntime` 目前只定义了 `open(ref)` 和 `shutdown()`。调用方无法在打开会话时传入最新的 `cwd` 或 `mcpServers` 等配置，各个适配器对外暴露的入口也不一致。在 `@cherrystudio/agent-runtime-acp` 中，`AcpThreadHandle<Desktop>` 将外部调用方与桌面端聊天拆成两条路径：外部 `open()` 会跳过 `session/resume`，并在活跃会话已存在时忽略配置变更。不同 Harness 在活跃或共享进程上恢复会话时对 MCP 服务的处理语义也各不相同（全量替换、增量合并或复用旧配置）；缺少经过实测的显式契约时，调用方要么静默丢弃不支持的选项，要么在恢复后泄漏旧 MCP 端点。

## 提案

在 `@cherrystudio/agent-runtime` 中扩展 `AgentRuntime<CreateOptions, OpenOptions, Handle>`，增加可选的 `capabilities`、可选的 `create(options)` 以及带配置的 `open(ref, options?)`。

定义只记录已实测事实的精简 `RuntimeCapabilities` 契约：

- `refusedOptions` — 在原生创建或打开前即拒绝的会话选项，包含针对 stdio `env` 或 HTTP `headers` 的 `mcpServerCredentials`。
- `resumeSemantics` — 已实测的恢复行为，包含活跃或共享进程上的 `mcpServersMode`（`replace` | `merge` | `reuse`）。
- `mcpTransports` — 已验证的会话级 MCP 传输方式（`stdio` | `http`）。
- `mcpToolsListChanged` — 运行中会话对 `notifications/tools/list_changed` 的已实测响应（`full` | `additions` | `none`）。

在 `@cherrystudio/agent-runtime` 中提供纯函数辅助方法，用于在调用前校验拒绝选项，并判断恢复会话时 MCP 配置变更是否允许复用活跃或共享进程（仅 `replace` 允许任意变更；`merge` 禁止移除或改名；`reuse` 和未声明的 Harness 必须使用新进程）。

统一 `@cherrystudio/agent-runtime-acp`：

- 移除 `AcpThreadHandle<Desktop>` 类型分叉，让外部与桌面端共享同一句柄形态及恢复路径（按 Harness 偏好协商 `session/resume` 或 `session/load`）。
- 允许 `open(thread, options?)` 在调用点直接传入配置，未传入时再回退到 `loadConfiguration(thread)`。
- 在原生创建或打开前强制校验 `refusedOptions`，并在活跃会话遇到不兼容的 MCP 变更时返回 `fresh-process-required`，不再静默返回旧配置。
- 为已实测的 ACP 预设（`copilot`、`kimi`、`minimax`、`antigravity`、`vibe`、`poolside`、`goose`、`qwen`、`zcode`）声明 `capabilities`，并在桌面端 `AcpConnection` 中使用同一恢复策略，当 Harness 无法安全替换 MCP 时自动隔离恢复会话。

让 `@cherrystudio/agent-runtime-claude-code`、`@cherrystudio/agent-runtime-pi`、`@cherrystudio/agent-runtime-pi-durable`、`@cherrystudio/agent-runtime-codex` 与 `@cherrystudio/agent-runtime-cursor` 对齐统一的 `AgentRuntime` 泛型契约或导出已实测的 `RuntimeCapabilities`，同时保留现有直接调用接口。

## 考虑过的替代方案

大而全的推测性能力矩阵会制造未经验证的布尔标志并掩盖原生差异。继续保留桌面端专有的 ACP 钩子会让外部与桌面端恢复语义持续分叉。未来引入外部 MCP Gateway 可以缓解旧端点问题，但当调用方直接挂载 MCP 服务时，运行时自身仍必须提供诚实的恢复语义。

## 验收标准

- AC1 — `@cherrystudio/agent-runtime` 导出 `AgentRuntime<CreateOptions, OpenOptions, Handle>`、`RuntimeCapabilities`、前置拒绝选项校验与 MCP 恢复复用判断，并由单元测试覆盖 `replace`、`merge`、`reuse` 及未声明默认值 (verification: unit)
- AC2 — `@cherrystudio/agent-runtime-acp` 移除 `AcpThreadHandle<Desktop>` 类型分叉，允许外部 `open(thread, options?)` 传入调用点配置并协商 `session/resume` 或 `session/load`，在原生派发前拒绝已声明的不支持选项，并在活跃会话 MCP 变更不兼容时返回 `fresh-process-required` (verification: unit)
- AC3 — 已验证的 ACP CLI 预设声明 `capabilities`，且桌面端 `AcpConnection` 在恢复无法由 Harness 安全替换 MCP 配置的会话时不复用共享进程 (verification: unit)
- AC4 — Claude Code、Pi、Pi Durable、Codex 和 Cursor 运行时包对齐统一的 `AgentRuntime` 契约或导出已实测的 `RuntimeCapabilities`，其中 `ClaudeCodeRuntime.open(thread, options?)` 与 `createPiRuntime()` 由单元测试覆盖 (verification: unit)

## 风险

未验证的 Harness 省略 `resumeSemantics`，在 MCP 变更时会保守隔离，测量补齐前可能增加进程数。若错误声明 `mcpServersMode`，会导致旧 MCP 泄漏或过度隔离，因此预设仅记录有直接 Harness 实测证据的模式。

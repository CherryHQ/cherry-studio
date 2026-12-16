# Agent Note: 让 Claude Code 延迟 MCP 工具经由 ToolSearch 可达

Status: implemented

[English](2026-12-16-claude-code-tool-search-loader.md) | 中文

## Problem

Claude Code 智能体会话强制 `ENABLE_TOOL_SEARCH=auto` 并拦截所有覆盖，因此用户层面的 `false` 无法到达 SDK 子进程。当 SDK 延迟 MCP 工具时，`ToolSearch` 加载器走普通审批路径而非预先批准，而显式禁用 `ToolSearch` 也被忽略。延迟会话可能把 `ToolSearch` 写成加载入口，但实际不存在可用加载器，导致所有延迟 MCP 工具不可用，且用户侧没有补救手段（#26728）。

## Decision

按“显式 agent `env_vars` > 有效 login-shell 值 > Cherry `auto` 默认值”解析 `ENABLE_TOOL_SEARCH`。接受 `true`、`false`、`auto`、`auto:<percent>`（大小写不敏感，忽略首尾空白）。显式空字符串表示取消该变量，采用 SDK 默认行为；无效非空值记警告并保留当前值。

预先批准加载器：除非被禁用，`ToolSearch` 进入 `allowedTools`，且 `canUseTool` 在禁用检查后直接放行。它只拉取工具 schema，不做工作区、网络或副作用操作。

尊重显式禁用：`disallowedTools` 中的 `ToolSearch` 生效。当连接模型不支持动态加载声明，或 `disallowedTools` 包含 `ToolSearch` 时，会话 warmup 将 `ENABLE_TOOL_SEARCH` 置为 `false`（而非删除：CLI 2.1.311 在变量缺失时默认启用），强制一次性前置加载全部工具，保持“有加载器或前置加载”的不变式，并让显式 `false` 穿透路由保持生效。

## Alternatives considered

- 继续拦截 `ENABLE_TOOL_SEARCH`：延迟失效时用户无法自救，正是本次故障。
- 所有会话强制前置加载：放弃 SDK `auto` 阈值，大 MCP 集合每轮都付出完整 schema 成本。
- 现在增加设置界面开关：env 逃生通道已覆盖补救需求，开关只是重复同一优先级，暂缓。

## Consequences

用户可在单个 agent（或操作系统层面）设置 `ENABLE_TOOL_SEARCH=false`，在延迟异常时一次性前置加载全部工具定义。其余会话保持 `auto` 行为，加载器预先批准且不再弹窗。显式禁用 `ToolSearch` 即禁用延迟，而不会产生“延迟了但没有加载器”的状态。不兼容动态加载的模型路由保持现有前置回退。

## Verification

- Regression — `pnpm vitest run src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/toolConditions.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/agentTools.test.ts`：覆盖 `auto` 默认、login-shell 与 agent 覆盖、非法/空值处理、`ToolSearch` 预批准与禁用，以及禁用加载器时的前置回退。
- Regression — `pnpm vitest run src/main/services/localRuntime/__tests__/launch.test.ts`：定时 Claude 启动仍从终端环境剥离托管的 `ENABLE_TOOL_SEARCH`。
- Regression — `pnpm typecheck:node`：node 工程类型检查通过。
- Regression — `pnpm exec oxlint --deny-warnings <touched files>`：lint 通过。

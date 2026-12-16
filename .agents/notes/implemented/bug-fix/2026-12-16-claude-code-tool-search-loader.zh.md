# Agent Note: 尊重 Claude Code 工具搜索环境变量覆盖

Status: implemented

[English](2026-12-16-claude-code-tool-search-loader.md) | 中文

## Problem

Claude Code 智能体会话强制 `ENABLE_TOOL_SEARCH=auto` 并拦截所有覆盖，因此用户层面的 `false` 无法到达 SDK 子进程。Issue #26728 报告延迟 MCP 工具不可用；强制设置环境变量使用户无法通过关闭延迟加载来绕过问题。原始 Windows/服务商故障尚未复现。

## Decision

按“显式 agent `env_vars` > 有效 login-shell 值 > Cherry `auto` 默认值”解析 `ENABLE_TOOL_SEARCH`。接受 `true`、`false`、`auto`、`auto:<percent>`（大小写不敏感，忽略首尾空白）。显式空字符串表示取消该变量，采用 SDK 默认行为；无效非空值记警告并保留当前值。

当连接模型不支持动态加载声明时，会话 warmup 设置 `ENABLE_TOOL_SEARCH=false`。仅删除变量并不足够：测试的 CLI 2.1.311 在变量缺失时仍启用搜索。兼容的路由保留解析后的环境变量值。

ToolSearch 的注入、schema 加载和加载器权限仍由 SDK 负责。使用 SDK 0.3.311 / CLI 2.1.311 的协议黑盒实验在没有 ToolSearch 允许规则时成功加载并调用了延迟 MCP 工具；即使宿主权限回调一律拒绝，也没有收到 ToolSearch。在 SDK 边界禁用加载器已经会得到前置 schema。这些观察不足以支持 Cherry 专门批准加载器或额外添加禁用加载器的回退。

## Alternatives considered

- 继续拦截 `ENABLE_TOOL_SEARCH`：当服务商或会话无法使用延迟加载时，用户无法将其关闭。
- 所有会话强制前置加载：放弃 SDK `auto` 阈值，大 MCP 集合每轮都付出完整 schema 成本。
- 现在增加设置界面开关：env 逃生通道已覆盖补救需求，开关只是重复同一优先级，暂缓。

## Consequences

用户可在单个 agent（或 login-shell 环境）中设置 `ENABLE_TOOL_SEARCH=false`，前置加载工具定义。其余会话保留 SDK 的 `auto` 行为。不兼容的模型路由显式禁用搜索。这提供了配置补救手段，但不声称已经确定或修复原始加载器缺失的根因。

## Verification

- Regression — `pnpm exec vitest run src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/toolConditions.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/agentTools.test.ts src/main/services/localRuntime/__tests__/launch.test.ts`：覆盖环境变量默认值与覆盖、非法/空值处理、不兼容模型的前置加载、现有工具策略及定时启动环境隔离。
- Regression — macOS 上使用 SDK 0.3.311 / CLI 2.1.311 的协议黑盒实验：通过真实 stdio MCP 服务和捕获的 Messages 请求，验证无需预批准加载器即可延迟加载、显式 `false` 时前置发送 schema，以及禁用 ToolSearch 时的 SDK 回退。模型回复和 token 计数来自本地模拟端点；Windows、Cherry 网关和原始服务商尚未验证。

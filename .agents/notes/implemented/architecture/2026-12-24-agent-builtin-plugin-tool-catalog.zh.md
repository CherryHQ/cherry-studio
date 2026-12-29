# Agent Note: 智能体编辑弹窗的内置插件工具目录

Status: implemented

[English](2026-12-24-agent-builtin-plugin-tool-catalog.md) | 中文

[首发简化提案](../../proposed/simplification/2026-12-29-plugin-contribution-declarations.md)计划把全量一致性检查收窄到用户可配置的工具和分组。设置的同步读取、运行时策略和已保存的选择仍由本决策约束。

## Problem

智能体编辑弹窗的内置工具列表来自各运行时自己的目录（`AgentRuntimeCapabilities.builtinTools`）。Claude Code 的 registry 里手抄了一部分内置插件的进程内 MCP 工具，而 Pi Durable 只列出原生工具，再从 Claude Code 的目录里借来两个 `kb_*` 条目。结果是联网搜索、图像生成、定时任务、Gen UI 等内置插件工具只在某一个运行时出现，或者两边都没有，尽管会话策略已经对它们统一应用了 per-Agent 的 `disabledTools`。新增插件工具或运行时都不会同步更新这个弹窗。

## Decision

编辑弹窗目录改为由两个所有者组合，不再挂在运行时能力对象上：

- 运行时原生工具由 `src/shared/ai/agentNativeTools.ts` 提供（Claude SDK 原生工具和 Pi 的 `PI_BUILTIN_TOOLS`），不包含 MCP 工具。
- 内置插件工具由 `src/shared/ai/builtinPluginTools.ts` 提供，声明 `builtinAgentPlugins` 贡献的每个工具的 exposure（`user` / `internal`）、分类、知识库范围要求、全局开关和设置页路径。Browser 与 Computer Use 声明为分组行。
- 渲染层的 `getAgentBuiltinTools` 组合原生工具与用户面插件工具；`BuiltinToolsField` 不再硬编码 Browser 和 Computer Use。两个运行时现在展示同一组内置插件工具，并写入规范的 `mcp__server__tool` id 到 `disabledTools`。
- `gen-ui/render_ui` 现在也进入智能体工具列表。全局 `chat.gen_ui.enabled` 仍控制可用性（关闭时该行置灰），同时智能体可以通过 `disabledTools` 单独关闭。
- main 侧测试校验共享目录与内置插件清单中所有非 automation 的工具及分组一致。

## Alternatives considered

- **保留各运行时目录，逐个补上缺失的插件工具。** 这会重复造成本次不一致的漂移，并继续把插件归属拆在三处。
- **由 main 通过 IpcApi 投影目录。** 这样插件清单是唯一来源，但会为静态元数据增加异步加载和 IPC 契约；共享目录加清单一致性测试让编辑弹窗保持同步渲染。
- **现在就从 Claude Code 工具 registry 中删除进程内 MCP 条目。** Claude Code 的 `resolveDisallowedTools` 仍依赖这些条目来屏蔽被禁用的插件工具，因此它们暂时保留用于策略，后续再把过滤迁到插件层。

## Consequences

- 增删内置插件工具需要同步更新 `builtinPluginTools.ts`；两边不一致时一致性测试会失败。
- 智能体编辑弹窗与创建结果摘要会一致地统计插件工具；Browser/Computer Use 分组行不进入摘要计数，与之前行为一致。
- Gen UI 之前“仅全局开关”的选择在智能体会话中放宽：保留全局开关，同时提供按智能体关闭。Gen UI 的 note 已同步更新。
- Claude Code 的 registry 仍保留重复的插件 MCP 条目用于策略，合并它们是后续工作。

## Verification

- AC1 — `pnpm exec vitest run src/main/services/plugins/__tests__/builtinPluginTools.test.ts`：共享目录与内置插件清单中的所有工具以及 Browser/Computer Use 分组一致。
- AC2 — `pnpm exec vitest run src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts src/renderer/components/resourceCatalog/dialogs/components/__tests__/builtinTools.test.ts src/renderer/components/resourceCatalog/dialogs/components/__tests__/BuiltinToolsField.test.tsx`：运行时原生工具列表保持不变，两个运行时都包含内置插件工具，知识库工具只在绑定知识库后出现，开关写入预期的 `disabledTools` id。
- AC3 — `pnpm exec vitest run src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`：智能体创建/编辑流程和能力摘要保持原有计数与行为。

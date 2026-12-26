# Agent Note: 助理可选代码模式

Status: implemented

[English](2026-12-03-code-mode-opt-in.md) | 中文

## 问题

Issue #25379 指出，每个智能体轮次都会把全部工具/MCP 定义和完整工具结果载入上下文，在本地模型（OVMS/llama.cpp）有限的上下文窗口下很容易耗尽。需求是提供可选的代码模式，让模型用生成的代码串联多次工具调用，只有最终过滤后的输出回到上下文，同时保留每个工具原有的审批规则。

## 决策

助理新增可选的 `settings.enableCodeMode`（默认为 `false`，在 `AssistantSettingsSchema` 中为可选字段，旧数据无需迁移即可解析）。在工具选择非空时开启后，`applyDeferExposition` 会强制延迟除 `generate_image` 外的所有 `auto` 工具（其直接工具部件承载内联预览与导出，且嵌套执行会拒绝该工具），并在 `tool_search` / `tool_inspect` / `tool_invoke` 之外额外注入 `tool_exec`；没有任何工具被延迟时则只注入 `tool_exec`。延迟工具系统提示新增 `tool_exec` 用法说明，指导单单元串联（`tools.invoke`、`parallel`/`settle`、必须 `return`；中间工具结果留在单元内，但返回值与捕获的日志会进入上下文）。需要审批的工具保持 `defer: 'never'`，继续内联，并在 `tool_exec` / `tool_invoke` 内被拒绝并引导直接调用；`render_ui` 出于同样的直接部件原因在嵌套时也被拒绝。

## 考虑过的替代方案

- 默认启用 `tool_exec`。已拒绝：工作线程沙箱以完整注册表权限运行模型生成的代码，默认路径有意避开该特权面。
- 在本次变更中同时构建会话级常驻 REPL 与后台 `poll` 工具。已延期：#25379 的产品决策要求可选开关等在 #21313 的原生工具搜索加代码模式路径落地后再评估；本次变更只在现有架构上交付单单元可选能力，不重复建设那条路径。
- 连 `never` 工具也强制延迟。已拒绝：延迟审批门控工具会绕过 SDK 的原生审批门控，因此即使开启代码模式也不会延迟 `never` 条目（含强制确认的 MCP 工具）。

## 后果

关闭代码模式时，工具展示、提示词与特权面与原来一致。开启后，即使是很小的工具集合也会展示搜索加执行路径，并指导模型对扇出、过滤与条件流程优先使用 `tool_exec`。`tool_exec` 保持 60 秒超时、中止传播与审批拒绝；子调用经过请求级注册表，保持 `applies()` 作用域，接收合并了请求与单元取消的请求上下文信号，受信任的终止性失败在宿主侧捕获并重新标记到外层输出上，使循环终止仍能停下。

## 验证

- AC1 — `shouldDefer.test.ts` 检查 `forceDeferAuto` 会延迟微小自动池，且从不延迟 `never` 条目：`pnpm vitest run src/main/ai/tools/adapters/aiSdk/exposition/__tests__/shouldDefer.test.ts` 通过。
- AC2 — `applyDeferExposition.test.ts` 检查代码模式会强制延迟并注入 `tool_exec`、无延迟时只注入 `tool_exec`、默认不注入：`pnpm vitest run src/main/ai/tools/adapters/aiSdk/exposition/__tests__/applyDeferExposition.test.ts` 通过。
- AC3 — `assembleSystemPrompt.test.ts` 检查仅在展示 `tool_exec` 时才宣传，并包含审批说明：`pnpm vitest run src/main/ai/runtime/aiSdk/params/__tests__/assembleSystemPrompt.test.ts` 通过。
- AC4 — `assistantForm.test.ts` 检查表单默认关闭代码模式、显式开启可回绕、切换时仅输出该开关：`pnpm vitest run src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts` 通过。
- Regression — `pnpm vitest run src/main/ai/tools/adapters/aiSdk/meta/exec/__tests__/runtime.test.ts src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` 通过；`pnpm run typecheck:node`、`pnpm run typecheck:web`、`pnpm i18n:check`、`pnpm docs:check`、`pnpm format:check` 通过；变更文件的 `oxlint`/`eslint` 通过。

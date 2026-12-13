# Agent Note: 移除未注入的 AI SDK `tool_exec` 元工具

Status: implemented

[English](2026-12-14-remove-ai-sdk-tool-exec.md) | 中文

## 问题

AI SDK 工具注册表在 `tool_search`、`tool_inspect` 和 `tool_invoke` 之外还定义了第四个元工具 `tool_exec`。它在由 `eval` 源码字符串启动的 `worker_threads` worker 中运行模型编写的 JavaScript，并通过 `tools.invoke` 访问注册表中的所有工具。`applyDeferExposition` 从未注入它，也没有生产代码引用 `createToolExecTool`。工具注册表参考文档写明，它打算在出现具体需求后通过 Preference 开关重新启用。

这条调用链共 632 行，分布在 `meta/toolExec.ts`、`meta/exec/runtime.ts`，以及 `codeMode/runtime.ts`、`worker.ts` 和 `schemaToTypeScript.ts`。`schemaToTypeScript.ts` 没有其他使用方。两个测试文件共 341 行，只测试这条链。文档已说明这套 worker 编排不是安全 sandbox，原样重新启用会把完整的 Node 权限暴露给模型输出。

## 决策

AI SDK 注册表不提供代码执行元工具。已注入的三个元工具就是全部元工具，其中只有 `tool_invoke` 会运行注册表工具，因此它是这些元工具中唯一在运行时调用 `isApprovalGated` 的。

Agent 的代码执行由 Pi agent 运行时的原生 `codemode` 负责。`tool_exec` 这个名字在已表示 Pi 历史数据的位置继续可读：渲染端元工具视图、`builtinToolAdapter`、`piBuiltinTools` 中指向 `codemode` 的别名、`PiMessageMetadata`，以及 `packages/agent-runtime-pi-durable`。

## 备选方案

- 保留代码，等待将来的 Preference 开关：否决。它没有调用方也没有计划，测试让死代码保持通过，而且任何重新启用都需要真正的执行边界，而不是这个 worker。
- 把 worker 移到 sandbox 包下：否决。sandbox 工作的目标是通过自身后端实现进程级隔离，而不是这个进程内 worker。

## 影响

用户和模型都不会察觉变化，因为这个工具从未提供过。将来如果 AI SDK 需要代码执行工具，应基于真正的隔离边界重新做决策。被删除的实现保留在本次变更之前的 git 历史中。

## 验证

- AC1 — `git grep -nE "codeMode/|meta/exec|createToolExecTool|(^|[^_])TOOL_EXEC_TOOL_NAME|schemaToTypeScript" -- src packages` 无输出。
- AC2 — `pnpm test:main src/main/ai/tools/adapters/aiSdk/exposition/__tests__/applyDeferExposition.test.ts src/main/ai/runtime/aiSdk/params/__tests__/assembleSystemPrompt.test.ts` 通过。

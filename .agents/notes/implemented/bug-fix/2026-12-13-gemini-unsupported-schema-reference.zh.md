# Agent Note: 丢弃 Google 适配器无法解析引用的 Gemini 工具

Status: implemented

[English](2026-12-13-gemini-unsupported-schema-reference.md) | 中文

## Problem

Cherry 固定依赖 `@ai-sdk/google@3.0.146`。它的 `convertJSONSchemaToOpenAPISchema` 只通过 `getReferencedDefinition` 解析 `$ref`，而该函数只接受指向 root `$defs` 或 `definitions` 直接子项的指针，其余一律走 `throwUnsupportedReference`：指向定义内部的指针、指向 `properties` 的指针、root 指针、外部 URI、缺失的定义、编码后的斜杠、非法的波浪号转义，以及非字符串 `$ref`。这会在构建请求期间抛出 `UnsupportedFunctionalityError`，而 `prepareFunctionDeclaration` 只在错误是递归引用错误时才退回到 `parametersJsonSchema`，于是其它不受支持的引用都会向上抛出并让整轮失败：只要一个工具的 schema 不可用，其余工具全部作废，用户看到的是内部错误而不是回答。

中间件上游没有任何一层过滤这类引用。MCP 工具会把服务端原始的 JSON Schema 直接带进请求，因为 `createMcpInputSchema` 只归一化 root 对象并挂上编译好的校验器。

## Decision

`toolSchemaCompatibility` 里既有的原生 Gemini 兼容 pass，按适配器自身的遍历与接受条件判定可达性：节点自身的 `$ref`，加上 `properties` / `items` / `allOf` / `anyOf` / `oneOf`，并且只通过引用进入定义，名称解码与转义规则也保持一致。当某个工具的可达引用是适配器无法解析的那一类时，本轮直接丢掉该工具，而不是让整轮失败。schema 不做重写也不做内联，工具仍然按它发布时的声明做本地校验。

这种降级是显式告知而不是静默发生：主进程只向主窗口广播 `ai.tool_schema.dropped`，由 `useToolSchemaDroppedNotification` 弹出一条 `toast.warning`，点名被跳过的工具。递归引用保留，因为适配器自己对它有 `parametersJsonSchema` 退路；没有任何引用可达的坏定义同样保留。既有的 `#/$defs` `anyOf` + `required` 归一化保持原样。

## Alternatives considered

- 内联可证明安全的本地 JSON Pointer，落选原因：请求里的 schema 与工具本地校验用的 schema 会就此分叉，而“证明安全”意味着要为每种指针形态重新推导适配器的兄弟键合并与环检测行为，而不是复用它自己的接受规则。
- 把目标提升到 root `$defs` 并重写引用，落选原因：它会改掉模型看到的名字，并与工具已有的定义撞名，而且仍然无法表达外部 URI、非字符串 `$ref`，以及不该承载 `$defs` 的 root。
- 维持整轮失败、只等上游 SDK 支持，落选原因：只要带着这样一个工具，每一次请求都不可用，而 Cherry 并不掌控固定版本何时变更。
- patch 或 vendored 依赖，落选原因：`patches/@ai-sdk__google@3.0.146.patch` 与版本绑定，且已经带有无关改动；在那里分叉适配器的引用语义，需要在每次升级时重新验证，并会改变该包所有消费方的行为。

## Consequences

适配器无法转换的声明在本轮对模型不可见，于是这一轮少一个工具。该判定是逐请求的，因此同名同形的工具在后续每一轮都会被再次跳过。用户会看到一条点名被跳过工具的提示。崩溃消除了，但能力有损；同时，这份对适配器遍历的镜像需要在固定版本 `@ai-sdk/google` 变更时重新核对。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/features/__tests__/toolSchemaCompatibility.test.ts`：拦住“适配器拒绝的引用形态让整个请求失败而不是只丢该工具”“可达引用被误丢”“递归引用或不可达的坏定义被误丢”以及“缺少 `ai.tool_schema.dropped` 广播”这几类回归。
- Regression — `pnpm test:renderer src/renderer/windows/main/hooks/__tests__/useToolSchemaDroppedNotification.test.ts`：拦住主窗口丢失点名被跳过工具的警告提示，以及标题与描述的本地化文案回归。

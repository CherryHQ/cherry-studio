# Agent Note：聊天视觉负载依赖 AI SDK 的 data URL 转换；诊断省略 undefined

Status: implemented

[English](2026-11-28-chat-multimodal-data-url-prefix.md) | 中文

## 问题

Issue #19254 报告单模型聊天中图片未到达视觉模型（GLM-4V-Flash 返回 1213、DeepSeek 视觉只看到文本）。追踪当前流水线可见原诊断只对中间环节成立、线路环节不成立：`convertToModelMessages` 确实把 `data:<mime>;base64,<payload>` 形式的 `FileUIPart.url` 原样复制到 `ModelMessage` 的 file `data`，但每次 `generateText`/`streamText` 在调用 provider 前运行的 AI SDK 提示转换（`ai@6.0.185` 中 `prompt/data-content` 的 `convertToLanguageModelV3DataContent`）会同时剥离 `data:` 前缀并从 data URL 头部推导媒体类型。OpenAI 兼容、DeepSeek、Anthropic 等 provider 转换器因此早已发出单层前缀、标签正确的 `image_url`。#19254 背后的 v2.0.8 捕获（图片在请求中完全缺失）已由 #19236 与 #19260 修复，两者均已在基线中。此外，`safeSerialize` 把被省略的 `undefined` 字段渲染为字面量 `"[undefined]"` 字符串，使 `requestBodyValues` 诊断看起来像线上传输的字面量。

## 决策

不在 Cherry 侧做 `data:` 剥离：`ModelMessage` 的 file/image 负载保持 `convertToModelMessages` 的产出，锁定版 AI SDK 的提示转换在 provider 边界负责剥离前缀与推导头部媒体类型。该契约由线路边界回归测试（`messageRules.dataUrlWire.test.ts`）锁定：测试在 mock `fetch` 后运行真实的 OpenAI 兼容转换器，断言单层前缀、头部推导的媒体类型（包括网关误标为 `image/png` 但实际携带 JPEG data URL 的部分、以及直接 generate 路径上声明为 `application/octet-stream` 但携带 PNG data URL 的部分），以及用户文本与图片并存。`safeSerialize` 改为与 `JSON.stringify` 一致地省略 `undefined`（对象键删除、数组元素变为 `null`、顶层变为 `null`），不再输出 `"[undefined]"`，并与 #28408 的共享引用/循环处理组合。

## 备选方案

- 在 Cherry 侧剥离 `data:` 前缀（于 `toModelMessages()` 与 `Agent.generate()` 中使用 `normalizeModelMessageFileData`），同时保留部分原有 `mediaType`：不采用。它在流式流水线中是冗余的（AI SDK 已在 provider 前剥离并重新标注），且回归直接 generate 路径——Cherry 侧剥离先行执行会销毁头部推导的媒体类型：网关 `image/png` 标签后的 JPEG 会被误标为 PNG，`application/octet-stream` 标签后的 PNG 会被 DeepSeek/OpenAI 兼容转换器静默丢弃。
- 在 Cherry 侧剥离 `data:` 前缀，但用 data URL 头部覆盖 `mediaType`：不采用。它与 `convertToLanguageModelV3DataContent` 完全重复，为在 provider 边界并不发生的双重前缀机制增加一层永久推测性兼容层；且 `image` 部分没有 `mediaType` 字段可承载头部媒体类型。大写头部、非 base64 负载等分叉风险应留在锁定版 SDK 内。
- 让 `fileProcessor.materializeNativeFilePart` 直接返回裸 base64：不采用，因为 `UIMessage` `FileUIPart.url` 约定为 `data:`/`file:` URL，渲染预览、token 统计与持久化都依赖它。
- 保留 `"[undefined]"` 作为显式调试标记：不采用，因为它会被误读为线上传输内容；省略行为与 `JSON.stringify` 语义一致。

## 后果

用户 `text + image` 回合到达 OpenAI 兼容与 DeepSeek 线路时为 `[{type:text},{type:image_url}]`，恰好一层 `data:` 前缀，媒体类型取附件 data URL 头部的声明，与既有 SDK 行为一致——本变更不改变视觉路径行为，只新增回归锁定并移除会造成回归的 Cherry 侧剥离。错误诊断不再把省略的可选项显示为 `"[undefined]"`。

## 验证

- 回归 — `pnpm exec vitest run src/main/ai/messages/__tests__/messageRules.dataUrlWire.test.ts`：真实 OpenAI 兼容线体对原生附件、网关误标部分、`application/octet-stream` file 部分与 `image` 部分均携带单层 `data:` 前缀与头部推导的媒体类型，用户文本保留。
- 回归 — `pnpm exec vitest run src/shared/utils/__tests__/serialize.test.ts`：与 `JSON.stringify` 一致地省略 `undefined`，共享引用与循环处理不变。
- 回归 — `pnpm exec vitest run src/main/ai/messages/__tests__/messageRules.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/messageCapabilities.test.ts src/main/ai/messages/__tests__/messageRules.emptyHistorySerialization.test.ts`：消息流水线、附件路由、媒体门控与既有线路边界捕获不变。
- 回归 — `pnpm exec vitest run src/shared/ai/__tests__/providerError.test.ts`：provider 错误序列化不变。

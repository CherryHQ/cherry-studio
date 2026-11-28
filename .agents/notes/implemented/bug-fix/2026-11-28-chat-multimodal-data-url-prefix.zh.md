# Agent Note：单模型聊天多模态负载发送裸 base64 媒体数据

Status: implemented

[English](2026-11-28-chat-multimodal-data-url-prefix.md) | 中文

## 问题

单模型聊天将用户图片附件物化为 `data:<mime>;base64,<payload>` 形式的 `FileUIPart.url`。`convertToModelMessages` 将该 URL 原样复制到 `ModelMessage` 的 file `data` 中，而 OpenAI/DeepSeek/智谱聊天适配器按 `data:<mime>;base64,${convertToBase64(part.data)}` 拼接（字符串原样返回），导致 `image_url` 出现双重 `data:` 前缀（`data:...;base64,data:...`），严格的视觉端点会拒绝或忽略它：DeepSeek 视觉模型只看到文本，GLM-4V-Flash 返回 1213。此外，`safeSerialize` 把 `undefined` 字段渲染为 `"[undefined]"`，使 `requestBodyValues` 诊断看起来像线上传输的字面量。

## 决策

在 `toModelMessages()` 流水线与 `Agent.generate()` 非流式路径中新增 `normalizeModelMessageFileData()`：当 `ModelMessage` file/image 负载是 base64 `data:` URL 时，剥离前缀得到裸 base64；文本部分保持不变。`safeSerialize` 改为与 `JSON.stringify` 一致地省略 `undefined`（对象键删除，数组元素变为 `null`），不再输出 `"[undefined]"`。

## 备选方案

- 让 `fileProcessor.materializeNativeFilePart` 直接返回裸 base64：不采用，因为 `UIMessage` `FileUIPart.url` 约定为 `data:`/`file:` URL，渲染预览、token 统计与持久化都依赖它。
- 等待上游 AI SDK 适配器识别 `data:` URL：不采用，Cherry 无法等待上游；在 Cherry 边界归一化对 OpenAI 兼容与 Anthropic 适配器都是线安全的（它们都期望裸 base64）。
- 保留 `"[undefined]"` 作为显式调试标记：不采用，因为它会被误读为线上传输内容；省略行为与 `JSON.stringify` 语义一致。

## 后果

用户 `text + image` 回合以 `[{type:text},{type:image_url}]` 到达 OpenAI 兼容线路，且只有一层 `data:` 前缀。DeepSeek 与智谱聊天模型的视觉输入恢复正常。错误诊断不再把省略的可选项显示为 `"[undefined]"`。

## 验证

- 回归 — `pnpm vitest run src/main/ai/messages/__tests__/messageRules.test.ts`：剥离 `data:` 前缀、保留非 base64 URL、端到端保留用户文本与原生图片 file 部分。
- 回归 — `pnpm vitest run src/shared/utils/__tests__/serialize.test.ts`：与 `JSON.stringify` 一致地省略 `undefined`。
- 回归 — `pnpm vitest run src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/messageCapabilities.test.ts`：附件路由与媒体门控不变。
- 回归 — `pnpm vitest run src/main/ai/__tests__/AiService.test.ts`：聊天服务不变。
- 回归 — `pnpm vitest run src/shared/ai/__tests__/providerError.test.ts`：provider 错误序列化不变。

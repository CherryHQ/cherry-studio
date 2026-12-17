# Agent Note: 聊天图片单图字节上限强制执行

Status: implemented

[English](2026-12-15-chat-image-byte-cap.md) | 中文

## 问题

一次携带约 19 MiB 图片的普通对话被 OpenAI 兼容供应商以 `HTTP 400 (Image at index 1 exceeds the single image size limit of 10485760 bytes, got 19948980 bytes)` 拒绝。`materializeNativeFilePart`（`src/main/ai/messages/fileProcessor.ts`）原样内联聊天附件：仅有 1 亿像素解码上限、JPEG-MPF 展平和 15px 边缘填充，没有字节大小检查，也没有缩放。`clampImageForModel`（2000px 边长上限）当时只接在 MCP 工具结果图片和 OCR 路径上。整个对话轮次在供应商侧失败，且报错从未指明是哪一个文件。

## 决策

在 `src/main/utils/image.ts` 中执行统一的 `MODEL_IMAGE_MAX_BYTES = 10_485_760`，通过 `clampImageToByteBudget()` 在一次动画感知的过程中同时强制 2000px 模型边长上限和单图字节上限（保持格式、每次从原图缩放、0.8 步长、256px 下限，下限仍超限则抛出 `ImageByteBudgetExceededError`）。`validateImage` 在微小图片填充之前应用该逻辑，使历史缓存存储的是可发送字节；无法压缩的图片抛出 `AttachmentImageTooLargeError`（文件名、原始字节数、上限），不再送往供应商。聊天路由（`attachmentRouting.ts`）将其降级为指明文件与上限的模型可见省略提示（`[image attachment "handle" omitted: "file" is X MiB, exceeding the Y MiB per-image limit]`）并继续本轮；Agent 运行时（`localContent.ts`、`ClaudeSdkConnection.ts`）回退到本地路径。字节上限内的动画 PNG（APNG）即使边长超限也原样通过，因为 sharp 缩放会丢弃第一帧之后的全部帧；只有超过字节上限的 APNG 才会被拒绝，因此其报错中的字节数确实超过所称上限。确定性的超限拒绝按内容摘要缓存（仅存大小），并在每次调用时按调用方文件名重建，避免重复的历史图片每轮重新解码。

## 备选方案

- 按供应商/模型维护字节上限表：否决，因为已确认的数值只有这一个，且所有视觉模型都会在 2000px 以下自行缩放；统一的保守常量最简单，未来如有需要再做成 `Model` 字段（已用 `ponytail` 标注）。
- 直接以用户可见错误中断本轮：否决，因为一张历史超大图会导致之后每一轮都无法发送；降级为指明名称的提示可保持会话可用。
- 仅做 JPEG 质量压缩：否决，因为会改变格式预期，且对不可压缩 PNG 仍需尺寸回退；迭代缩放对所有格式统一有效。
- Renderer 发送前检查：暂缓，因为历史、粘贴和 legacy `file://` 附件都会经过主进程钳制，这里才是权威边界。

## 后果

超过字节上限但边长合规的图片会被缩小直到同时满足两个上限；字节合规但边长超限的图片也会被钳制，唯独字节上限内的动画 PNG（APNG）保留原始字节与全部帧。成功压缩的轮次正常发送。无法压缩的图片不再到达供应商：聊天以指明名称的省略提示继续，Agent 运行时以文件路径继续。微小图片填充行为不变（仅放大 15px 以下图片，远低于上限）。重复历史图片仍通过已有摘要缓存只解码一次，超限拒绝亦然。已知局限：10 MiB 是某个 OpenAI 兼容端点观察到的原始字节上限，并非通用供应商上限——Anthropic/Bedrock 的 base64 编码上限更低，因此在按供应商拆分上限之前，这些传输方式仍可能拒绝接近上限的图片。

## 验证

- Regression — `pnpm vitest run src/main/utils/__tests__/image.test.ts src/main/ai/messages/__tests__/fileProcessor.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/corruptImageRouting.test.ts src/main/ai/runtime/__tests__/localContent.test.ts`：108 项通过，包含超过 10 MiB 的 2000px 噪声 PNG 字节边界回归（被压缩到上限以下）与 3000px 高图的边长上限回归。
- Regression — `pnpm vitest run src/main/ai/messages/__tests__`：22 个文件 267 项通过。
- Regression — `pnpm run typecheck:node`：无输出通过。
- Regression — 对 8 个改动源码/测试文件执行 `pnpm exec oxlint`：通过；`pnpm exec oxfmt --check` 写回后干净。

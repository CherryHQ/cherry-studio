# Agent Note: 聊天图片单图字节上限强制执行

Status: implemented

[English](2026-12-15-chat-image-byte-cap.md) | 中文

## 问题

一次携带约 19 MiB 图片的普通对话被 OpenAI 兼容供应商以 `HTTP 400 (Image at index 1 exceeds the single image size limit of 10485760 bytes, got 19948980 bytes)` 拒绝。`materializeNativeFilePart`（`src/main/ai/messages/fileProcessor.ts`）原样内联聊天附件：仅有 1 亿像素解码上限、JPEG-MPF 展平和 15px 边缘填充，没有字节大小检查，也没有缩放。`clampImageForModel`（2000px 边长上限）当时只接在 MCP 工具结果图片和 OCR 路径上。整个对话轮次在供应商侧失败，且报错从未指明是哪一个文件。

## 决策

在 `fileProcessor.ts` 中定义附件层上限 `MODEL_IMAGE_MAX_BYTES = 10_485_760`，并通过 `src/main/utils/image.ts` 中通用的 `clampImageToByteBudget()` 机制强制执行（工具层保持与业务无关：字节上限由调用方传入，仅默认既有的 2000px 模型边长上限；一次动画感知的过程，保持格式、每次从原图缩放、0.8 步长、256px 下限，下限仍超限则抛出 `ImageByteBudgetExceededError`）。`validateImage` 在微小图片填充之前应用该逻辑、使历史缓存存储的是可发送字节，但只传入字节上限：边长尺寸仍由下游的供应商专用层（出站媒体预算、CherryIN 压缩中间件）负责，因为在物化阶段统一缩放会破坏它们的跨供应商回退隔离、长截图可读性保护和调用方自有上下文的几何保留。对于超过字节上限的静态图片，`validateImage` 先尝试同尺寸 JPEG/WebP 重编码（`reencodeImageSameDimensions`，对动画 PNG 也返回 `null`，不丢帧），若其满足字节上限则直接采用——展示几何得以保留，坐标类调用方依赖这一点；仅当重编码仍超过上限时才回退到保持格式的缩放。无法压缩的图片抛出 `AttachmentImageTooLargeError`（文件名、原始字节数、上限），不再送往供应商。聊天路由（`attachmentRouting.ts`）将其降级为指明文件与上限的模型可见省略提示（`[image attachment "handle" omitted: "file" is X MiB, exceeding the Y MiB per-image limit]`）并继续本轮；Agent 运行时（`localContent.ts`、`ClaudeSdkConnection.ts`）回退到本地路径。字节上限内的动画 PNG（APNG）即使边长超限也原样通过，因为 sharp 缩放会丢弃第一帧之后的全部帧；只有超过字节上限的 APNG 才会被拒绝，因此其报错中的字节数确实超过所称上限。下游出站压缩同样保留 APNG 帧，除非其 base64 线缆长度超过 10 MB 编码上限（Anthropic 公布的上限，原生字节合规的 APNG 在线缆上仍可能超过）：此时首帧被救为静态图（当前轮同尺寸、历史图片缩放后）发送，而不是发出必然被供应商拒绝的载荷。出站变体缓存配置已升级（`cur-q80-v2` / `hist-1568-384k-v2`），旧版 APNG 决策写出的磁盘变体因此重新推导。确定性的超限拒绝按内容摘要缓存（仅存大小），并在每次调用时按调用方文件名重建，避免重复的历史图片每轮重新解码。

## 备选方案

- 按供应商/模型维护字节上限表：否决，因为已确认的数值只有这一个，且所有视觉模型都会在 2000px 以下自行缩放；统一的保守常量最简单，未来如有需要再做成 `Model` 字段（已用 `ponytail` 标注）。
- 直接以用户可见错误中断本轮：否决，因为一张历史超大图会导致之后每一轮都无法发送；降级为指明名称的提示可保持会话可用。
- 仅做 JPEG/WebP 质量压缩作为唯一策略：否决，因为会改变格式预期，且对不可压缩的静态图片仍需尺寸回退；改为将其作为超限静态图片的第一步，保留迭代的保持格式缩放作为重编码仍超限时的回退。
- Renderer 发送前检查：暂缓，因为历史、粘贴和 legacy `file://` 附件都会经过主进程钳制，这里才是权威边界。
- 在 `validateImage` 内统一做边长缩放：否决，因为供应商专用的边长层已在上游落地——在物化阶段把所有字节合规图片都缩到 2000px，会把 CherryIN 式尺寸泄漏到非 CherryIN 回退路径、压扁 CherryIN 层刻意保护的长截图，并破坏调用方自有上下文的几何保留。字节上限是通用硬限制；边长策略仍由下游按供应商决定。

## 后果

超过字节上限的图片在同尺寸重编码能满足上限时保留尺寸（格式可能变为 JPEG/WebP），否则会被缩小直到满足字节上限（不论边长）；字节合规的图片在物化阶段不论边长都原样通过，边长尺寸留给下游的供应商专用层（`clampImageToByteBudget` 工具本身在未传边长时仍强制其 2000px 默认边长）。超过字节上限的动画 PNG（APNG）会被拒绝而不是只保留第一帧；字节合规但线缆长度超过编码上限的 APNG 在下游被救为首帧静态图，其余情况帧保持完整。成功压缩的轮次正常发送。无法压缩的图片不再到达供应商：聊天以指明名称的省略提示继续，Agent 运行时以文件路径继续。微小图片填充行为不变（仅放大 15px 以下图片，远低于上限）。重复历史图片仍通过已有摘要缓存只解码一次，超限拒绝亦然。已知局限：10 MiB 是某个 OpenAI 兼容端点观察到的原始字节上限，并非通用供应商上限——编码上限更低的传输方式（Bedrock）在按供应商拆分上限之前仍可能拒绝接近上限的图片；在走压缩的路径上，上面的 APNG 线缆救图已覆盖 Anthropic 的编码上限。

## 验证

- Regression — `pnpm vitest run src/main/utils/__tests__/image.test.ts src/main/ai/messages/__tests__/fileProcessor.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/corruptImageRouting.test.ts src/main/ai/runtime/__tests__/localContent.test.ts src/main/ai/runtime/aiSdk/params/features/__tests__/cherryInImageCompression.test.ts src/main/ai/__tests__/AiService.test.ts src/main/ai/messages/__tests__/outboundMediaBudget.test.ts`：8 个文件 378 项通过，包含超过 10 MiB 的 2000px 噪声 PNG 字节边界回归（同尺寸重编码到上限以下）、注入故障的重编码失败回退到保持格式缩放、超限 APNG 经物化以文件名和数值上限拒绝、近上限 APNG（原始字节在上限内、线缆长度超过编码上限）在当前轮与历史模式下均被救为首帧静态图而中型 APNG 原样通过、工具层的 2000px 边长强制、字节合规的高图在物化阶段原样通过，以及直通字节上的 CherryIN 回退隔离/几何保留回归。
- Regression — `pnpm vitest run src/main/ai/messages/__tests__ src/main/ai/runtime/__tests__/localContent.test.ts`：25 个文件 333 项通过。
- Regression — `pnpm run typecheck:node`：无输出通过。
- Regression — 对改动源码/测试文件执行 `pnpm exec oxlint`：通过；`pnpm exec oxfmt --check` 写回后干净。`pnpm docs:check` 通过，且本笔记的双语配对 sidecar 已重新记录。

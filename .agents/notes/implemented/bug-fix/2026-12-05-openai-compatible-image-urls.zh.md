# Agent Note: 规范化 OpenAI 兼容链路的工具结果图片 URL

Status: implemented

[English](2026-12-05-openai-compatible-image-urls.md) | 中文

## 问题

严格的 OpenAI 兼容服务（vLLM、LM Studio）会以 HTTP 400 拒绝任何 scheme 不是 http(s)、data 或 file 的 `image_url`。截图工具结果中的图片引用若不是可用 URL（空字符串、裸文件系统路径、应用内 `cherry-media:` 引用、非图片的 base64、畸形的 `data:` 载荷），会导致整次模型请求失败。由于该引用留存在持久化并会被重放的工具输出中，会话中的每条后续消息都会以同样方式失败（#26506）。

## 决策

图片引用到达发送链路之前经过两层规范化或标记：

- 消息层（`src/main/ai/messages/messageCapabilities.ts` 中的 `routeToolResultMedia`）：不可用的 `image-data` 工具输出（非字符串、空、外部 scheme、非 base64 字符）就地替换为省略说明，不再搬运到合成的用户消息中。
- 提供商层（`buildOpenAICompatibleConfig` 中的 `transformRequestBody` 即 `normalizeOpenAICompatibleImageUrls`，辅助函数在 `src/main/ai/utils/imageUrl.ts`）：在序列化后的聊天请求体上，http(s)/data/file URL 原样通过；能解码出可识别图片魔数（PNG/JPEG/GIF/WebP/BMP/TIFF）的无 scheme base64 包装为 `data:` URL，与读工具附件的形态一致；其余情况（包括双重前缀之类的畸形 `data:` 载荷）替换为 `[image omitted: …]` 文本分片。Zhipu 与 LM Studio 变体在其各自转换之前先执行该规范化。

## 考虑过的替代方案

- 仅在 AI-SDK `image` 分片层校验：不够——SDK 转换器给所有字符串加 `data:` 前缀，对 URL 对象则下载或直接抛错，畸形引用要么以另一种方式失败，要么在请求前抛错；只有链路转换能看到最终值。
- 遇到坏图片就丢弃整轮消息：会丢失周围的文本与工具上下文；按分片替换为文本说明既保持该轮合法，也让模型知道省略了什么。
- 每次请求完整解码所有 `data:` 载荷：代价大于收益——读工具附件在物化时已经校验过，不可解码载荷的失败属于另一类问题。

## 后果

合法截图与附件以不变的 `data:` URL 送达 vLLM 类服务。单个不可用的图片引用在每一轮降级为同角色文本说明，不再永久破坏会话，后续消息仍能到达模型。LM Studio 多图裸 base64 行为保持不变，因为规范化在其剥离转换之前运行。

## 验证

- Regression — `src/main/ai/utils/__tests__/imageUrl.test.ts`：48 项检查，覆盖 scheme 识别、base64/魔数嗅探、可用性判定与保留/规范化/丢弃分类。
- Regression — `src/main/ai/provider/__tests__/openaiCompatibleImageUrls.test.ts`：转换器单元检查，以及对模拟 OpenAI 兼容端点的完整 `generateText` 线路抓包（合法搬运保持 `data:`、裸 base64 被规范化、外部 scheme/空/畸形载荷变为省略说明、非 openai-compatible 提供商不受影响）。
- Regression — `src/main/ai/messages/__tests__/messageCapabilities.test.ts`：不可用的 `image-data` 就地标记且不产生合成用户消息；可用 base64 仍正常搬运。
- Regression — `messageRules`、`lmstudio`、provider `config` 与 `agentLoop` 套件通过（7 个文件 331 项检查）；完整 `src/main/ai` 扫描仅剩与干净树一致的既有环境失败。

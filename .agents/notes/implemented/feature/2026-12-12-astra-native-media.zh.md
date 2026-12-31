# Agent Note: Astra 原生音视频

Status: implemented

[English](2026-12-12-astra-native-media.md) | 中文

## 问题

GPT-6.3 Astra 的目录只声明文本和图片输入。Cherry 的 Responses 附件门控和锁定的 OpenAI 适配器拒绝原生音视频。目录测试通过并不能证明媒体支持。

## 决策

在现有 AI SDK 6 版本线上使用上游 `@ai-sdk/openai@3.0.149`，保留仓库仍需使用的兼容补丁。仅当模型和实际执行的适配器均支持时启用原生音视频。订阅 Codex 路由在后端支持这些输入之前保留现有媒体限制。

音频交给上游 Responses 转换器。视频先上传到解析后的提供商 Files API，使用 `purpose=user_data`，再交给上游服务端执行的 `videoRead` 工具。上传使用与请求相同的已解析凭据和传输。上传属于单次请求，在循环步骤和重试之间复用，并由服务端过期回收；后续轮次仍以本地存储的附件为来源。绝不把持久化附件替换为远端文件 ID。上传失败或取消必须阻止模型调用，不能静默发送提取文本并表现得像已理解视频。

## 考虑过的替代方案

- 仅启用目录标记：现有转换器和路由门控仍拒绝媒体。
- 升级整个 AI SDK 主版本：上游已回移这两项能力，无需整体升级。
- 实现本地视频采样：重复原生工具能力，并引入超出本次修复的媒体处理职责。

## 影响

API Key OpenAI 和订阅 Codex 并非共享全部能力。兼容网关可能未实现 Files 或原生视频工具。服务端过期限制遗留上传的存活时间，但远端上传和推理仍产生提供商费用。模拟传输测试验证协议兼容性，不证明真实模型的感知质量。

## 验证

- AC1 — `src/shared/ai/nativeAudio.ts`、`src/main/ai/messages/attachmentRouting.ts`、`src/main/ai/messages/__tests__/attachmentRouting.test.ts`、`src/main/ai/runtime/aiSdk/params/nativeFileSupport.ts`、`src/main/ai/runtime/aiSdk/params/__tests__/nativeFileSupport.test.ts` 与 `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` 验证受支持的音频以原生方式进入 Responses，旧模型和不支持的路由保留限制。
- AC2 — `src/main/ai/runtime/aiSdk/params/features/openaiVideo.ts`、`src/main/ai/runtime/aiSdk/params/__tests__/openaiVideo.test.ts` 与 `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` 验证视频通过 Files API（`purpose=user_data`）上传、生成视频引用与服务端 `videoRead` 工具，并在后续循环步骤复用上传。
- AC3 — `src/main/ai/runtime/aiSdk/params/features/openaiVideo.ts` 与 `src/main/ai/runtime/aiSdk/params/__tests__/openaiVideo.test.ts` 验证上传失败或取消会阻止生成、凭据限定在已解析提供商，且本地持久化附件在请求准备后保持不变。
- AC4 — `patches/@ai-sdk__openai@3.0.150.patch`、`src/main/ai/provider/__tests__/openaiImageRequest.test.ts`、`src/main/ai/provider/__tests__/openaiResponsesMessageIdPrefix.test.ts`、`src/main/ai/provider/__tests__/openaiResponsesReasoningPatch.test.ts`、`src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx` 与 `src/renderer/components/composer/variants/shared/__tests__/useComposerFileCapabilities.test.ts` 覆盖了 OpenAI 补丁契约与受影响的输入区及附件消费者回归。

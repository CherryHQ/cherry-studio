# Agent Note: 以绝对路径传递本地 Agent 附件并双发原生媒体块

Status: implemented

[English](2026-12-08-local-agent-attachment-paths.md) | 中文

## Problem

此前 Cherry Studio 会把非媒体类的 ACP 附件序列化为 `resource_link` 或 `embeddedContext`（`resource.text` / `resource.blob`），向本地 Agent 发送原生图片或音频时会省略磁盘路径，并且当 ACP 上报 `images: false` 或 `audio: false` 时，会在 `AgentComposer.tsx` 中禁止挂载图片或音频。但实际生态中的 ACP harness 行为高度不一致：`qwen-code` 在协议校验中直接拒绝 `resource_link`；`kimi`、Factory Droid、OpenClaw 和 OMP 声明 `embeddedContext: true` 却静默丢弃二进制 `resource.blob`；`auggie` 会按 UTF-8 读取 `file://` 链接并损坏二进制文件；而像 `antigravity-acp` 这类 harness 声明 `audio: false`，却可以通过 `read_file` 原生读取并听懂音频文件。

## Decision

在 `src/main/ai/runtime/localContent.ts`（`buildLocalPromptContent`，并由 `src/main/ai/runtime/acp/acpContent.ts` 封装）中统一 ACP、Codex 与 Cursor 的附件拼装逻辑，并同步对齐 `src/main/ai/runtime/claudeCode/ClaudeSdkConnection.ts`。所有可读本地文件附件都会以原始文件名和绝对路径列入 `Attached files (read them with your tools using these absolute paths):`；当运行时支持原生 `image`（或 ACP 下的 `audio`）且文件可物化时，Cherry 会在路径之外双发原生媒体块（ACP 图片同时附带 `uri: file:///...`）；不支持的模态或无法解析的光栅图会优雅降级为本地路径而不再报错，而缺失文件及无磁盘路径的纯内联 `data:` 媒体仍会在发送前拦截报错。移除未再使用的 `encodeAcpAttachment`（`packages/agent-runtime-acp/src/prompt.ts`）与 `supportsAudioInput`（`src/shared/data/presets/localAgents.ts`），并放开 `AgentComposer.tsx` 限制，使本地 Agent 无论上报的 ACP 能力如何都可挂载图片与音频。

## Alternatives considered

- 继续依赖 ACP `resource_link` 或 `embeddedContext`（`resource` text/blob）：被否决，因为真实 harness 会拒收 `resource_link`（`qwen-code`）、静默丢弃二进制 `resource.blob`（`kimi`、Factory、OpenClaw、OMP）或按 UTF-8 读取损坏二进制（`auggie`），且不传磁盘路径会导致工具无法直接处理原文件。
- 将附件复制到项目工作区并写入 `.git/info/exclude`：暂缓实施，先将改动收口在传输层协议与前端入口放开，避免改动用户的 git 仓库状态。
- 在 `AgentComposer.tsx` 中继续按上报的 `promptCapabilities` 拦截图片与音频：被否决，因为各 harness 常出现能力保守上报（例如 `antigravity-acp` 上报 `audio: false` 但实际能通过 `read_file` 转写音频），且路径降级已能安全兜底不支持的模态。

## Consequences

所有本地 Agent 协议统一使用同一套附件投递契约；Agent 既能稳定拿到供工具和脚本直接读取的精确磁盘路径，又可在运行时支持时同时获得原生视觉或音频块。无底层文件的纯内联 `data:` 图片或音频在运行时不支持该模态时仍会失败。`@cherrystudio/agent-runtime-acp` 中底层 `acp.submit` 对原生块的支持保持不变。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/__tests__/localContent.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts src/main/ai/runtime/__tests__/connections.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`：覆盖统一路径投递、原生图片与音频双发、不支持或损坏媒体的路径降级、缺失与纯内联媒体报错，以及 Claude SDK 图片加路径投递。
- Regression — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 与 `pnpm exec vitest run src/shared/ai/__tests__/acpBoundary.test.ts`：覆盖 ACP 声明 `images: false, audio: false` 时本地 Agent Composer 挂载图片/音频与 `PROTOCOL_CAPABILITIES` schema 校验。
- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts`：验证移除 `encodeAcpAttachment` 后 `@cherrystudio/agent-runtime-acp` 可正常构建并通过测试。
- Regression — 在 macOS 上对 7 个已安装 CLI（`agy` 1.5.26、`codex` 0.174.0、`kimi` 2.9.0、`mcode` 0.8.4、`qwen` 0.29.5、`grok` 2.0.9、`opencode` 2.4.5）实测：验证 PNG 视觉、文本 token、合法 `pdf-lib` PDF 读取与字节数及 WAV 音频投递（含 `agy` 通过路径降级听音及 `qwen` 接收原生音频加路径且无协议报错）。

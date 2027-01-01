# Agent Note: 硬蒙版与分层 SVG 互斥

Status: implemented

[English](2026-12-09-mask-layered-svg-mutual-exclusion.md) | 中文

## Problem

[Nano Banana 3 集成](../feature/2026-12-09-nano-banana-3-image-model.md)通过 `Part.imageMetadata` 中的 `BASE_IMAGE` 和 `MASK` 支持硬蒙版编辑，通过 `imageConfig.task: 'SVG_LAYERING'` 支持分层 SVG。缺少校验时，`gemini-nano-banana-3` 可在同一个 Google 请求中同时携带两者，而 Google 文档明确说明两者不兼容。修复前，绘画编辑区允许用户同时应用蒙版并选择 `outputFormat: 'svg'`，且没有提示。

## Decision

- 在支持蒙版编辑的模式下，如果首张参考图已应用蒙版，且输出格式为分层 SVG，`PaintingComposer.tsx` 会阻止发送。它通过 `paintings.mask.svg_conflict` 解释冲突，并提示用户移除蒙版或将输出格式切换为自动。
- 对于非高清增强模式的 Nano Banana 3 请求，如果 `mask` 非空且 `outputFormat` 忽略大小写后等于 `svg`，`AiService.generateImage` 会拒绝请求。校验在 `buildVendorProviderOptions` 本地组装选项之后、进入 `withNanoBanana3UpscaleTask` 分支和调用提供商生成图像之前执行。服务在发送请求前检查请求模式、蒙版和输出格式，因此即使渲染进程绕过编辑区，也无法发送该无效组合。

## Alternatives considered

- 在 `patches/@ai-sdk__google@3.0.146.patch` 和 `gatewayImageModel.ts` 中增加第三处校验。修改 Google SDK 补丁时，需要更新分发产物中的补丁片段并刷新补丁哈希。当前所有可向 Google 图像模型发送硬蒙版的生产调用都已经过 `AiService.generateImage`。
- 在 `src/renderer/pages/paintings/model/canonicalGenerate.ts` 中遇到冲突时抛出错误。编辑区会在组装请求前阻止发送，直接发起 IPC 调用也会经过服务层校验。在此处抛错会增加重复校验。
- 应用蒙版时禁用设置中 `outputFormat` 控件的分层 SVG 选项，选择分层 SVG 时禁用图库中的蒙版编辑。这会把改动扩展到共享表单基础组件。阻止发送已经满足验收要求，同时保留用户绘制的蒙版。

## Consequences

`outputFormat: 'auto'` 下的蒙版编辑和无蒙版的分层 SVG 生成均可正常使用。移除蒙版并保留参考图和分层 SVG 设置后，即可重新发送。切换为自动也可恢复发送，并保留已绘制的蒙版。

请求适配器和 SDK 补丁有意省略此校验。已接受的覆盖缺口是，未来若有调用方绕过 `AiService.generateImage` 直接调用 Google 图像模型，该调用不会受到此校验保护。

## Verification

- 回归 — `pnpm test:renderer src/renderer/pages/paintings/components/__tests__/PaintingComposer.test.tsx`（38 项通过）。覆盖阻止发送、冲突原因，以及两种恢复操作后可重新发送。
- 回归 — `pnpm test:main src/main/ai/__tests__/AiService.test.ts`（146 项通过）。覆盖带蒙版的 `svg` 和 `SVG` 均不会向 Google 发出请求、自动格式保留硬蒙版元数据，以及无蒙版的分层 SVG 请求会持久化 SVG 和 PNG。
- 回归 — `pnpm i18n:check`（通过，共 137242 条翻译）。验证包含冲突提示的语言文件。

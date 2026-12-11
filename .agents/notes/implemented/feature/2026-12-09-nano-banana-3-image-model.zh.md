# Agent Note: 集成 Google Nano Banana 3 图像模型

Status: implemented

[English](2026-12-09-nano-banana-3-image-model.md) | 中文

## Problem

Google 的 `gemini-nano-banana-3`（`Nano Banana 3`）引入了此前 Gemini 图像条目及固定版本 `@ai-sdk/google@3.0.146` 未涵盖的多项能力：`8K` 分辨率输出、原生透明背景（`imageConfig.background`）、任务模式（`imageConfig.task` 中的 `UPSCALE` 与 `SVG_LAYERING`）以及基于 `Part.imageMetadata`（`BASE_IMAGE` / `MASK`）的硬蒙版编辑。当时上游 `@ai-sdk/google`（v3 `3.0.152` 与 v4 `4.0.133`）也尚未包含这些字段。

同时，绘画页面还缺少绘图/高清增强模式切换、分层矢量输出（`image/svg+xml`）识别与导出（Google/AI SDK 可能将生成结果中的 SVG 字节标记为 `image/png`），以及与原图像素对齐的黑白二值蒙版编辑器；此外，`ComposerSurface` 的 `leadingContent` 插槽宿主原本使用普通块级 `div`，导致在槽位中返回多个按钮时会折行错位。

## Decision

- **模型目录注册（`@cherrystudio/provider-registry`）**：在 `packages/provider-registry/src/creators/google.ts` 中注册 `gemini-nano-banana-3`（`131072` 上下文、`65536` 最大输出 token、`minimal`/`medium`/`high` 思考强度默认 `medium`，并在 `gemini`、`vertexai`、`cherryin`、`aihubmix`、`new-api`、`poe` 下启用 `web-search` 资格）。
  - `generate` 与 `edit` 模式声明 `aspectRatio`（`auto` 加 14 种比例，默认 `auto` 以遵循官方文档在未指定比例时由提示词或输入图自适应的行为）、`imageResolution`（`1K`/`2K`/`4K`/`8K`，默认 `1K`）、`background`（`auto`/`transparent`/`opaque`，默认 `auto`）、`outputFormat`（`auto`/`svg`，默认 `auto`）和 `maxInputImages: 14`。
  - `upscale` 模式声明 `requirePrompt: false`、`maxInputImages: 14` 与 `imageResolution`（`2K`/`4K`/`8K`，默认 `2K`），不传 `aspectRatio`。
- **SDK 补丁与多服务商路由**：扩展 `patches/@ai-sdk__google@3.0.146.patch`，使 `imageSize` 支持 `"8K"`、`imageConfig` 转发 `background` 与 `task`、`Part.imageMetadata` 标记 `BASE_IMAGE` 和 `MASK`、`UPSCALE` 省略文本与 `aspectRatio`，并在 `SVG_LAYERING` 下将 `responseModalities` 默认设为 `['TEXT', 'IMAGE']`。同步打通 `wireProfile.ts`、`AiService.ts`（含 `resolveGeneratedImageMediaType` 对误标为 `image/png` 的 SVG base64 内容嗅探）、`cherryin-provider.ts`、`aihubmixImageModel.ts`、`dmxapiImageRouting.ts` 与 `gatewayImageModel.ts`。
- **绘画界面、预览工具栏内置蒙版入口与槽位对齐**：
  - 在 `PaintingComposer.tsx` 中新增 `绘图 | 高清增强` 模式切换，切换至高清增强或替换首张参考图时自动重置不适用字段并清理旧蒙版。
  - 通过 `paintingSvgFile.ts` 与 `usePaintingFileDisplayUrl.ts` 识别分层 SVG 产物，在 `Artboard.tsx` 支持 SVG 角标和复制/下载，并在 `PaintingStrip.tsx` 优先展示同批次光栅缩略图。
  - 将 `PaintingMaskEditorDialog.tsx` 改造为复用 `@cherrystudio/ui` `useImagePreviewTransform` 的全屏可缩放/平移蒙版编辑器（保持 `packages/ui` 的 `image-preview` 轻量且只读）；通过点击首张参考图打开 `ImagePreviewToolbar` 中的画笔工具直接进入或清除蒙版（`PaintingImageGallery.tsx` -> `ImageViewer.tsx`），并在 `tests/renderer.setup.ts` 中暴露 `useImagePreviewTransform`。
  - 修复 `ComposerSurface.tsx` 与 `ComposerSurfaceRuntime.tsx` 中 `leadingContent` 槽位容器布局（`flex shrink-0 items-center gap-1`），确保多控件同行对齐；通用槽位布局契约与 URL 粘贴导入收口另记于 [#26942](https://github.com/CherryHQ/cherry-studio/issues/26942)。

## Alternatives considered

- **直接升级 `@ai-sdk/google` 而非打补丁**：核查 `3.0.152` 与 `4.0.133` 后确认二者均未包含 Nano Banana 3 的 `8K`、`background`、`task` 及 `imageMetadata` 字段，因此保留扩展本地补丁方案。
- **直接将画板涂抹耦合进 `@cherrystudio/ui` 的 `ImagePreviewDialog`**：虽然表面上只有一个弹窗组件，但会把画笔、撤销栈、二值 PNG 导出及指针事件与旋转/翻转手势强耦合，影响聊天、文件、图表等所有只读预览调用方；通过 `toolbarActions` 从预览工具栏拉起 `PaintingMaskEditorDialog` 可兼顾全屏体验与组件解耦。
- **在绘画栏底部保留独立的「编辑蒙版」按钮**：占用底部参数栏空间，且与查看参考图割裂。
- **将 `aspectRatio` 默认保持为 `ASPECT_1_1`**：虽与旧款 Nano Banana 预设一致，但会导致编辑非正方形参考图时被强行指定为 `1:1`，改为 `auto` 更符合官方行为。

## Consequences

- 当上游 `@ai-sdk/google` 原生支持 Nano Banana 3 后，需要重新评估或移除 `patches/@ai-sdk__google@3.0.146.patch`。
- 固定版本的 Vertex 图像适配器复用已打补丁的 Google 序列化器，在 Nano Banana 3 编辑请求中发送 `BASE_IMAGE` 和 `MASK`，并支持带 `models/` 前缀的模型 ID 和 PNG URL 蒙版。Google 文档要求使用全局端点，底图最高约 420 万像素。输出尺寸由底图决定，选择 1K 或 2K 不会改变底图尺寸，因此过大的内联底图会在解析传输配置前被拒绝。Vertex 放大请求格式单独见 [#26988](https://github.com/CherryHQ/cherry-studio/issues/26988)。
- Google 实时接口对带透明通道（RGBA）的底图执行 `BASE_IMAGE + MASK` 编辑时会返回 `400 INVALID_ARGUMENT`，仅接受不透明 PNG 底图。

## Verification

- AC1 — `pnpm --filter @cherrystudio/provider-registry test`（45 个文件 / 672 项测试）、`pnpm --filter @cherrystudio/provider-registry compat:check`（通过 v4 兼容性校验）、`typecheck` 与 `build` 验证了 `gemini-nano-banana-3` 的字段、默认值、模式与联网搜索资格。
- AC2 — `pnpm --filter @cherrystudio/ai-sdk-provider test`（2 个文件 / 46 项测试）与 `pnpm test:main src/main/ai/provider/__tests__/googleImageModel.test.ts src/main/ai/__tests__/AiService.test.ts`（在最后一次模型目录更新后运行，2 个文件 / 153 项测试通过）及自定义路由/序列化单测（`wire/__tests__/buildImageRequest.test.ts`、`aihubmixImageModel.test.ts`、`dmxapiRouting.test.ts`、`gatewayImageModel.test.ts`）覆盖请求映射、SVG 嗅探与多服务商路由。
- AC3 — `pnpm test:renderer` 通过 `PaintingMaskEditorDialog.test.tsx`、`PaintingImageGallery.test.tsx`、`PaintingImageGallery.url.test.tsx`、`PaintingComposer.test.tsx`、`Artboard.test.tsx`、`PaintingStrip.test.tsx` 与 `imageGenerationToFields.test.ts`，并通过 `pnpm typecheck:web`、`oxlint --deny-warnings` 与 `oxfmt --check`。
- AC4 — 临时 Electron CDP 实测验证了 `8K` + 透明背景生成、免提示词 `UPSCALE`、点击参考图经预览工具栏进入全屏可缩放蒙版编辑器，以及分层 `.svg` + `.png` 画板交互。
- AC5 — 直连真实 Gemini API（`https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3`）完成端到端实测，覆盖模型发现、`1K` RGBA 透明背景生成、`2K` 保透明通道 `UPSCALE`、不透明 PNG 硬蒙版局部替换、`SVG_LAYERING` 分层输出嗅探，以及 `8K`（`8192×8192`）出图。

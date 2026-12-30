# Agent Note: 蒙版编辑按提供方的图像适配器判断，而不是只看模型 id

Status: implemented

[English](2026-12-12-painting-mask-provider-capability.md) | 中文

## Problem

绘画页只要模型 id 是 `gemini-nano-banana-3` 就开放硬蒙版编辑（`src/renderer/pages/paintings/utils/paintingMask.ts`）。直连 Gemini 的路径通过打过补丁的 `@ai-sdk/google` 发送 `BASE_IMAGE`/`MASK` 组合，而 VertexAI 提供方的图像调用解析到 `@ai-sdk/google-vertex`，该包的 `doGenerateGemini` 在任何请求发出前就抛出 "Gemini image models do not support mask-based image editing."。于是 VertexAI 用户会看到一个无法使用的编辑蒙版入口（#26989）。

## Decision

`supportsMaskedEditing` 增加第二个参数接收当前提供方。模型 id 仍需是 Nano Banana 3，并且该提供方的图像适配器族不能是 `google-vertex`。适配器族优先取 `openai-image-generation` 端点的配置，没有该端点时取 `defaultChatEndpoint`，这也是 `resolveEffectiveEndpoint` 在模型未声明 `endpointTypes` 时回退的端点。`PaintingComposer` 从 `usePaintingModelCatalog` 取得提供方行，该 hook 本来就要为选择器读取 `/providers`，因此这个判断不新增请求。

## Alternatives considered

- 给 `@ai-sdk/google-vertex` 打补丁，让 Vertex 路径也支持 `BASE_IMAGE`/`MASK`。这是 triage 留下的另一个方向，改动的是随包补丁与 UPSCALE/MASK 负载，而不是能力判断。它可以之后单独落地，但在那之前界面不应展示该入口。
- 按 `vertexai` 预设 id 判断，而不是按适配器族。请求实际走的是适配器族，用户自建的 Vertex 实例只带 `presetProviderId`，预设重映射也会绕过 id 判断。
- 在图片画廊组件内部隐藏按钮。`maskEditable` 已经同时驱动画廊入口、编辑器弹窗和 SVG 冲突拦截，判断放在该标记的推导处即可。

## Consequences

VertexAI 不再提供蒙版编辑，其他能转发该组合的路径保持不变：直连 Gemini、cherryin、dmxapi、aihubmix、new-api 以及 OpenAI 兼容中转。提供方行尚未解析时沿用原来的模型级结论，因此提供方列表加载期间入口不会闪烁。编辑器弹窗和 SVG 冲突拦截复用同一标记。

## Verification

- 回归 — `pnpm exec vitest run --project renderer src/renderer/pages/paintings/utils/__tests__/paintingMask.test.ts`（6 通过）。覆盖提供方未解析、直连 Gemini 族、`google-vertex`、OpenAI 兼容中转以及图像端点优先于聊天端点。
- 回归 — `pnpm exec vitest run --project renderer src/renderer/pages/paintings/components/__tests__/PaintingComposer.test.tsx`（45 通过）。新增用例以 VertexAI 提供方渲染 Nano Banana 3 并附加参考图，断言蒙版入口不存在。
- `pnpm typecheck:web`、`oxlint --deny-warnings` 和 `oxfmt --check` 在改动文件上均通过。

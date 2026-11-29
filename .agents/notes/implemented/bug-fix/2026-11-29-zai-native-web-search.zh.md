# Agent Note: zai 服务商声明自己的原生网络搜索工具

Status: implemented

[English](2026-11-29-zai-native-web-search.md) | 中文

## Problem

在 `zai` 服务商（全球 `api.z.ai` 端点）上，GLM 模型（含 GLM-5.3 Flash）从不显示原生网络搜索能力标签，模型详情卡也不给出原因——用户无法判断搜索是不支持、内置，还是需要 Tavily 等外部工具。

## Decision

`packages/provider-registry/src/providers/zai.ts` 为 `zai` 声明自己的 BigModel 网络搜索服务端工具（`modelScope: model-dependent`，`vendors: [zhipu]`），使用明确的 GLM 文本模型 `modelIds` 列表——Flash/FlashX 被排除，因为 Z.AI 将其列在 `ChatCompletionVisionRequest` 下，其 `tools` 仅接受 function 工具（docs.z.ai/api-reference/llm/chat-completion.md），Flash 系列保持走外部 function-tool 路径。通过 `presetProviderId` 归组到 `zhipu` 下并不会带来 `serverTools`，因为 `resolveProviderPreset` 返回的是 `zai` 自身的 registry 行，所以每个 registry preset 都必须声明其后端实际提供的工具。`isServerToolModelEligible` 在运行时 `id` 拥有生成声明时优先使用 `id`，仅对无自有条目的用户复制服务商回退到 preset——否则仅收窄 `zai` 仍会读到 `zhipu` 的更宽资格。

模型详情卡改为用 picker 本地的 `resolveWebSearchCapabilityState`（`native` | `external` | `unsupported`，位于 `src/renderer/components/ModelSelector/webSearchCapability.ts`）渲染明确的网络搜索栏目，不再静默省略标签；外部工具可用的情况直接链接到 `/settings/websearch`。同一快捷入口同时渲染为键盘可达的行内操作（Radix HoverCard 会给内容后代设置 `tabindex="-1"`，门户内按钮仅鼠标可达）。`providers.json` 与 `server-tool-models.gen.ts` 使用 `--providers-only` 重新生成，不携带无关的上游漂移。

`zai` 请求路径经 `getWebSearchParams` 发送 `search_engine: 'search_pro_jina'`（全球 Chat Completion 默认值，docs.z.ai），`zhipu` 保持国内 `search_pro`；两者共用同一 `transformZhipuRequestBody` 进入 `tools`。

## Alternatives considered

- 通过 `presetProviderId` 继承 `serverTools` 不可行：preset 解析返回的是直接命中的行，继承会静默丢掉每个归组服务商的工具声明。
- 标签缺失时继续隐藏栏目不可行：静默缺席正是本次上报的问题。
- 把外部服务商就绪状态（Tavily key 等）引入详情卡不可行：就绪态是异步的 renderer 状态，composer 网络搜索按钮已把未配置情形导向设置页。

## Consequences

`zai` 的 GLM 文本行（glm-5.3、glm-5.2、glm-5、glm-4.7、glm-4.6 及其同系）显示原生标签与原生状态；`zai` 上的 Flash/FlashX 解析为外部并指向网络搜索设置，国内 `zhipu` 保持 Flash 原生。可调用工具但无原生声明的模型指向网络搜索设置。两侧都不具备的组合明确说明原因。路由偏好（`model_tools_preferred`）不变；`zai` 的请求执行改用文档化的全球引擎。

## Verification

- Regression — `src/shared/utils/__tests__/provider.serverTools.test.ts`：118 项通过，覆盖 `zhipu`/`zai` 文本模型的原生搜索、`zhipu` 原生而 `zai` 外部的 Flash（id 优先、无 preset 回退）以及用户复制服务商的 preset 回退。
- Regression — `src/renderer/components/ModelSelector/__tests__/ModelSelectorDetailCard.test.tsx`：12 项通过，覆盖原生文本、`zhipu` 原生/`zai` 外部（带设置链接）的 Flash 分流、带设置链接的外部、不支持、未知状态及 picker 本地能力 helper。
- Regression — `src/main/ai/utils/__tests__/websearch.test.ts`：121 项通过，含 `zai` 的 `search_pro_jina` 与国内 `search_pro` 载荷区分。
- Regression — `pnpm --filter @cherrystudio/provider-registry test`：642 项通过，含 catalog-source-sync。
- `oxlint`、`oxfmt --check` 与 `git diff --check` 均干净；`pnpm typecheck:web` 仅报告上游既有的 PlantUml `svg`/`svgs` 不匹配，触及文件无新增；`i18n:lint` 仅报告 57 项既有问题，触及文件无新增。

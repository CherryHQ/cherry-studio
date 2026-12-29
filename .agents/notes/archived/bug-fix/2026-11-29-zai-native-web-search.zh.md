# Agent Note: zai 服务商声明自己的原生网络搜索工具

Status: implemented

[English](2026-11-29-zai-native-web-search.md) | 中文

## Problem

在 `zai` 服务商（全球 `api.z.ai` 端点）上，GLM 模型（含 GLM-5.3 Flash）从不显示原生网络搜索能力标签，模型详情卡也不给出原因——用户无法判断搜索是不支持、内置，还是需要 Tavily 等外部工具。

## Decision

`packages/provider-registry/src/providers/zai.ts` 为 `zai` 声明与 `zhipu` 相同的 BigModel 网络搜索服务端工具（`modelScope: model-dependent`，`vendors: [zhipu]`）。通过 `presetProviderId` 归组到 `zhipu` 下并不会带来 `serverTools`，因为 `resolveProviderPreset` 返回的是 `zai` 自身的 registry 行，所以每个 registry preset 都必须声明其后端实际提供的工具。

模型详情卡改为用 `resolveWebSearchCapabilityState`（`native` | `external` | `unsupported`）渲染明确的网络搜索栏目，不再静默省略标签；外部工具可用的情况直接链接到 `/settings/websearch`。`providers.json` 与 `server-tool-models.gen.ts` 使用 `--providers-only` 重新生成，不携带无关的上游漂移。

## Alternatives considered

- 通过 `presetProviderId` 继承 `serverTools` 不可行：preset 解析返回的是直接命中的行，继承会静默丢掉每个归组服务商的工具声明。
- 标签缺失时继续隐藏栏目不可行：静默缺席正是本次上报的问题。
- 把外部服务商就绪状态（Tavily key 等）引入详情卡不可行：就绪态是异步的 renderer 状态，composer 网络搜索按钮已把未配置情形导向设置页。

## Consequences

`zai` 的 GLM 行显示原生标签与原生状态，与 `zhipu` 一致。可调用工具但无原生声明的模型指向网络搜索设置。两侧都不具备的组合明确说明原因。路由偏好（`model_tools_preferred`）与请求执行逻辑不变。

## Verification

- Regression — `src/shared/utils/__tests__/provider.serverTools.test.ts`：118 项通过，覆盖 `zhipu`/`zai` 上 GLM-5.3 Flash 的原生搜索、external 状态与 unsupported 状态。
- Regression — `src/renderer/components/ModelSelector/__tests__/ModelSelectorDetailCard.test.tsx`：9 项通过，覆盖原生、带设置链接的外部、不支持与未知状态。
- Regression — `pnpm --filter @cherrystudio/provider-registry test`：641 项通过，含 catalog-source-sync。
- `pnpm typecheck:web`、oxlint、oxfmt `--check` 与 `git diff --check` 均干净；`i18n:lint` 仅报告 57 项既有问题，触及文件无新增。

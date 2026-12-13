# Agent Note: 提供方默认聊天端点优先于模型声明顺序；纯 OpenAI 中转覆盖原生端点

Status: implemented

[English](2026-12-13-provider-default-endpoint-routing.md) | 中文

## Problem

中转站把默认 URL 设为 OpenAI 格式后，同提供方下的 Gemini/Claude 模型仍使用预设的 Gemini/Anthropic URL，而不是修改后的默认地址（#25759）。同一路由决策另见 #19688：即使模型支持该端点，预设模型也会忽略提供方持久化的 `defaultChatEndpoint`。#19286 只实现“模型声明支持时默认优先”的一半；剩余范围是：模型并未声明该格式时，修改后的默认地址是否应生效。

## Decision

在 `src/shared/utils/provider.ts` 中建立共享的聊天端点优先级（`resolveCanonicalChatEndpoint`、`shouldUseRelayDefault`），供主流程聊天路由（`src/main/ai/provider/endpoint.ts`）、CLI 解析（`src/shared/cliConfig/resolvers.ts`）、联网搜索门控、`WebSearchButton`、OpenClaw 同步和 DeepSeek Harness 复用：

1. 模型声明且提供方配置了 base URL 的默认端点优先。
2. 纯 OpenAI 中转覆盖：提供方可由用户管理（自建或从预设复制改作中转）或属于已知单主机中转族，且默认是 OpenAI 端点并使用 OpenAI 兼容适配器（缺失适配器视为兼容），同时模型的原生 `anthropic-messages`/`google-generate-content` 端点本身已配置 base URL 时，默认胜出。
3. 其他情况沿用模型的第一个端点；该端点没有 base URL 时 `getBaseUrl` 仍回退到默认主机，从而保留多协议 `newapi`/`cherryin` 路由。
4. 网关路由主机（`aihubmix`/`dmxapi`）保持按模型路由：显式模型声明优先，否则按模型 id 的网关路由优先于默认回退。
5. 非聊天模型永远不取聊天默认。

## Alternatives considered

- 对所有提供方一律强制使用默认。会破坏原生多协议提供方（Minimax 的 Anthropic 仍应走 Anthropic）与多协议 `newapi`/`cherryin` 主机，已被 `config.test.ts` 的 NewAPI 用例证实。
- 在设置页把修改后的默认 `baseUrl` 复制到所有 `endpointConfigs`。已损坏的历史行不会被修复，且聊天请求、兼容性检查与导出的 CLI 配置仍可能对协议产生分歧。
- 按模型的端点偏好 UI（#17944 / PR #17383）。那是独立的按模型控制，仍然需要；本次只让已有的提供方级默认真正生效。

## Consequences

- 带有陈旧原生 URL 的复制/自建中转站，现在所有聊天模型统一走修改后的 OpenAI 默认地址；聊天、兼容性、联网搜索与导出的 CLI 配置保持一致。
- 原生规范提供方、网关按模型路由与多协议中转保持原协议；未配置的次端点仍以模型协议回退到默认主机。
- 同时声明 Responses 与 Chat Completions 的 DeepSeek 类模型，现在解析到配置的默认端点而非声明顺序（属于 #19688 预期的行为变更）。

## Verification

- 回归 — `pnpm vitest run --project main src/main/ai/provider/__tests__/endpoint.test.ts`（93 通过）。覆盖默认优先、中转覆盖、原生 Minimax 保持、网关保持与非聊天保护。
- 回归 — `pnpm vitest run --project main src/main/ai/provider/__tests__/listModels.test.ts src/main/ai/provider/__tests__/config.test.ts src/main/services/__tests__/OpenClawService.test.ts src/main/services/deepSeekHarness/__tests__/config.test.ts src/main/ai/utils/__tests__/websearch.test.ts src/main/ai/utils/__tests__/provider.test.ts`（最终合并运行 7 个文件 748 通过）。
- 回归 — `pnpm vitest run --project shared src/shared/cliConfig/__tests__/resolvers.test.ts src/shared/utils/__tests__/provider.serverTools.test.ts src/shared/utils/__tests__/providerTopology.test.ts`（139 通过）。
- 回归 — `pnpm vitest run --project renderer src/renderer/components/composer/tools/components/__tests__/WebSearchButton.test.tsx`（12 通过）。
- `pnpm typecheck:web`、`pnpm typecheck:node`、改动文件的 `pnpm oxlint --deny-warnings`、`pnpm format:check` 与 `pnpm docs:check` 全部通过。

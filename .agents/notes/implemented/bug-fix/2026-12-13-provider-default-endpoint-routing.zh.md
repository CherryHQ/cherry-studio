# Agent Note: 提供方默认聊天端点优先于模型声明顺序；纯 OpenAI 中转覆盖原生端点

Status: implemented

[English](2026-12-13-provider-default-endpoint-routing.md) | 中文

## Problem

中转站把默认 URL 设为 OpenAI 格式后，同提供方下的 Gemini/Claude 模型仍使用预设的 Gemini/Anthropic URL，而不是修改后的默认地址（#25759）。同一路由决策另见 #19688：即使模型支持该端点，预设模型也会忽略提供方持久化的 `defaultChatEndpoint`。#19286 只实现“模型声明支持时默认优先”的一半；剩余范围是：模型并未声明该格式时，修改后的默认地址是否应生效。

## Decision

在 `src/shared/utils/provider.ts` 中建立共享的聊天端点优先级（`resolveCanonicalChatEndpoint`、`shouldUseRelayDefault`），供主流程聊天路由（`src/main/ai/provider/endpoint.ts`）、CLI 解析（`src/shared/cliConfig/resolvers.ts`）、联网搜索门控、`WebSearchButton`、OpenClaw 同步和 DeepSeek Harness 复用：

1. 模型声明且提供方配置了 base URL 的默认端点优先。
2. 纯 OpenAI 中转覆盖：提供方可由用户管理（自建或从预设复制改作中转）或属于已知单主机中转族，且默认是 OpenAI 端点并使用 OpenAI 兼容适配器（缺失适配器视为兼容），同时模型的原生 `anthropic-messages`/`google-generate-content` 端点本身已配置 base URL 时，默认胜出。保留约束限定覆盖范围：仅适用于纯原生模型（同时声明 OpenAI 端点的模型已有明确路由）；原生 URL 已定制时不覆盖——读取时合并会为与预设不同的行 base URL（无预设的自建提供方的任意行 URL）标记仅运行时存在的 `baseUrlCustomized`，刻意配置的原生路由保持其协议；且默认端点与原生端点配置同源时不覆盖——说明该提供方的分协议路由已在同一主机上成立（如为第二个账号复制的 Poe 提供方）。另外，网关选定的端点会显式携带在物化模型上（`gatewayElectedEndpointType`，仅运行时存在，由 `materializeGatewayModel` 与 `endpointTypes` 折叠一同设置），并在 `resolveEffectiveEndpoint` 中优先于“支持的默认端点/中转覆盖”优先级——但仅当折叠后的 `endpointTypes` 声明了该端点时，新鲜/手工模型上误带的字段不会覆盖优先级——因此即便复制的提供方在复制时被改指到不同的中转源地址（此时仅看折叠后的模型与真正的纯原生中转模型无从区分，否则会被折叠到已定制的 Responses 默认端点），Pi 显式选定的 Anthropic 传输在网关物化后也不会丢失。收到物化模型且没有显式端点的服务端工具与 CherryIN 联网搜索重新推导路径同样遵循这一携带的选定（声明时），而不是在折叠形状上重新选举；没有选定端点时物化会清除遗留的携带选定。数据库/注册表中的新鲜模型从不携带该字段，故纯原生模型的真实中转路由不变。
3. 其他情况沿用模型的第一个端点；该端点没有 base URL 时 `getBaseUrl` 仍回退到默认主机，从而保留多协议 `newapi`/`cherryin` 路由。
4. 网关路由主机（`aihubmix`/`dmxapi`）保持按模型路由：显式模型声明优先，否则按模型 id 的网关路由优先于默认回退。
5. 非聊天模型永远不取聊天默认。

## Alternatives considered

- 对所有提供方一律强制使用默认。会破坏原生多协议提供方（Minimax 的 Anthropic 仍应走 Anthropic）与多协议 `newapi`/`cherryin` 主机，已被 `config.test.ts` 的 NewAPI 用例证实。
- 在设置页把修改后的默认 `baseUrl` 复制到所有 `endpointConfigs`。已损坏的历史行不会被修复，且聊天请求、兼容性检查与导出的 CLI 配置仍可能对协议产生分歧。
- 按模型的端点偏好 UI（#17944 / PR #17383）。那是独立的按模型控制，仍然需要；本次只让已有的提供方级默认真正生效。

## Consequences

- 带有陈旧原生 URL 的复制/自建中转站，现在所有聊天模型统一走修改后的 OpenAI 默认地址；聊天、兼容性、联网搜索与导出的 CLI 配置保持一致。同时声明 OpenAI 端点的模型、原生 URL 已定制的提供方、以及分协议路由与默认端点同源的提供方，仍走其原生路由。
- 刻意不同源的设置在读取时合并阶段区分：`baseUrlCustomized` 标记与预设不同的行 URL（写入路径已将与预设相同的 URL 差量消除，合并时再按值比较，故仍逐字携带预设 URL 的种子/历史行不标记）。以不同 Chat 与 Anthropic 地址创建的自建提供方因此保持原生路由，而原生 URL 仍为预设残留的改作中转复制提供方则走修改后的默认地址。未带标记的手工构造运行时行（测试夹具、旧快照）保持原有中转行为；OpenClaw 直连同步按同一选定端点推导 API 类型与 base URL，序列化结果不会自相矛盾。
- 原生规范提供方、网关按模型路由与多协议中转保持原协议；未配置的次端点仍以模型协议回退到默认主机。
- CherryIN 的 Chat 传输为 OpenAI 兼容实现，其序列化器会丢弃提供方定义的工具，因此该端点上不提供原生联网搜索/URL 上下文资格（路由回退到客户端工具），也不再为其生成 CherryIN 联网搜索插件配置；其 Anthropic/Google/Responses 传输仍能投递提供方工具。
- 同时声明 Responses 与 Chat Completions 的 DeepSeek 类模型，现在解析到配置的默认端点而非声明顺序（属于 #19688 预期的行为变更）。
- 内部 Anthropic 格式的 `count_tokens` 选定与生成相同的端点：`estimateAnthropicRequestTokens` 采用 `resolveGatewayRequest` 的内部 Anthropic 偏好，并将该已解析端点传给远端 Anthropic 计数，因此 Chat 为默认的提供方（CherryIN）在生成走 Anthropic 时不再将内部计数翻转为 OpenAI 方言；外部计数保持规范优先级。

## Verification

- 回归 — `pnpm vitest run --project main src/main/ai/provider/__tests__/endpoint.test.ts`（105 通过）。覆盖默认优先、中转覆盖、原生 Minimax 保持、网关保持、非聊天保护、已定制原生 URL 保留约束（刻意不同源的 Chat/Anthropic 地址保持原生协议）；以及复制的 Poe、在复制时被改指到不同中转源地址的 Poe 副本（仅其 Responses 默认端点被定制；同样的折叠形状若无网关选定携带仍会走中转，从而锁定“携带的选定”正是区分点）、CherryIN（Anthropic 优先且默认 Chat）、MiniMax Global（Chat 优先、预设为 `minimax`）的 Pi 选定经生产路径 `resolveGatewayRequest` + 物化 + 无偏好重新解析后不丢失，和 DMXAPI 命名空间保留（`gpt-5` 的 Chat 路由保持 `openai` provider-options 命名空间）。故障证据：删除 `resolveGatewayRequest` 中的 `materializeGatewayModel` 调用时五条生产路径用例全部失败；回退 `shouldUseRelayDefault` 的保留约束时，两个 Poe 用例与已定制原生 URL 用例均失败（重新解析处选出 `openai-responses` 而非 `anthropic-messages`）；禁用 `resolveEffectiveEndpoint` 中的网关选定分支时，改指 Poe 用例失败（重新解析处选出 `openai-responses` 而非 `anthropic-messages`）；取消“须在 `endpointTypes` 中声明”的约束无条件遵循携带选定时，未声明选定用例失败；恢复后通过。`materializeGatewayModel(model, undefined)` 清除遗留携带选定亦一并锁定。合并溯源标记（仅与预设不同的行 URL 设置 `baseUrlCustomized`）由 `ProviderService.readMerge.test.ts` 锁定，`anthropicAgent.integration.test.ts` 中 Command Code 的生产集成（分协议测试主机不同、纯 Anthropic 模型）也经同一约束通过。
- OpenClaw — `OpenClawService.test.ts` 改为断言直连同步的序列化配置（写入的 JSON 中 Anthropic 预设提供方在选定 Chat 时 API 为 `openai-completions` 且 base URL 为 Chat 主机），不再只测私有的 `determineApiType`，并覆盖生产路径 `syncConfig → resolveSyncConfig → syncProviderConfig`。故障证据：将 `getModelEndpointType` 回退为声明顺序时，生产路径用例失败（序列化出 `anthropic-messages` 与 `api.anthropic.com`）；移除 `determineApiType` 的 Chat 分支时，序列化配置用例失败；恢复后通过（Chat 选定用例 2 通过）。
- 联网搜索 — CherryIN Chat 传输不提供资格的选择由 `provider.serverTools.test.ts`（Chat 上原生搜索/抓取不可用、选定客户端路由、Google 传输仍合格）与 `websearch.test.ts`（Chat 上不生成插件配置、Responses 仍生成 openai 配置）锁定。两条重新推导路径都遵循携带的网关选定：在改指的 Poe 副本上，服务端工具用例仅在携带选定时才落在 Anthropic 声明上（同一折叠形状无选定时仍中转到 Responses 而不可用）；在改指的 CherryIN 副本上，联网搜索用例仅在携带选定时才生成 Anthropic 配置（无选定时中转 Chat 默认使配置被抑制）。故障证据：移除 CherryIN Chat 保护时，server-tools 用例失败（选出 `true` 而非 `false`）；禁用 `resolveServerToolEndpoint` / CherryIN 联网搜索分支中的选定遵循时，两条新用例失败；恢复后通过（`provider.serverTools.test.ts` 128 通过）。
- DeepSeek Harness — `deepSeekHarness/__tests__/config.test.ts` 锁定失败关闭投影：仅声明 Responses 但提供方只配置了 Chat 默认的模型抛出错误，而不是选择无关默认（已保存的直连选择同样经过此投影），而真实中转覆盖仍选定 Chat。故障证据：恢复无关默认回退（`DIRECT_ENDPOINTS.find(hasBaseUrl)`）时失败关闭用例失败；恢复后通过（31 通过）。
- 词元计数 — `estimateAnthropicRequestTokens.test.ts` 在 CherryIN 风格行（Anthropic 在先、Chat 为默认）上锁定内部/外部拆分：内部请求按 Anthropic 方言计数并将 Anthropic 已解析端点传给远端计数，外部请求取 Chat 默认并跳过远端计数。故障证据：去掉内部 Anthropic 偏好时内部用例失败（得到本地估算而非远端计数）；恢复后通过。`remoteAnthropicCount.test.ts` 锁定已解析端点向 `providerToAiSdkConfig` 的转发。
- 回归 — `pnpm vitest run --project main src/main/ai/provider/__tests__/endpoint.test.ts src/main/ai/provider/__tests__/listModels.test.ts src/main/ai/provider/__tests__/config.test.ts src/main/services/__tests__/OpenClawService.test.ts src/main/services/deepSeekHarness/__tests__/config.test.ts src/main/ai/utils/__tests__/websearch.test.ts src/main/ai/utils/__tests__/provider.test.ts`（最终合并运行 7 个文件 809 通过，已变基到当前 `main`）。
- 回归 — `pnpm vitest run --project main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`（389 通过）。
- 回归 — `pnpm vitest run --project shared src/shared/cliConfig/__tests__/resolvers.test.ts src/shared/utils/__tests__/provider.serverTools.test.ts src/shared/utils/__tests__/providerTopology.test.ts`（153 通过）。
- 回归 — `pnpm vitest run --project renderer src/renderer/components/composer/tools/components/__tests__/WebSearchButton.test.tsx`（14 通过）。
- `pnpm typecheck:web`、`pnpm typecheck:node`、改动文件的 `pnpm oxlint --deny-warnings`、`pnpm format:check` 与 `pnpm docs:check` 全部通过。

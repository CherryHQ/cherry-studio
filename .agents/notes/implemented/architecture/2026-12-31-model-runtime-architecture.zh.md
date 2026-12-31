# Agent Note: 统一模型运行时架构与路由归属

Status: implemented

[English](2026-12-31-model-runtime-architecture.md) | 中文

## 问题

`@cherrystudio/model-runtime` 最初是通过自底向上把 `src/main/ai/` 下的单个工具函数下沉抽离出来的，没有自顶向下确立唯一的模型路由与执行边界，导致 Desktop（`main`）、`src/shared/`、`packages/aiCore/`、`packages/ai-sdk-provider/` 与 `packages/model-runtime/` 之间遗留了四类结构性缺陷：

1. **模型路由与请求装配滞留在 `src/main/`：** `src/main/ai/provider/config.ts`（812 行）持有 30 多条 `matchesPreset` 分支、Azure/Vertex/生图路由、厂商请求体改写、SSE 过滤、reasoning 回退与请求体大小保护；同时 `packages/model-runtime/src/wire/endpoint.ts` 默认仅认识 9 个 `coreExtensions` ID，漏掉了 15 个自定义扩展与 13 个云端扩展。
2. **多处重复路由并已产生漂移 Bug：** `OpenClawService`、`deepSeekHarness`、`piDurable`、`tokens/dialect.ts` 与 `buildAgentParams.ts` 之间散落重复路由：
   - `usesAnthropicMessagesSdk` 存在 3 份不一致副本，`packages/model-runtime` 漏掉了 `dmxapi` 和 `newapi`。
   - `packages/model-runtime/src/wire/gatewayChatRouting.ts` 与 `src/shared/data/presets/gatewayChatRouting.ts` 漂移，丢失 `.toLowerCase()` 与 `Object.hasOwn` 保护。
   - `src/main/ai/provider/extensions.ts` 绕过了 6 个自定义 Provider 的 Desktop `undici` 长超时封装。
   - `check:migration`（`migration-manifest.json`）存在 35 条漂移报错，6 个 `@ai-sdk/*` 版本落后于根 `package.json`。
3. **中间件混排、切流割裂且实例缓存失效：** 22 个协议兼容 feature 壳与 Desktop 业务特性混排在 `src/main/ai/runtime/aiSdk/params/features/` 中；多候选切流循环在 `AiService`、`PiDurable` 与 `ApiGateway` 中重复实现；每次请求把新 `fetch` 闭包写入 `providerSettings` 导致 `ProviderExtension` LRU 缓存命中率归零。
4. **Workspace 包冗余：** `packages/aiCore/` 超过 90% 是一行透传加上旧 `createAgent` 与 `core/context/` 工具；`packages/ai-sdk-provider/` 仅有 4 个文件，与其余自定义 Provider 割裂。

本决策完整保留[跨路由 Provider 状态回放](2026-11-25-provider-state-replay.md)（在单一源中补齐 `dmxapi`/`newapi` 的 Anthropic SDK 判定），完整保留[统一语音执行](2026-10-18-unified-voice-execution.md)（将语音适配器从已退役的 `@cherrystudio/ai-core` 切至 `@cherrystudio/model-runtime`），完整保留[Codex 跨轮缓存亲和](../bug-fix/2026-12-22-codex-cache-affinity.md)作为 Desktop 宿主传输扩展，并将[Cherry Cloud Auto 模型策略](../feature/2026-12-16-cloud-auto-model-policy.md)（首内容前切流原语）与[本地隐私脱敏](../feature/2026-12-23-privacy-redaction.md)（独立的 fail-open/fail-closed 脱敏插槽）收敛到 `@cherrystudio/model-runtime`，不改变其既有产品契约与存储归属。

## 现状与证据

| 领域 | 已落地行为 | 权威归属 |
| --- | --- | --- |
| 零 SDK 路由解析 | `resolveRoute()`、`BUILTIN_ADAPTER_META`、`usesAnthropicMessagesSdk`、`resolveGatewayChatRoute` 与 `resolveEndpointTokenDialect` 零 `ai`/`@ai-sdk/*`/Node/RN 依赖运行。 | `packages/model-runtime/src/route/` |
| 零 SDK 路由与切流平面 | `Seat`、`RoutingStrategy`、`CooldownStore`、缓存感知 `AffinityStore`、`executeStreamWithFailover`、`executeValueWithFailover`、`executeCandidateSequence` 与 `executeBufferedStreamSequence`。 | `packages/model-runtime/src/routing/` |
| 统一运行时与便携线管线 | `createModelRuntime(host)`、`createRouteFetchPool`、`buildWireFetchPipeline`、`wrapWireFetchPipeline`、`resolvePortableProviderConfig`、`createPortablePreContextWireFeatures`、`createPortablePostRedactionWireFeatures`、`PrivacyMasker` 与 `createChatBodyRetryController`。 | `packages/model-runtime/src/runtime/` 与 `src/retry/` |
| 云端与自定义 Provider 扩展 | 全部 14 个便携/云端扩展（含原 `@cherrystudio/ai-sdk-provider` 的 CherryIN 与 rerank）归入 `@cherrystudio/model-runtime/{runtime,providers-cloud}`。 | `packages/model-runtime/src/providers*` 与 `src/runtime/extensions/` |
| Desktop 宿主适配器 | `createDesktopModelRuntime()` 注入 Electron `customFetch`、统一 `undici` 长耗时传输（`desktopLongRunningFetch`）、Desktop 专属 OAuth/IAM/本地二进制/ComfyUI/LMStudio 构建器（`src/main/ai/provider/config.ts`）以及桌面业务特性（`contextBuild`、`privacyRedaction`、`cherryInImageCompression`、`toolSchemaCompatibility`、`openaiVideo`、`simulateStreaming`、`steerYield`、`inLoopCompaction`）。 | `src/main/ai/runtimeHost/` 与 `src/main/ai/provider/config.ts` |
| 退役包与静态边界护栏 | 删除 `packages/aiCore/` 与 `packages/ai-sdk-provider/`；`check:boundaries` 校验零 Node/RN/SDK 泄漏，Oxlint 规则 `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` 禁止 `src/main/` 直引 `@ai-sdk/*` 厂商包。 | `packages/model-runtime/scripts/check-boundaries.mjs` 与 `scripts/lint/import-boundaries.mjs` |

## 限界上下文与领域模型

已落地架构融合了**无状态正交 `Model / Protocol / Endpoint / Auth` 分层**与**零 SDK `Seat / Strategy / Cooldown / 缓存感知 Affinity / 双故障策略中间件` 路由平面**，同时严格复用 `@cherrystudio/provider-registry` 的权威领域类型：

1. **零漂移类型复用（以 `@cherrystudio/provider-registry` 为唯一源）：**
   - 线协议词汇直接复用 `@cherrystudio/provider-registry` 的 `ENDPOINT_TYPE` / `EndpointType`。
   - 模态、能力、方言、推理控制与服务档位直接复用 `MODALITY` / `Modality`、`MODEL_CAPABILITY` / `ModelCapability`、`EndpointDialect`、`ProviderReasoningFormat`、`ReasoningFormatType` 与 `ServiceTierRequestControl`。
   - 适配器 ID（`BuiltinAdapterId`）通过 TypeScript 类型推断（`keyof typeof BUILTIN_ADAPTER_META`）派生，不手工维护平行联合类型。
   - `WireDialect` 直接派生自 `Exclude<ReasoningFormatType, 'none'>` 并经由 `resolveEndpointWireDialect()` 映射。

2. **不可变纯数据路由（`ResolvedModelRoute`）：**
   - 由 `@cherrystudio/model-runtime/route` 中的 `resolveRoute(provider, model, intent)` 返回的纯数据值对象，携带 `providerId`、`modelId`、`wireModelId`、`endpointType`、`wireDialect`、`usesAnthropicMessages`、`adapterId`、`baseURL`、`endpointPath`、`providerOptionsKey`、`replayRouteId`、`conversationHeader`、`dialect`、`reasoningFormat`、`serviceTierControl` 与 `modalities`。

3. **路由平面（`RoutingPlan`、`Seat`、`RoutingStrategy`、`CooldownStore`、`AffinityStore`、切流）：**
   - 纯排序策略（`orderStrategy`、`smartStrategy`、`usageStrategy`、`createRotateStrategy`）仅返回排序索引，不执行 I/O 或状态修改。
   - `CooldownStore` 按 `seatKey` 跟踪 `429`、`5xx`、超时与 `402`/额度耗尽冷却窗口。
   - `AffinityStore` 区分轮内粘性（`withinTurn`）与跨轮缓存粘性，并应用厂商感知缓存冷掉窗口（默认 5 分钟；Codex 与 DeepSeek KV Cache 1 小时）。
   - 首内容前切流原语（`executeStreamWithFailover`、`executeValueWithFailover`、`executeCandidateSequence`、`executeBufferedStreamSequence`）在收到首个真实内容片段前缓冲流帧，前置失败时静默切换候选，内容一旦流出即锁定不再切流。

4. **协议变换与线管线（`wireFeatures`、`ProtocolTransform`、`FetchMiddleware`、`RouteFetchPool`）：**
   - 全部 21 个便携协议特性（`gatewayUsageNormalize`、`deepseekDsmlParser`、`deepseekResponsesReasoningReplay`、`grokReasoningReplay`、`conversationStateReplay`、`reasoningExtraction`、`deepseekResponsesToolOrder`、`anthropicCache`、`bedrockAnthropicCache`、`gatewayAnthropicCache`、`anthropicHeaders`、`flattenTextContent`、`anthropicThinkingBinding`、`openrouterReasoning`、`noThink`、`qwenThinking`、`qwenEnableThinking`、`stripReasoningReplay`、`providerWebSearch`、`providerUrlContext`、`qwenAnthropicWebTools`）收口到 `@cherrystudio/model-runtime/runtime`，与 Desktop 业务特性按确定顺序组合。
   - `PrivacyMasker` 运行于独立中间件插槽，严格遵循显式 `fail-open`（标记 `degraded`）与 `fail-closed`（抛出 `PrivacyMaskerBlockedError`，出站前中止并阻断重试/切流绕过）语义。
   - `createRouteFetchPool` 按路由键分配稳定的 `FetchFunction` 引用（保活 `ProviderExtension` LRU 缓存），通过出站前剥离的临时请求头 `x-cherry-rt-ctx` 并发安全地分发逐调用线管线。

5. **正交认证与传输（`AuthStrategy`、`RequestMeta`、`UnifiedModelRuntimeHost`）：**
   - `AuthStrategy` 通过 `needsBody?: boolean` 区分普通 Bearer/Header 认证（免缓冲）与签名认证（读取序列化请求体）。
   - 逐请求动态上下文（`route`、`longRunning`、`attemptIndex`、`traceContext`）通过 `RequestMeta` 流入 `host.fetch`，使 Desktop 对 `longRunning: true` 请求自动走统一的 `undici` 长超时 dispatcher（`desktopLongRunningFetch`），不再重复封装 5 份 Provider 传输壳。

## 所有权与边界

```text
Layer 0: @cherrystudio/provider-registry
  └── SSOT enums (ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, ...), presets, catalogs, dialect, reasoning wire

Layer 1: @cherrystudio/model-runtime (absorbs @cherrystudio/ai-sdk-provider; replaces @cherrystudio/ai-core)
  ├── /types, /errors, /route    [Zero-SDK pure: no `ai`, no `@ai-sdk/*`, no Node/Electron/RN]
  │     └── resolveRoute(), gatewayChatRouting, usesAnthropicMessagesSdk, replayRouteId, wireDialect
  ├── /routing                   [Zero-SDK pure: Seat, RoutingStrategy, CooldownStore, AffinityStore, Failover]
  ├── /runtime                   [createModelRuntime(host), wireFeatures, providerConfig, fetchPipeline, portable providers]
  └── /providers-cloud           [Optional lazy cloud pack: Bedrock, Google Vertex/Anthropic/MaaS, GitHub Copilot]

Layer 2: Desktop Host Adapter (src/main/ai/runtimeHost/ & Desktop builders in src/main/ai/provider/config.ts)
  └── createDesktopModelRuntime():
        · Auth resolvers (ProviderService keys/Vault, OAuth Codex/GrokCLI/Copilot, AWS/GCP IAM, CherryCloud)
        · Host fetch (Electron customFetch, undici desktopLongRunningFetch, HTTP trace, zlib gzip, promptProgress)
        · Desktop-only extensions (ComfyUI, LocalLLM, LocalEmbedding, Codex WebSocket, GrokCLI, CherryCloud, CherryAI, LMStudio Anthropic)
        · Host i18n error formatter & logger

Layer 3: App / Product Consumers (AiService, PiDurable, ApiGateway, DeepSeekHarness, imageGenerationJobHandler, tokens)
  └── Consume `@cherrystudio/model-runtime/{route,routing,runtime}` and Desktop host wrappers; zero direct `@ai-sdk/*` vendor imports in `src/main/`
```

- **`@cherrystudio/provider-registry`** 拥有权威协议/模态/能力/推理/服务档位枚举与声明式目录。
- **`@cherrystudio/model-runtime`** 拥有模型路由、网关按模型路由、URL/端点格式化、便携 Provider 配置、21 个便携协议特性、线级 fetch/retry 管线、路由切流原语、便携模型列表拉取以及全部标准 HTTP/云端 Provider 扩展（含原 `@cherrystudio/ai-sdk-provider`）。
- **`src/main/`** 仅拥有宿主能力（Vault/OAuth/IAM 凭据、Electron/Node 网络与 `undici`、`sharp`/`zlib`、SQLite 持久化、本地推理进程、ComfyUI、CherryCloud 权益校验、隐私脱敏检测器与审计、MCP/KB/工具执行以及桌面业务特性）。
- **`src/shared/` 与 `src/renderer/`** 仅引用 `@cherrystudio/provider-registry` 与 `@cherrystudio/model-runtime` 的零 SDK 子路径（`/types`、`/errors`、`/route`、`/routing`）。

## 不变量

- **`src/main/` 禁止直引厂商 SDK（`no-main-vendor-sdk`）：** `scripts/lint/import-boundaries.mjs` 中的 `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` 禁止 `src/main/` 生产代码直接 import 具体 `@ai-sdk/*` 厂商包（仅允许 `@ai-sdk/provider`、`@ai-sdk/provider-utils` 与 `@ai-sdk/devtools`）。
- **共享与路由子路径零 SDK 纯净（`zero-sdk-subpaths`）：** `packages/model-runtime/scripts/check-boundaries.mjs` 验证全部便携子路径零 Node/Electron/RN 依赖，且 `/types`、`/errors`、`/route`、`/routing` 源码与构建产物零 `ai` 或 `@ai-sdk/*` 运行时依赖。
- **类型单一来源（`registry-type-ssot`）：** `EndpointType`、`Modality`、`ModelCapability`、`EndpointDialect`、`ReasoningFormatType` 与 `ServiceTierRequestControl` 全部直接复用自 `@cherrystudio/provider-registry`；`BuiltinAdapterId` 由 `BUILTIN_ADAPTER_META` 类型推断派生。
- **协议判定单一实现（`single-protocol-predicate`）：** `usesAnthropicMessagesSdk`、`resolveGatewayChatRoute`（保留大小写无关匹配与 `Object.hasOwn`）与 `resolveEndpointTokenDialect` 在 `@cherrystudio/model-runtime/route` 中仅保留唯一实现。
- **首内容锁定与尝试隔离（`pre-first-content-lock`）：** 切流仅发生在首个真实内容片段之前；一旦锁定，错误直接透传给调用方，绝不跨候选重放或重复计费。
- **隐私脱敏 fail-closed 强保证（`masker-fail-closed`）：** `fail-closed` 模式下脱敏异常在出站前抛出 `PrivacyMaskerBlockedError`，同时阻断重试与候选切流绕过。
- **无状态路由 fetch 池化（`no-closure-cache-bust`）：** `createRouteFetchPool` 按路由键保持 `FetchFunction` 引用稳定，并通过剥离的 `x-cherry-rt-ctx` 头分发逐调用管线。
- **单一依赖版本目录（`catalog-version-lock`）：** 根 `package.json` 与 `packages/model-runtime/package.json` 统一通过 `pnpm-workspace.yaml` 中的 pnpm `catalog:` 锁定 `@ai-sdk/*`、`ai` 与 `zod` 版本。

## 生命周期、故障与恢复

| 事件 | 已落地行为 |
| --- | --- |
| 单 Provider+模型请求到达（Chat、Pi、Gateway、生图任务或 Mobile） | `resolveRoute()` 纯函数产出 `ResolvedModelRoute`；便携配置与线 fetch 管线经 `resolvePortableProviderConfig()` / `wrapWireFetchPipeline()` 或 `createModelRuntime(host)` 执行。 |
| 候选在首个内容片段前返回 `429` / `5xx` / 超时 / `402` | 切流器在 `CooldownStore` 记录冷却（尊重 `Retry-After` / `Retry-After-Ms`），丢弃缓冲的前置帧并切换下一个候选（`executeStreamWithFailover`、`executeCandidateSequence`、`executeBufferedStreamSequence`）。 |
| 候选在首个内容片段发出后报错 | 当前尝试已锁定；错误直接透传调用方并保留已有部分内容，绝不跨候选重放。 |
| 长耗时生图/Ollama 请求 | `RequestMeta.longRunning = true` 自动路由到 Desktop `desktopLongRunningFetch`（`undici` 长超时 `Agent`），消除 5 份重复的 `undici` 实例。 |
| `PrivacyMasker` 在 `transformParams` 阶段失败 | `fail-open` 记录降级并放行；`fail-closed` 立即抛出 `PrivacyMaskerBlockedError` 并中止重试与切流。 |
| 携带超大视觉图片且触发 `hardBodyLimit`（如 Radeon 5 MiB）的无工具 `generateText` | `runPortableSingleStepText` 在 `routeToolResultMedia` 之后调用 `host.transformMessages`（`fitModelMessagesToHardBodyLimit`），确保单步视觉请求符合上游硬上限。 |
| OpenAI Responses 服务端在 SSE 生命周期事件中返回 `store: false` | `createConversationStateReplayFeature({ runWithResponsesStoreObserver })` 通过 `AsyncLocalStorage` 观测 `response.store`，使第二轮自动按内联消息回放而非失效的 `item_reference`。 |

## 可证伪假设与重审条件

- **假设 1：** 在 `@cherrystudio/model-runtime` 内部把 `@ai-sdk/*` 收拢在提供者/执行器接缝后，可在不承担一次性重写全部线协议解析器风险的前提下完成路由与边界解耦。*重审条件：* 若上游 `@ai-sdk/*` 维护成本超过自研 4 大核心对话协议的原生实现。
- **假设 2：** 将重型云端 SDK（`bedrock`、`google-vertex`、`github-copilot`）隔离在 `@cherrystudio/model-runtime/providers-cloud` 中可保证 React Native / Hermes 产物轻量且零 Node 依赖，同时路由元数据保留在 `/route`。*重审条件：* 若移动端需要在端侧直连 Bedrock SigV4 或 Vertex IAM。
- **假设 3：** 退役 `packages/aiCore` 并将存活辅助模块（`createAgent`、`src/main/ai/context/`）迁入 `src/main/ai/` 不会破坏外部依赖，因为没有外部包消费 `@cherrystudio/ai-core`。*重审条件：* 若未来跨端客户端需要共享独立的上下文压缩库。
- **假设 4：** Oxlint `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` 与 `check:boundaries` 比 `migration-manifest.json` 更能防止路由回流。*重审条件：* 若出现不引 `@ai-sdk/*` 却在 `src/main/` 新增路由分支的情况，则追加 lint 限制 `ProviderService` / `ProviderRegistryService` 之外直接读取 `adapterFamily`。

## 考虑过的替代方案

- **在 `migration-manifest.json` 模式下渐进补丁：** 放弃。Desktop `main` 仍握着 812 行 `config.ts`、13 个云端扩展、22 个混排协议中间件与重复切流循环，无法被移动端复用且持续漂移。
- **一次性替换全部 `@ai-sdk/*` 自研线协议解析：** 放弃作为首期目标，以保留既有 aimock 与厂商 quirk 覆盖并在清晰运行时边界后再按需替换。
- **引入 `Effect.ts` 作为运行时底座：** 放弃。Desktop、Renderer 与 Mobile 统一使用普通 TypeScript（`Promise`、`AsyncIterable`、`AbortSignal`、Zod）。
- **所有进程内调用均走本地 HTTP loopback 网关：** 放弃用于进程内调用方，避免本地端口管理与 HTTP 反复序列化；`ApiGatewayService` 继续作为面向外部 CLI/局域网智能体的薄 HTTP 编解码层。
- **保留 `@cherrystudio/ai-core` 作为 context engine 包：** 放弃。AI SDK Agent 已在退场，没有跨端消费方需要将其作为独立 workspace 包维护。

## 决策

1. **零 SDK 路由与调度平面（`@cherrystudio/model-runtime/{route,routing}`）：**
   - 新增 `@cherrystudio/model-runtime/route`（`adapterCatalog.ts`、`resolveRoute.ts`、`gatewayChatRouting.ts`、`wireDialect.ts`），复用 `@cherrystudio/provider-registry` 枚举且零 `ai`/`@ai-sdk/*` 依赖，收口 `usesAnthropicMessagesSdk`（补齐 `dmxapi` 与 `newapi`）与 `gatewayChatRouting`（恢复 `.toLowerCase()` 与 `Object.hasOwn`）。
   - 新增 `@cherrystudio/model-runtime/routing`（`types.ts`、`cooldown.ts`、`affinity.ts`、`strategies.ts`、`failover.ts`），提供纯策略、冷却/粘性存储与首内容前切流原语（`executeStreamWithFailover`、`executeValueWithFailover`、`executeCandidateSequence`、`executeBufferedStreamSequence`）。
   - 通过 `pnpm-workspace.yaml` 的 pnpm `catalog:` 统一 `@ai-sdk/*`、`ai` 与 `zod` 版本。
2. **统一运行时、便携协议特性、云端扩展与重试收敛（`@cherrystudio/model-runtime/{runtime,providers-cloud,retry}`）：**
   - 将 `packages/ai-sdk-provider/` 合并入 `@cherrystudio/model-runtime`。
   - 实现 `createModelRuntime(host)`、`createRouteFetchPool`、`buildWireFetchPipeline`、`wrapWireFetchPipeline`、`resolvePortableProviderConfig`、`PrivacyMasker`（`fail-open`/`fail-closed`）及 `wireFeatures.ts`（全部 21 个便携协议特性）。
   - 将 14 个便携/云端扩展迁入 `portableCloudExtensions`（`/runtime`）与 `cloudExtensions`（`/providers-cloud`）。
   - 在 `packages/model-runtime/src/retry/chatTokenFieldRetry.ts` 中升级 `createChatBodyRetryController` 吸收 `chatBodyRetry.ts` 的 `disableReasoning` 与错误体解析，并在 `runPortableSingleStepText` 增加 `host.transformMessages` 钩子。
3. **Desktop 宿主收敛（`src/main/ai/` 与 `src/main/features/apiGateway/`）：**
   - 新增 `src/main/ai/runtimeHost/{createDesktopModelRuntime,longRunningFetch}.ts`，统一 Desktop 运行时宿主注入并合并 5 份重复的 `undici` `Agent`。
   - 将 `src/main/ai/provider/config.ts` 从 812 行精简至 444 行，仅保留 Desktop 专属 OAuth/IAM/本地二进制/ComfyUI/LMStudio 构建器，其余全部便携 Provider 与线级 fetch 包装委托给 `resolvePortableProviderConfig()` 与 `wrapWireFetchPipeline()`。
   - 删除 `src/main/ai/runtime/aiSdk/` 下 24 个已下沉的协议 feature 与 retry 壳文件，仅保留桌面业务特性并与 `createPortablePreContextWireFeatures` / `createPortablePostRedactionWireFeatures` 组合（同时接入 `runWithResponsesStoreObserver` 并恢复 `simulateStreamingFeature`）。
   - 将 `PiDurable`（`streamRoutedAttempts`）、`ApiGateway`（`runRoutedAttempts`）、`deepSeekHarness/config.ts`、`tokens/dialect.ts` 与 `imageGenerationJobHandler.ts` 收敛至 `@cherrystudio/model-runtime/{route,routing}`。
4. **退役冗余包与架构护栏上锁：**
   - 将存活的 `createAgent.ts` 与 `src/main/ai/context/` 迁入 `src/main/ai/`，重写全部 102 处 `@cherrystudio/ai-core*` / `@cherrystudio/ai-sdk-provider` 引用，删除 `packages/aiCore/`、`packages/ai-sdk-provider/` 及 `packages/model-runtime/scripts/{check-migration.mjs,migration-manifest.json}`。
   - 在 `scripts/lint/import-boundaries.mjs` 中新增 `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` Oxlint 规则，并扩展 `packages/model-runtime/scripts/check-boundaries.mjs` 强制校验零 SDK 子路径纯净。

## 兼容性与迁移

- 零 SQLite 或偏好设置 Schema 变更；已持久化的 Provider/模型记录、`endpointConfigs`、`UniqueModelId` 与消息回放元数据 100% 向后兼容。
- 既有 IPC 契约、DataApi 端点与统一网关 HTTP 协议保持线兼容，由覆盖全部 70+ 注册表 Provider × 全量内置模型的差分等价测试、aimock 集成测试与 Electron Playwright 冒烟 E2E 验证。

## 后果

- **正面收益：** 路由解析、网关按模型分发、协议中间件、线级 fetch/retry 管线与切流原语在 Desktop 及未来 Mobile/无头宿主之间实现单一来源；净删约 12,000 行冗余包与 main 侧空壳代码；CI 静态边界规则杜绝路由回流 `src/main/`。
- **权衡与后续：** 桌面专属 Provider（`copilot`、`openai-codex`、`grok-cli`、`cherry-cloud`、`cherryai`、`local-llm`、`local-embedding`、`comfyui`、`lmstudio` Anthropic、`bedrock` IAM-AWS、`google-vertex` IAM-GCP）因直接依赖 Electron OAuth/IAM/本地进程/ComfyUI 宿主服务而保留在 `src/main/ai/provider/config.ts`；`OpenClawService.ts` 保留其外部 `openclaw.json` 配置序列化器。

## 验证

- AC1 — `pnpm --filter @cherrystudio/model-runtime test`（`src/__tests__/route.test.ts` 5/5、`src/__tests__/differential.test.ts` 3/3、`src/__tests__/types.test.ts` 3/3）及 `pnpm test:main src/main/ai/provider/__tests__/catalogRouteParity.test.ts`（覆盖 `providers.json` + `models.json` + `provider-models.json` 全部 70+ Provider × 全量内置模型零差异）。
- AC2 — `pnpm --filter @cherrystudio/model-runtime test:package`（`check:boundaries` 通过 189 个源码文件与 120 个构建产物，零 Node/Electron/RN 违规，`/types`、`/errors`、`/route`、`/routing` 零 `ai`/`@ai-sdk/*` 依赖）。
- AC3 — `gatewayChatRouting` 与 `usesAnthropicMessagesSdk` 单一实现位于 `packages/model-runtime/src/route/`，通过 `route.test.ts`、`catalogRouteParity.test.ts` 与 `config.test.ts`（228/228）；`pnpm-workspace.yaml` 的 pnpm `catalog:` 通过 `pnpm typecheck:node` 与 `pnpm typecheck:web`（0 错误）。
- AC4 — `pnpm --filter @cherrystudio/model-runtime test`（`src/__tests__/routing.test.ts` 14/14，覆盖 `orderStrategy`、`smartStrategy`、`usageStrategy`、`createRotateStrategy`、`InMemoryCooldownStore`、`InMemoryAffinityStore`、`executeStreamWithFailover`、`executeValueWithFailover`、`executeCandidateSequence` 与 `executeBufferedStreamSequence`）。
- AC5 — `pnpm --filter @cherrystudio/model-runtime test`（`src/__tests__/modelRuntime.test.ts` 6/6，验证 `createRouteFetchPool` 缓存保活与 `x-cherry-rt-ctx` 剥离、`AuthStrategy.needsBody`、`PrivacyMasker` `fail-open`/`fail-closed` 与 `RequestMeta.longRunning`）及 `pnpm test:main src/main/ai/runtimeHost/__tests__/createDesktopModelRuntime.test.ts`。
- AC6 — `pnpm --filter @cherrystudio/model-runtime test`（`src/__tests__/providers.test.ts` 2/2、`src/__tests__/image.test.ts` 7/7、`src/__tests__/runtime.test.ts` 7/7）及 `pnpm test:main src/main/ai/provider/__tests__/`（65/65 文件、1,176/1,176 用例，含 `BedrockExtension.test.ts`、`responsesCompat.aimock.integration.test.ts`、`streamingToolCallCompat.aimock.integration.test.ts`、`vaultAuthorization.aimock.integration.test.ts`）。
- AC7 — `src/main/ai/provider/config.ts` 从 812 行精简至 444 行并委托便携 Provider 与线级 fetch 管线给 `@cherrystudio/model-runtime/runtime`，删除 `src/main/ai/runtime/aiSdk/` 下 24 个协议 feature/retry 壳文件，合并 5 份 `undici` 实例为 `desktopLongRunningFetch`；通过 `pnpm test:main src/main/ai/runtime/aiSdk/params/features/__tests__/ src/main/ai/runtime/aiSdk/retry/__tests__/ src/main/ai/hooks/__tests__/ src/main/ai/provider/custom/__tests__/boundary/anthropic.thinkingBinding.test.ts src/main/data/services/__tests__/AiUsageRecordService.test.ts`（41/41 文件、930/930 用例）与 `src/main/ai/__tests__/AiService.test.ts`（255/255 用例）。
- AC8 — 通过 `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`（51/51）、`src/main/features/apiGateway/__tests__/autoRouting.test.ts`（7/7）、`src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`（169/169）、`src/main/ai/provider/custom/tasks/__tests__/imageGenerationJobHandler.test.ts`、`src/main/services/deepSeekHarness/__tests__/config.test.ts`、`src/main/services/__tests__/OpenClawService.test.ts`（234/234）、真实 Electron 生产构建（`electron-vite build && pnpm run build:utility-process`）及 Playwright 冒烟 E2E（`tests/e2e/smoke/providerApiHostReset.test.ts` + `tests/e2e/smoke/apiGatewayBindRecovery.test.ts`，2/2 通过，30.4s）。
- AC9 — 删除 `packages/aiCore/` 与 `packages/ai-sdk-provider/`，全仓 `src/` 与 `packages/` 零残留 `@cherrystudio/ai-core` 或 `@cherrystudio/ai-sdk-provider` 引用，通过 `git grep`、`pnpm typecheck:node`、`pnpm typecheck:web` 与 Electron 生产构建验证。
- AC10 — `scripts/lint/import-boundaries.mjs` 中的 `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` 与 `packages/model-runtime/scripts/check-boundaries.mjs` 通过定向 `oxlint --deny-warnings`（0 警告 0 错误）、`pnpm check:case-collisions`（17,665 个受控文件）、`pnpm docs:check`（11/11 通过）及 `pnpm agent-notes:check-transition --base c2e692d8dcb7 --head HEAD`。

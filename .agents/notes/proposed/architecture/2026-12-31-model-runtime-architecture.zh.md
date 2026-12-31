# Agent Note: 统一模型运行时架构与路由归属

Status: proposed

[English](2026-12-31-model-runtime-architecture.md) | 中文

## 问题

`@cherrystudio/model-runtime` 最初是通过自底向上把 `src/main/ai/` 下的单个工具函数下沉抽离出来的，而没有自顶向下确立唯一的模型路由与执行边界。结果导致 Desktop（`main`）、`src/shared/`、`packages/aiCore/`、`packages/ai-sdk-provider/` 与 `packages/model-runtime/` 之间遗留了四类结构性缺陷：

1. **模型路由与请求装配依然滞留在 `src/main/`：** `src/main/ai/provider/config.ts`（812 行）仍然是事实上的 Provider/端点/fetch 总分发器，包含 30 多条 `matchesPreset` 分支（Azure、Vertex、DashScope、Doubao、Zhipu、LM Studio、Moonshot、CommandCode、CherryIN、生图扩展、SSE 过滤、reasoning 回退与请求体大小保护）。同时，`packages/model-runtime/src/wire/endpoint.ts` 中的 `resolveAiSdkProviderId` 默认只认识 `coreExtensions` 的 9 个 ID（漏掉了包内自己的 15 个 `portableCustomExtensions` 以及 `src/main/ai/provider/extensions.ts` 里的 13 个云端扩展），迫使 `main` 注入 `appProviderIds`，移动端脱离 `main` 根本无法完成路由，只能重写 `config.ts`。
2. **多处野路由并存且已产生实质性漂移 Bug：** `model-runtime` 之外仍散落着五处独立路由逻辑（`src/main/services/OpenClawService.ts`、`src/main/services/deepSeekHarness/config.ts`、`src/main/ai/runtime/piDurable/gatewayModelBinding.ts`、`src/main/ai/tokens/dialect.ts` 与 `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`）。双轨漂移已经暴露出多处 Bug：
   - `usesAnthropicMessagesSdk` 存在 3 份不一致的副本，其中 `packages/model-runtime/src/wire/replayContracts.ts` 漏掉了 `dmxapi` 和 `newapi`。
   - `packages/model-runtime/src/wire/gatewayChatRouting.ts` 与 `src/shared/data/presets/gatewayChatRouting.ts` 发生漂移，丢失了 `.toLowerCase()` 大小写归一化与 `Object.hasOwn` 保护。
   - `src/main/ai/provider/extensions.ts` 直接从 `@cherrystudio/model-runtime/runtime` 透传了 6 个自定义扩展，静默绕过了 `src/main/ai/provider/custom/{dashscope,dmxapi,modelscope,ollama,ppio,tokenhub}` 中的 Desktop `undici` 长超时封装。
   - `check:migration` 当前报出 35 条失败（29 个合并后新增文件未分类、3 个标为 `sunk` 的文件被还原为独立副本、3 条过时记录），且 `packages/model-runtime/package.json` 中有 6 个 `@ai-sdk/*` 依赖版本落后于根 `package.json`（包括带仓库 patch 的 `@ai-sdk/anthropic@3.0.150`）。
3. **中间件混排、切流割裂且实例缓存失效：** 22 个协议兼容中间件与 8 个 Desktop 业务特性混排在 `src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts` 中。多 Key 轮换（`buildApiKeyFallbackModels.ts`）、备用模型（`buildFallbackModels.ts`）、Cherry Cloud Auto（`src/main/ai/routing/`）与 Pi Durable（`streamRoutedAttempts`）各自实现了独立的切流循环，缺乏共享的冷却状态与缓存感知粘性。每次请求在 `providerSettings` 里包裹新的 `fetch` 闭包还会导致 `ProviderExtension.computeHash` 每次分配新的 `WeakMap` 函数 ID，使 10 槽 LRU 缓存形同虚设。
4. **Workspace 包冗余与类型重复定义风险：** `packages/aiCore/` 超过 90% 是转发 `@cherrystudio/model-runtime` 的一行空壳，剩余的旧 `createAgent` 与 `core/context/` 随 AI SDK Agent 层退场已无独立存在价值。`packages/ai-sdk-provider/` 仅有 4 个文件（`cherryin` + rerank + reasoning transform），与其他 14 个留在 `model-runtime` 中的自定义 Provider 割裂。

本 Spec 完整保留[跨路由 Provider 状态回放](../../implemented/architecture/2026-11-25-provider-state-replay.md)（在单一源中补齐 `dmxapi`/`newapi` 的 Anthropic SDK 判定），完整保留[统一语音执行](../../implemented/architecture/2026-10-18-unified-voice-execution.md)（仅在退役 `@cherrystudio/ai-core` 时将 `sdkOperations.ts` 指向 `@cherrystudio/model-runtime`），完整保留[Codex 跨轮缓存亲和](../../implemented/bug-fix/2026-12-22-codex-cache-affinity.md)作为 Desktop 宿主传输扩展，并将[Cherry Cloud Auto 模型策略](../../implemented/feature/2026-12-16-cloud-auto-model-policy.md)（选路执行、粘性与首内容前切流）和[本地隐私脱敏](../../implemented/feature/2026-12-23-privacy-redaction.md)（独立的 fail-open/fail-closed 脱敏插槽）局部收敛到 `@cherrystudio/model-runtime`，不改变其既有产品契约与存储归属。

## 现状与证据

| 位置 | 当前行为 | 架构缺口 |
| --- | --- | --- |
| `src/main/ai/provider/config.ts`（812 行） | 持有 30+ 个 Provider 构建器、Azure/Vertex/生图路由、厂商请求体改写、SSE 归一化、reasoning 回退与请求体大小守卫。 | 路由权威留在 Desktop `main`；移动端和其他宿主只能重复实现。 |
| `packages/model-runtime/src/wire/endpoint.ts` 与 `coreExtensions.ts` | `resolveAiSdkProviderId` 默认只读 `coreExtensions.ts` 的 9 个核心 ID，且 `coreExtensions.ts` 引入了 `ai`（`customProvider`）。 | 默认路由丢失 15 个自定义 + 13 个云端 Provider，并把 `ai` SDK 泄漏进 `/wire`。 |
| `packages/model-runtime/src/wire/replayContracts.ts` 与 `gatewayChatRouting.ts` | 各自维护 `usesAnthropicMessagesSdk` 与 `resolveAihubmixChatFamily` 副本。 | 漏掉 `dmxapi`/`newapi`，丢失 `.toLowerCase()` 与 `Object.hasOwn`。 |
| `src/main/ai/provider/extensions.ts` 与 `src/main/ai/provider/custom/*` | 直接透传 6 个 portable 扩展，同时在 `main` 保留未被引用的 Desktop `undici` `*Provider.ts` 封装及 13 个云端 SDK 扩展。 | `ExtensionRegistry` 静默绕过 Desktop `undici` 长超时；云端 Provider 无法被移动端复用。 |
| `packages/model-runtime/src/runtime/extensions/ProviderExtension.ts` | 用 `settings.fetch` 的 `WeakMap` 函数 ID 作为键缓存 10 个 SDK 实例。 | 每次请求创建新 `fetch` 闭包导致哈希每次变化，LRU 命中率趋近 0%。 |
| `src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts` | 把 22 个协议兼容插件与 8 个 Desktop 业务特性混排在同一张手工顺序表中。 | 协议顺序归属 `main`；Pi/Gateway/移动端无法直接复用协议变换。 |
| `src/main/ai/routing/`、`retry/build*FallbackModels.ts`、`piDurable/gatewayModelBinding.ts` | 三处独立切流循环（`AiService`、`PiDurable`、`routedGateway`），没有共享冷却记录器。 | 重复实现首内容前缓冲；失败的 Key/模型每轮仍会被冷撞重试。 |
| `packages/aiCore/` 与 `packages/ai-sdk-provider/` | `aiCore` 几乎全是一行转发加上废弃的 `createAgent`/`core/context/`；`ai-sdk-provider` 是 4 文件孤岛。 | `main` 侧双入口混用，维护成本高且 Provider 落位分裂。 |
| `packages/model-runtime/scripts/check-migration.mjs` | 当前报 35 条错误，且未作为默认 CI 边界规则拦截。 | 静态文件清单账本随 `main` 演进迅速腐烂。 |

## 限界上下文与领域模型

本设计融合了两套经过生产验证的架构思路——**OpenCode `@opencode/ai` 的无状态正交 `Model / Protocol / Endpoint / Auth` 分层**与 **Magpie 的 `Seat / Strategy / Cooldown / 缓存感知 Affinity / 双故障策略中间件` 路由平面**——同时严格复用 `@cherrystudio/provider-registry` 中的权威领域类型，确保零重复枚举、零类型漂移：

1. **零漂移类型复用原则（以 `@cherrystudio/provider-registry` 为唯一源）：**
   - **线协议词汇**直接复用 `@cherrystudio/provider-registry` 的 `ENDPOINT_TYPE` / `EndpointType`（`openai-chat-completions`、`openai-responses`、`anthropic-messages`、`google-generate-content`、`ollama-chat`、`openai-embeddings`、`openai-image-generation`、`jina-rerank`、`openai-text-to-speech`、`openai-audio-transcription`、`openai-video-generation` 等）。绝不另行定义平行的 `WireProtocolId` 枚举。
   - **数据模态、能力与请求控制**直接复用 `@cherrystudio/provider-registry` 的 `MODALITY` / `Modality`、`MODEL_CAPABILITY` / `ModelCapability`、`EndpointDialect`、`ProviderReasoningFormat`、`ReasoningFormatType`、`ReasoningControl`、`ReasoningEffort`、`ReasoningWireProfile`、`ServiceTierSelection`、`ServiceTierRequestControl`、`ServerTool`、`ImageGenerationMode` 与 `CanonicalParamKey`。绝不另行定义平行的 `Modality` 枚举。
   - **运行时操作类型与适配器 ID**完全通过 TypeScript 类型推断从权威 `const` 映射表派生（如 `type RuntimeOperationKind = keyof ModelRuntimeOperations`、`type BuiltinAdapterId = keyof typeof BUILTIN_ADAPTER_META`），不手工维护平行联合类型。
   - **线协议/Token 方言**直接由 `Exclude<ReasoningFormatType, 'none'>` 并按 `EndpointType` 确定性映射得到，消除 `src/main/ai/tokens/dialect.ts` 的手工副本。

2. **不可变纯数据路由（`ResolvedModelRoute`）：**
   - 由零 SDK 依赖子路径 `@cherrystudio/model-runtime/route` 中的 `resolveRoute(provider, model, intent)` 返回的纯数据值对象。
   - 携带 `endpointType: EndpointType`、`wireDialect`、`usesAnthropicMessages`、`adapterId`、`baseURL`、`path`、`wireModelId`、`providerOptionsKey`、`replayRouteId`、`conversationHeader`、`dialect: ResolvedEndpointDialect`、`compatibility`（如 `requireSignature`、`flattenText`、`developerRole`）以及 `capabilities`（`nativeFiles`、`media`、`toolResultMedia`、`serverTools`）。
   - 由于路由与模型都是不可变纯数据（而非有状态的 SDK 类实例），任何层——Renderer、Shared、Chat、Pi Durable、ApiGateway、OpenClaw、DeepSeekHarness 或 Mobile——都能零 SDK 依赖、零 I/O 成本地读取、比对或扩展它。

3. **路由平面（`RoutingPlan`、`Seat`、`RoutingStrategy`、`CooldownStore`、`AffinityStore`）：**
   - **Seat：** 统一建模单个路由候选，涵盖 API Key、OAuth/订阅账号或 Fallback/Auto 目标（`seatKey`、`provider`、`model`、`credentialRef`、`weight` 以及健康度/配额事实）。
   - **RoutingStrategy：** 纯排序函数 `(poolId: string, seats: readonly Seat[]) => number[]`，配合按需指标声明开关（`byUse`、`byFree`、`exact`）。策略绝不执行 I/O、切流或状态修改。
   - **CooldownStore：** 按 `seatKey` 记录限流（`429`）、过载/5xx、超时与额度耗尽（`402`/quota）的冷却窗口，在发包前自动绕过不健康候选。
   - **AffinityStore：** 区分轮内粘性（`withinTurn`，保障工具续传与加密推理块一致）与跨轮缓存粘性，结合厂商真实缓存冷掉窗口（如默认 5 分钟、Codex 与 DeepSeek KV Cache 1 小时、阈值 `cacheWorth >= 1024` tokens）。
   - **首内容前切流门控（Pre-First-Content Failover）：** 缓冲流帧直到收到首个真实内容片段（文本、可渲染推理、工具调用数据或非流式完整结果）；锁定前遇到可重试失败即静默切换下一个排序候选，并通过 `onTry` 隔离单次尝试的请求体改写。

4. **协议变换与线管线（`ProtocolTransform` + `FetchMiddleware`）：**
   - **ProtocolTransform（归属 `model-runtime`）：** 确定性顺序的纯协议归一化（`message`、`options`、`params`、`schema`、`replay`），加上线级 fetch 变换（`vendorBodyTransform`、`reasoningParamFallback`、`sseKeepaliveFilter`、`responsesSseNormalizer`、`requestBodyLimitGuard`、可选 `host.compressGzip`）以及线级重试（`402`、`developerRole`、`streamOptions`、`chatBody`、`autoToolChoice`、`outputTokenBudget`）。
   - **双故障策略扩展通道：** 普通请求中间件采用 fail-open 策略，提供 `onRequest`、单次尝试隔离的 `onTry`（改写当前候选请求体而不污染后续 fallback 候选）和 `filterCandidate`（跳过不适用候选且不触发冷却）。隐私脱敏接入独立的 `PrivacyMasker` 插槽，严格遵守显式 `fail-open`（标记 `degraded`）与 `fail-closed`（出站前硬阻断）语义。

5. **正交认证与传输（`AuthStrategy`、`RequestMeta`、`ModelRuntimeHost`）：**
   - `AuthStrategy` 负责注入认证头或签名（`apply({ method, url, body, headers })`），并声明 `needsBody?: boolean`，使普通 Bearer/Header 认证免缓冲请求体，而 HMAC（`cherryai`）与 AWS SigV4（`bedrock`）可安全读取序列化后的请求体。
   - 逐请求动态上下文（`route`、`longRunning`、`attemptIndex`、`traceContext`、`promptProgressSink`）通过 `RequestMeta` 沿分层 `FetchMiddleware`（`host.fetch`）传递，保持传输绑定无状态，彻底消除逐请求闭包击穿缓存以及 Desktop 的 6 个 `undici` 自定义 Provider 套壳。

```ts
import type {
  EndpointDialect,
  EndpointType,
  Modality,
  ProviderReasoningFormat,
  ReasoningFormatType,
  ServiceTierRequestControl
} from '@cherrystudio/provider-registry'

export type WireDialect = Exclude<ReasoningFormatType, 'none'>

export interface ResolvedModelRoute {
  readonly providerId: string
  readonly modelId: string
  readonly wireModelId: string
  readonly endpointType: EndpointType
  readonly wireDialect: WireDialect
  readonly usesAnthropicMessages: boolean
  readonly adapterId: BuiltinAdapterId | (string & {})
  readonly baseURL: string
  readonly endpointPath: string
  readonly providerOptionsKey: string
  readonly replayRouteId: string
  readonly conversationHeader?: string
  readonly dialect: Required<EndpointDialect>
  readonly reasoningFormat?: ProviderReasoningFormat
  readonly serviceTierControl?: ServiceTierRequestControl
  readonly modalities: { readonly input: readonly Modality[]; readonly output: readonly Modality[] }
}

export interface RoutingStrategy {
  readonly id: string
  readonly order: (poolId: string, seats: readonly Seat[]) => number[]
  readonly exact?: boolean
  readonly byUse?: boolean
  readonly byFree?: boolean
}

export interface AuthStrategy {
  readonly needsBody?: boolean
  apply(input: {
    readonly method: string
    readonly url: string
    readonly body?: string
    readonly headers: Headers
  }): Promise<Headers>
}

export interface RequestMeta {
  readonly route: ResolvedModelRoute
  readonly longRunning?: boolean
  readonly attemptIndex: number
  readonly traceContext?: unknown
}
```

## 所有权与边界

```text
Layer 0: @cherrystudio/provider-registry
  └── SSOT enums (ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, ...), presets, catalogs, dialect, reasoning wire

Layer 1: @cherrystudio/model-runtime (absorbs @cherrystudio/ai-sdk-provider; replaces @cherrystudio/ai-core runtime)
  ├── /types, /errors, /route    [Zero-SDK pure: no `ai`, no `@ai-sdk/*`, no Node/Electron/RN]
  │     └── resolveRoute(), gatewayChatRouting, usesAnthropicMessagesSdk, replayRouteId, wireDialect
  ├── /routing                   [Zero-SDK pure: Seat, RoutingStrategy, CooldownStore, AffinityStore, Failover]
  ├── /runtime                   [createModelRuntime(host), ProtocolTransform, wire fetch/retry, portable HTTP providers]
  └── /providers-cloud           [Optional lazy cloud pack: Bedrock, Google Vertex/Anthropic/MaaS, GitHub Copilot]

Layer 2: Host Adapter (src/main/ai/runtimeHost/ | Mobile RN Host)
  └── createDesktopModelRuntime(host):
        · AuthStrategy resolvers (ProviderService keys/Vault, OAuth Codex/GrokCLI/Copilot, AWS/GCP IAM, CherryCloud)
        · Host FetchMiddleware (Electron proxy/net.fetch, undici longRunning dispatcher, HTTP trace, zlib gzip, promptProgress)
        · Host-only transports (ComfyUI, LocalLLM, LocalEmbedding, Codex WebSocket, CherryCloud)
        · Host i18n error formatter & logger

Layer 3: App / Product Consumers (src/main/ai/*, apiGateway, piDurable, OpenClawService, DeepSeekHarness, VoiceSessionService)
  └── Consume ONLY `desktopModelRuntime.resolveRoute(...)` and modality execution APIs; zero routing logic or `@ai-sdk/*` imports
```

- **`@cherrystudio/provider-registry`** 拥有全部权威协议/模态/能力/推理/服务档位枚举以及声明式 Provider 与模型目录。
- **`@cherrystudio/model-runtime`** 拥有 100% 的模型路由、网关按模型路由、URL/端点格式化、Provider 选项与参数变换、协议兼容中间件、线级 fetch/retry 变换、冷却/粘性/切流执行、便携模型列表拉取，以及全部标准 HTTP/云端 Provider 加载器（含原 `@cherrystudio/ai-sdk-provider`）。
- **`packages/aiCore`** 在活跃调用方迁移完成后彻底下线：其一行转发改为直连 `@cherrystudio/model-runtime`，极少数仍在复用的纯工具（`computeHeadTailExcerpt`、`ContextPrompts` 等）迁回对应 `src/main/ai/` 归属模块，旧 AI SDK 的 `createAgent` 与 `core/context/` 随 AI SDK Agent 层一并移除。
- **`src/main/`** 仅拥有宿主能力（凭据/Vault/OAuth/IAM、Electron/Node 网络与 `undici`、原生 `sharp`/`zlib`、SQLite 持久化、本地推理进程、ComfyUI、CherryCloud 权益校验、隐私脱敏检测器与审计、MCP/KB/工具执行以及 UI/IPC 编排）。
- **`src/shared/` 与 `src/renderer/`** 仅允许引用 `@cherrystudio/provider-registry` 以及 `@cherrystudio/model-runtime` 的零 SDK 子路径（`/types`、`/errors`、`/route`、`/routing`）。

## 不变式

- **`src/main/` 零模型路由逻辑（`no-main-routing`）：** `src/main/` 下除持久化层外的任何文件不得直接 import 具体 `@ai-sdk/*` 厂商包，也不得基于 `adapterFamily`、`endpointConfigs` 或厂商 URL 模式分支选择协议或端点。所有调用方（`AiService`、`PiDurable`、`ApiGateway`、`OpenClawService`、`DeepSeekHarness`、`imageGenerationJobHandler`、`tokens`）一律通过 `resolveRoute()` 获取协议、URL、方言与 optionsKey 决策。
- **共享与路由子路径零 SDK 纯净（`zero-sdk-subpaths`）：** `@cherrystudio/model-runtime/{types,errors,route,routing}` 的源码与构建产物必须保持零 `ai`、零 `@ai-sdk/*`、零 Node 内置模块、零 Electron、零 React Native 运行时依赖。
- **类型单一来源（`registry-type-ssot`）：** `EndpointType`、`Modality`、`ModelCapability`、`EndpointDialect`、`ReasoningFormatType`、`ServiceTierSelection` 与 `CanonicalParamKey` 全部直接复用自 `@cherrystudio/provider-registry`（禁止重复声明）；操作种类与适配器 ID 由权威 `const` 映射表做类型推断派生。
- **协议判定单一实现（`single-protocol-predicate`）：** `usesAnthropicMessagesSdk`、`resolveGatewayChatRoute`（保留 `.toLowerCase()` 大小写无关匹配与 `Object.hasOwn`）以及 `resolveEndpointTokenDialect` 在 `@cherrystudio/model-runtime/route` 中仅保留唯一实现。
- **首内容锁定与尝试隔离（`pre-first-content-lock`）：** 任一候选一旦输出首个非空内容片段（文本、可渲染推理、工具调用或完整非流式响应），本次尝试即锁定，后续流错误绝不再切换候选。单次尝试改写（`onTry`）与线级重试绝不污染后续候选看到的共享请求载荷。
- **隐私脱敏 fail-closed 强保证（`masker-fail-closed`）：** 当宿主提供的 `PrivacyMasker` 配置为 `fail-closed` 时，任何脱敏异常或超时必须在网络发送前中止执行，且禁止重试或候选切流绕过脱敏。
- **无状态路由/模型执行（`no-closure-cache-bust`）：** 逐请求 `fetch` 元数据（`traceContext`、`longRunning`、`promptProgressSink`、`abortSignal`）统一经由 `RequestMeta` / `FetchMiddleware` 传递，不再把新建 `fetch` 闭包写入 Provider 缓存键。
- **单一依赖版本目录（`catalog-version-lock`）：** 根 `package.json` 与 `packages/model-runtime/package.json` 中的全部 `@ai-sdk/*`、`ai` 与 `zod` 版本统一通过 pnpm `catalog:` 锁定，确保仓库 patch（如 `@ai-sdk/anthropic`）一致生效。

## 生命周期、故障与恢复

| 事件 | 必须达成的结果 |
| --- | --- |
| 单模型请求到达（Chat、Pi、Gateway 或 Mobile） | `resolveRoute(provider, model, intent)` 纯函数产出 `ResolvedModelRoute`；`ModelRuntime` 执行 `ProtocolTransform`，通过 `host.resolveAuth` 获取 `AuthStrategy`，经分层 `FetchMiddleware` 调用协议执行器并输出标准化事件流。 |
| 候选在首个内容片段前返回 `429` / `5xx` / 超时 / `402` | `PreFirstByteFailover` 在 `CooldownStore` 中标记该候选冷却（尊重 `Retry-After` / `Retry-After-Ms` 或分级退避），保持调用方流洁净，并使用全新 `onTry` 载荷与独立 `AuthStrategy` 尝试下一个策略排序候选。 |
| 候选在首个内容片段发出后发生错误 | 当前尝试已锁定；错误直接透传给调用方并保留已有部分内容，绝不跨候选重放或重复计费。 |
| 工具续传到达时原候选正在冷却 | `AffinityStore`（`withinTurn: true`）校验目标路由是否要求绑定 Provider 状态（`replayRouteId`）；若绑定且不可用，抛出 `ToolContinuationRouteError`，绝不在不兼容路由上静默破坏工具/推理状态。 |
| 长耗时生图请求（`dashscope`、`modelscope`、`ppio`、`tokenhub`、`ollama`、`dmxapi`） | `model-runtime` 标记 `RequestMeta.longRunning = true`；Desktop `host.fetch` 自动路由至 `undici` 长超时 `Agent` dispatcher，后台任务队列与直接 `generateImage` 调用行为完全一致。 |
| Desktop `PrivacyMasker` 在 `transformParams` / 出站阶段失败 | `fail-open` 模式下按策略记录 `degraded` 审计并放行；`fail-closed` 模式下立即抛出 `RedactionBlockedError` 并中止全部线级重试与候选切流。 |
| 计费型一次性调用（生图/视频/语音）发生网络错误 | 重试策略先通过 `isUnexecuted(error)`（`ECONNREFUSED`、`ENOTFOUND`、`EAI_AGAIN`）确认未发往上游才自动重试，防止重复扣费；传输中途失败直接向上报错。 |
| 外部智能体（`OpenClaw`、`DeepSeekHarness`、`PiDurable`）调用 `resolveRoute()` | 直接获取归一化后的 `baseURL`、`endpointType`、`wireDialect` 与 `wireModelId`，不再读取旧 `provider.type`、`apiHost` 或手写 URL 拼接。 |

## 可证伪假设与重审条件

- **假设 1：** 在 `model-runtime` 内部把 `@ai-sdk/*` 封装在 `ProtocolAdapter` 接缝之后，同时对外暴露干净的 `ResolvedModelRoute` + `ProtocolTransform` + `ModelRuntime` 契约，可以在不承担一次性重写全部线协议解析器风险的前提下，立刻达成 100% 路由与边界解耦。*重审条件：* 若上游 `@ai-sdk/*` 破坏性变更或 patch 维护成本高于自研 4 大核心对话协议（`openai-chat-completions`、`openai-responses`、`anthropic-messages`、`google-generate-content`）的原生 `Protocol` 实现，则在保持调用方零改动的前提下按协议逐个替换。
- **假设 2：** 将重型企业云 SDK（`bedrock`、`google-vertex`、`github-copilot`）拆分至 `@cherrystudio/model-runtime/providers-cloud`，同时将其声明式路由元数据保留在 `/route`，能够保证 React Native / Hermes 产物轻量且零 Node 依赖。*重审条件：* 若移动端需要在端侧直连 Bedrock SigV4 或 Vertex IAM。
- **假设 3：** 彻底退役 `packages/aiCore` 并将少数仍在使用的非 Agent 辅助函数（`computeHeadTailExcerpt`、`ContextPrompts`）迁回 `src/main/ai/` 不会造成外部破坏，因为没有外部包消费 `@cherrystudio/ai-core`。*重审条件：* 若未来跨端客户端需要共享独立的上下文压缩库。
- **假设 4：** 在 `pnpm lint` 与 `check:boundaries` 中强制执行 `src/main/` 禁止直引 `@ai-sdk/*` 与子路径隔离，比静态文件清单 `migration-manifest.json` 更能有效阻止路由回流。*重审条件：* 若出现不引入 `@ai-sdk/*` 却在 `src/main/ai/` 之外新增路由分支的情况，则追加 lint 规则限制 `ProviderService` / `ProviderRegistryService` 之外直接读取 `adapterFamily`。

## 考虑过的替代方案

- **在现有 `migration-manifest.json` 模式下逐条补丁止血：** 放弃。`main` 仍握着 812 行 `config.ts` 分发器、13 个云端扩展、22 个混排中间件与 5 处野路由，仅修平 35 条 manifest 报错无法让移动端复用路由，且下一个业务 PR 就会继续漂移。
- **一次性彻底删除全部 `@ai-sdk/*` 并自研所有协议解析（完全照搬 `@opencode/ai`）：** 放弃作为首期方案。Cherry Studio 在 30+ 个 Provider 上积累了大量厂商 quirk、aimock 回归测试与多模态适配；先立住 `Protocol` / `ModelRuntime` 边界，后续再按协议平滑替换风险最低。
- **引入 `Effect.ts` 作为 `@cherrystudio/model-runtime` 底座（照搬 `@opencode/ai`）：** 放弃。Cherry Studio 的 Desktop、Renderer 与 Mobile 全栈基于普通 TypeScript（`Promise`、`AsyncIterable`、`AbortSignal`、Zod），引入 `Effect` 会带来割裂的编程范式与额外包体积。
- **让所有进程内 Desktop/Mobile 调用都走本地 HTTP loopback 网关（完全照搬 Magpie）：** 放弃用于进程内调用方。Desktop Chat、Pi Durable 与 Mobile RN 进程内直调 `ModelRuntime` 可避免本地端口管理与 HTTP 反复序列化；`ApiGatewayService` 仅作为服务外部 CLI/局域网智能体的薄 HTTP 编解码外壳。
- **保留 `@cherrystudio/ai-core` 专门做 context engine 包：** 放弃。AI SDK Agent 层已在退场，为少数遗留辅助函数保留整个 workspace 包只会增加依赖与构建负担，且没有跨端消费方。

## 提案

在本 Spec PR 之上使用 `gh-stack` 分四个堆叠实现层落地：

1. **Layer 1 — 零 SDK 路由单一源、类型复用与依赖统一（`AC1`、`AC2`、`AC3`）：**
   - 新增零 `ai`/`@ai-sdk/*` 依赖的 `@cherrystudio/model-runtime/route`，直接复用 `@cherrystudio/provider-registry` 的 `EndpointType`、`Modality`、`EndpointDialect`、`ReasoningFormatType`、`ServiceTierRequestControl`，并从覆盖全部核心/自定义/云端适配器的声明式元数据表类型推断 `BuiltinAdapterId`。
   - 将 `resolveRoute()`、`gatewayChatRouting`（恢复 `.toLowerCase()` 与 `Object.hasOwn`，并将 `src/shared/data/presets/gatewayChatRouting.ts` 改为纯 re-export）、`usesAnthropicMessagesSdk`（补齐 `dmxapi` 与 `newapi`）以及 `resolveEndpointTokenDialect` 收口到 `@cherrystudio/model-runtime/route`。
   - 通过 pnpm `catalog:` 对齐 `@ai-sdk/*`、`ai` 与 `zod` 版本；将 `@cherrystudio/ai-sdk-provider` 合并进 `@cherrystudio/model-runtime`；下沉 `src/main/ai/` 中已漂移的线级与重试模块（`dashscopeResponsesCallIds`、`conversationHeader`、`deepseekOutputBudget`、`openRouterReasoning`、`lmstudio/protocol`、`flattenTextContent`、`reasoningParamFallback`、`responsesSseNormalizer`、`sseKeepaliveFilter`、`requestBodyLimitGuard`、`chatAutoToolChoiceRetry`、`chatBodyRetry` 以及 `messageCapabilities` 新增逻辑）。
2. **Layer 2 — 路由平面、`ProtocolTransform` 与 `createModelRuntime(host)`（`AC4`、`AC5`、`AC6`）：**
   - 新增 `@cherrystudio/model-runtime/routing`，实现 `Seat`、`RoutingStrategy`、`CooldownStore`、缓存感知 `AffinityStore`、`PreFirstByteFailover` 及尝试隔离钩子 `onTry` / `filterCandidate`。
   - 实现 `ProtocolTransform`（以固化内部顺序吸收全部 22 个协议中间件）、独立 `PrivacyMasker` 插槽（`fail-open` / `fail-closed`）、`AuthStrategy`、分层 `FetchMiddleware` + `RequestMeta`（`longRunning`、`traceContext`、`attemptIndex`）以及 `createModelRuntime(host)`。
   - 将 13 个便携/云端 Provider 扩展移入 `@cherrystudio/model-runtime/runtime` 与 `@cherrystudio/model-runtime/providers-cloud`，移除破坏缓存的闭包封装模式，并通过 `host.fetch`（`RequestMeta.longRunning`）与 `host.formatError` 替代全部 Desktop 自定义 Provider 套壳。
3. **Layer 3 — Desktop 宿主收敛与清空 `main` 侧路由（`AC7`、`AC8`）：**
   - 用约 150 行的薄宿主适配器 `createDesktopModelRuntime()` 及 6 个真正桌面专属扩展（`comfyui`、`local-llm`、`local-embedding`、`codex`、`grok-cli`、`cherry-cloud`），替换 `src/main/ai/provider/config.ts`、`endpoint.ts`、`factory.ts`、`sdkConfig.ts`、22 个协议 feature 壳、8 个协议 retry 壳及 20+ 个自定义 Provider 壳。
   - 将 `AiService`、`PiDurable`（`gatewayModelBinding.ts`）、`ApiGatewayService`（`routedGateway.ts`）、`OpenClawService`、`DeepSeekHarness`、`tokens/dialect.ts` 与 `imageGenerationJobHandler.ts` 全部切换至 `desktopModelRuntime.resolveRoute()` 与统一 `RoutingPlan` / `ModelRuntime` 接口。
4. **Layer 4 — 彻底退役 `packages/aiCore`、架构护栏上锁与 Spec 转正（`AC9`、`AC10`）：**
   - 将剩余 `@cherrystudio/ai-core` 引用（`voice/localAdapters`、`billingHook`、`AiService` 等）切换至 `@cherrystudio/model-runtime`，把保留的纯工具（`computeHeadTailExcerpt`、`ContextPrompts`）迁入 `src/main/ai/`，删除 `packages/aiCore/` 与 `packages/ai-sdk-provider/`。
   - 用强制执行的 `check:boundaries`（便携性 + 零 SDK 子路径隔离）和 Oxlint `src/main/` 禁引 `@ai-sdk/*` 规则取代 `migration-manifest.json`，跑通受影响验证并将本 Spec 迁移至 `implemented/`。

## 兼容性与迁移

- **零 SQLite 与偏好设置 Schema 变更：** 已持久化的 Provider/模型数据行、`endpointConfigs`、`defaultChatEndpoint`、`UniqueModelId` 与消息回放元数据保持 100% 向后兼容。
- **零外部接口破坏：** 既有渲染进程 IPC 契约、DataApi 接口以及统一网关 HTTP 协议（`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/...`）线行为保持一致；修复 `usesAnthropicMessagesSdk`（`dmxapi`/`newapi`）、`gatewayChatRouting`（大小写无关）与 `undici` 长超时路由仅恢复预期行为。
- **堆叠演进期间平滑共存：** Layer 1–2 保持现有 `src/main/ai/provider/config.ts` 与 `@cherrystudio/ai-core` 过渡层可用，直至 Layer 3 完成全部调用方切换、Layer 4 删除退役包，保证每一层 PR 均可独立编译并通过测试。

## 验收标准

- AC1 — `@cherrystudio/model-runtime/route` 无需 Desktop `appProviderIds` 即可为全部内置核心、自定义与云端 Provider 解析 `ResolvedModelRoute`（含 `EndpointType`、`WireDialect`、`usesAnthropicMessages`、`adapterId`、`baseURL`、`wireModelId`、`providerOptionsKey`、`replayRouteId` 与 `dialect`），并直接复用 `@cherrystudio/provider-registry` 枚举且零重复协议/模态联合类型（verification: unit）
- AC2 — `@cherrystudio/model-runtime/{types,errors,route,routing}` 的源码与构建产物通过 `check:boundaries`，满足零 Node/Electron/RN 违规且零 `ai` 或 `@ai-sdk/*` 运行时依赖（verification: unit）
- AC3 — `gatewayChatRouting`（大小写无关匹配 + `Object.hasOwn`）与 `usesAnthropicMessagesSdk`（覆盖 `anthropic`、`azure-anthropic`、`google-vertex-anthropic`、`aihubmix`、`dmxapi`、`cherryin`、`newapi`）在 `@cherrystudio/model-runtime/route` 中保持唯一实现，且 pnpm `catalog:` 对齐根包与 `model-runtime` 全部 `@ai-sdk/*`、`ai`、`zod` 版本（verification: unit）
- AC4 — `@cherrystudio/model-runtime/routing` 支持按纯 `RoutingStrategy` 排序执行 `RoutingPlan`，在 `429`/`5xx`/`402`/超时时更新 `CooldownStore`，支持缓存感知 `AffinityStore`（`withinTurn` + 厂商 TTL）、`PreFirstByteFailover` 首内容锁定以及隔离的 `onTry` / `filterCandidate` 尝试钩子（verification: unit）
- AC5 — `createModelRuntime(host)` 完整执行 `ProtocolTransform`（固化顺序协议中间件、线级 fetch 变换与线级重试）、尊重 `needsBody` 的 `AuthStrategy`、独立的 `PrivacyMasker`（`fail-open` 降级与 `fail-closed` 在重试/切流前硬阻断）以及带 `RequestMeta` 的分层 `FetchMiddleware`（`longRunning` 统一路由到 Desktop `undici` dispatcher，覆盖生图任务与直接 `generateImage`），且消除逐请求闭包导致的缓存击穿（verification: unit）
- AC6 — 全部 13 个便携/云端 Provider 扩展（`perplexity`、`mistral`、`open-responses`、`huggingface`、`cerebras`、`groq`、`togetherai`、`doubao`、`voyage`、`bedrock`、`google-vertex*`、`github-copilot`）与原 `@cherrystudio/ai-sdk-provider`（`cherryin`、rerank）归入 `@cherrystudio/model-runtime`（`runtime` / `providers-cloud`）并通过 Provider/aimock 回归测试（verification: unit）
- AC7 — 删除 `src/main/ai/provider/config.ts`、`endpoint.ts`、`factory.ts`、`sdkConfig.ts`、22 个协议 feature 壳、8 个协议 retry 壳与 6 个自定义 Provider `undici`/i18n 壳，统一替换为 `createDesktopModelRuntime()`，`src/main/` 仅保留宿主认证/传输与 6 个桌面专属扩展（`comfyui`、`local-llm`、`local-embedding`、`codex`、`grok-cli`、`cherry-cloud`）（verification: unit）
- AC8 — `AiService`、`PiDurable`（`gatewayModelBinding.ts`）、`ApiGatewayService`（`routedGateway.ts`）、`OpenClawService`、`DeepSeekHarness`、`tokens/dialect.ts` 与 `imageGenerationJobHandler.ts` 全部消费 `resolveRoute()` 与 `ModelRuntime`，零手写 Provider/端点路由分支，完整保持 Chat、Pi Durable、Gateway、Cloud Auto 与 Codex WebSocket 端到端行为（verification: unit）
- AC9 — 从 workspace 中删除 `packages/aiCore/` 与 `packages/ai-sdk-provider/`，且 `src/` 与 `packages/` 中零残留 `@cherrystudio/ai-core` 或 `@cherrystudio/ai-sdk-provider` 引用（verification: unit）
- AC10 — Oxlint 与 `check:boundaries` 在 CI 中强制执行 `src/main/` 禁止直引 `@ai-sdk/*` 厂商包与零 SDK 子路径纯净规则并取代 `migration-manifest.json`，同时更新仓库文档（`docs/dev/references/ai/`、`packages/model-runtime/README.md`）并通过 `pnpm docs:check`（verification: docs gate）

## 风险

- **将 22 个协议中间件收拢进 `ProtocolTransform` 时的隐式顺序回归：** 既有中间件存在严格先后依赖（如 `contextBuild` -> `privacyRedaction` -> `anthropicCache` -> `bedrockAnthropicCache`/`gatewayAnthropicCache` -> `flattenTextContent` -> `toolSchemaCompatibility`）。缓解措施：明确定义 `preWire` / `wire` / `postWire` 槽位，并在移除旧封装前跑通全部既有 aimock 边界与回放回归测试。
- **云端 SDK 迁入 `model-runtime` 引发 React Native / Hermes 打包回归：** 企业云 SDK（`@ai-sdk/amazon-bedrock`、`@ai-sdk/google-vertex/edge`）可能带有近似 Node 的传递依赖。缓解措施：将其隔离在 `@cherrystudio/model-runtime/providers-cloud` 中，并对所有便携子路径保持严格 `check:boundaries` 门禁。
- **多层迁移期间与 `dev` 活跃开发冲突：** 过早删除 `packages/aiCore` 或 `config.ts` 会造成大面积合并冲突。缓解措施：Layer 1–2 先增量建设，Layer 3 统一替换调用方，Layer 4 在全量测试与类型检查通过后再删除退役包。
- **过于激进的冷却导致瞬时客户端错误误伤健康候选：** 若把 `400` 参数错误或用户主动取消计入冷却，会误杀可用模型。缓解措施：仅对 `429`、`5xx`、传输超时和确认的 `402`/配额耗尽写入 `CooldownStore`；对 `400`/`401`/`403` 客户端错误、`AbortError` 以及 `filterCandidate` 跳过永不触发冷却。

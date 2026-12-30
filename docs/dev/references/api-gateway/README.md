---
description: Unified Gateway domain contract — ownership, dialect model, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/features/apiGateway
  - src/main/ai/runtime/agentApiGateway.ts
  - src/main/services/PdfTranslationService.ts
  - src/renderer/components/ApiGatewayPanel.tsx
  - src/renderer/pages/apiGateway
  - src/renderer/routes/app/api-gateway.tsx
  - src/renderer/hooks/useApiGateway.ts
  - src/renderer/pages/settings/ToolSettings/ApiGatewaySettings
  - src/renderer/components/DeviceConnectionsPanel
  - src/renderer/routes/settings/device-connections.tsx
  - src/renderer/pages/phoneRemote
  - src/renderer/routes/app/phone-remote.tsx
  - packages/remote-protocol
  - src/main/services/remoteAccess
---

# Unified Gateway Reference

English | [中文](README.zh.md)

The **Unified Gateway** exposes Cherry Studio's configured providers, models, knowledge bases, and MCP servers through a local/LAN HTTP server and an in-process native object transport speaking OpenAI Chat, OpenAI Responses, Anthropic Messages, Gemini, Cherry REST, and Streamable HTTP MCP protocols.

## Ownership & ACL

- **Lifecycle & listeners (`@ref src/main/features/apiGateway/ApiGatewayService.ts#ApiGatewayService`)**: Sole authority for public loopback/LAN listeners (`127.0.0.1` / `::1`, or `0.0.0.0` / `::`), internal ephemeral loopback listener (for Claude Code and PDF translation), running-state reconciliation (`createLatestReconciler`), and in-memory scoped credentials.
- **Generation execution (`@ref src/main/features/apiGateway/proxyStream.ts#processMessage`)**: Translates inbound wire dialects to AI SDK messages/tools/overrides, dispatches one non-persisting `AiStreamManager.streamPrompt` call (`contextOwner: 'caller'`), and adapts `UIMessageChunk` output back to the caller's dialect.
- **In-process object transport (`src/main/features/apiGateway/objectStream.ts`)**: Used by Pi and Pi Durable to call the identical conversion and execution path with a typed trusted context instead of synthetic HTTP bearer headers.
- **State split across data layers**: Persistent configuration lives in Preferences (`feature.api_gateway.*`); live running state and bound endpoint live in Shared Cache (`feature.api_gateway.running`, `feature.api_gateway.lan_running`, `feature.api_gateway.endpoint`); paired devices live in SQLite via `ApiGatewayPairedDeviceService` (DataApi); imperative controls use IpcApi (`api_gateway.*`).
- **Naming boundary**: React components and the lifecycle service use `apiGateway`; IpcApi routes use `api_gateway.*`; Preference and Shared Cache keys use `feature.api_gateway.*`.

## Domain model

All generation endpoints map symmetrically across four closed wire dialects enforced at compile time (`@ref src/main/features/apiGateway/adapters/interfaces.ts#InputFormat`, `@ref src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat`):

```ts type-equiv from="src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat"
type GatewayOutputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'
```

```ts type-equiv from="src/main/features/apiGateway/adapters/interfaces.ts#InputFormat"
type GatewayInputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'
```

- **Request addressing**: Model bodies use `"<providerSegment>:<modelId>"` (split on the first `:`). The provider segment is either the provider's raw id or its human-readable gateway slug: stable registry ids verbatim (`openai`, `anthropic`), and the slugified provider name plus the reserved `~` separator and the owner's full id for manually added (UUID) providers (e.g. `work-provider~fae1d7524c88412092424968c74847b2:model` instead of the opaque UUID form). Slugification keeps Unicode letters/numbers, so a Chinese provider name stays readable (`本地工作室~<id>:model`) rather than collapsing to a generic `provider~<id>:model`. `~` is reserved - provider creation rejects ids containing it - so a later provider can never claim an advertised readable slug as its raw id, and a slug never moves when providers are added or disabled. Allocation is case-sensitive and raw ids are senior to generated slugs — a generated slug that would collide with a restored raw id is suffixed instead of stealing that address, and raw seniority is unconditional: a restored raw id keeps its exact segment in every snapshot, including after the suffix owner's rename, so its address never changes owner on rename. A readable segment resolves only while a provider currently allocates it. When a rename frees a segment, it stops resolving and the request fails instead of guessing an owner from the segment's full-id suffix: the current provider population cannot distinguish a pre-rename readable address from a deleted restored provider's own raw address (including a collision-suffixed variant whose base claimant survives), so suffix guessing could silently switch endpoints. Deleting a claimant likewise matters only through allocation afterwards, and that consequence is confined to restored pre-validation databases: a deleted claimant's saved address fails closed while its segment remains unallocated, but deletion can free a base (`work~<id>`) or suffixed (`work~<id>-2`) segment that is a surviving UUID provider's next allocation candidate, which then allocates it immediately (the deleted claimant's saved address routes to that owner and the owner's previously advertised variant stops resolving). Creation rejects `~` in new provider ids, so this cannot arise through ordinary creation. Clients then re-copy the current catalog address, or use the legacy `providerId:apiModelId` address, which remains routable as an alias and is rename-invariant, so existing clients keep working; long-lived internal DeepSeek Harness sessions address models in this legacy raw-id form (matching their patch catalog) rather than the readable slug, so a rename cannot strand a running session. Generated provider slugs never contain `:` or `@` (stable registry ids pass through verbatim; native model ids keep their own punctuation after the first `:`), and the machine hostname never appears in the id. Virtual `cherryai-subscription:auto` is routed exclusively for authenticated internal Agent sessions via `src/main/services/cherryCloud/auto`.
- **Two-regime streaming commitment**: Before the first semantic chunk (or clean completion), failures return provider HTTP 4xx/5xx (with extracted 2xx normalized to 502 and idle timeout/interruption mapped to 504); after HTTP 200 commitment, errors emit a per-dialect terminal SSE error frame and never transparently retry.
- **Usage metadata**: `@ref src/main/features/apiGateway/adapters/interfaces.ts#GatewayUsageMetadata` carries AI SDK v6 nested `stats` (`inputTokens`, `outputTokens`, `totalTokens`, `inputTokenDetails`, `outputTokenDetails`).

## Invariants

- `INV-API-GATEWAY-01` — Generation requests run on `AiStreamManager` as equal, non-persisting `promptStreamLifecycle` subscribers without topic status broadcasts or DB message persistence. (Enforced by: `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`)
- `INV-API-GATEWAY-02` — Gateway requests set `contextOwner: 'caller'`, preventing Cherry's context-build truncation or in-loop compaction from mutating caller-owned history. (Enforced by: `src/main/features/apiGateway/__tests__/proxyStream.parse.test.ts`)
- `INV-API-GATEWAY-03` — Gateway generation uses single-step SDK `streamText` / `generateText` without `ToolLoopAgent`, local client-tool execution, or transparent post-commitment retries. (Enforced by: `src/main/features/apiGateway/__tests__/toolInputRecovery.test.ts`, `src/main/features/apiGateway/__tests__/autoRouting.test.ts`)
- `INV-API-GATEWAY-04` — Main owns live running state in Shared Cache (`feature.api_gateway.running`); the renderer mirrors it reactively and never mutates or pulls status over ad-hoc IPC. (Enforced by: `src/main/features/apiGateway/__tests__/ApiGatewayService.test.ts`)
- `INV-API-GATEWAY-05` — Inbound and outbound generation dialects and error envelopes are strictly determined by route path, and error paths normalize extracted 2xx provider statuses to HTTP 502. (Enforced by: `src/main/features/apiGateway/__tests__/errors.http.test.ts`)
- `INV-API-GATEWAY-06` — Public non-loopback model requests and loopback MCP/knowledge endpoints require timing-safe API key verification against `feature.api_gateway.api_key`, while internal credentials are rejected by the public listener. (Enforced by: `src/main/features/apiGateway/__tests__/lanGuard.test.ts`)
- `INV-API-GATEWAY-07` — Internal ephemeral loopback startup retries OS-refused `EACCES` binds at most twice within a shared 3-attempt budget across concurrent callers, releasing failed listeners before retrying. (Enforced by: `src/main/features/apiGateway/__tests__/ApiGatewayService.test.ts`, `src/main/features/apiGateway/__tests__/server.test.ts`)
- `INV-API-GATEWAY-08` — Remote paired-device grants (`configuration`, `agent`) are domain-scoped over encrypted Noise WebSockets and never act as fallback credentials for ordinary `/v1` or `/v1beta` HTTP routes. (Enforced by: `src/main/features/apiGateway/__tests__/lanLifecycle.integration.test.ts`)
- `INV-API-GATEWAY-09` — Authenticated Claude Code continuation requests resolve pending tool continuations onto their pinned original route and preserve replay checkpoints without leaking credentials. (Enforced by: `src/main/features/apiGateway/__tests__/agentContinuation.test.ts`)

## Deprecated & Anti-patterns

- **Retired `csaas` alias**: Removed from routes, preferences, and components; use `apiGateway` / `api_gateway.*` / `feature.api_gateway.*`.
- **No status/config pull IPC**: Never add IPC handlers to query gateway running state or config; read Shared Cache (`useSharedCacheValue`) and Preferences (`useApiGateway`).
- **No flat v1 usage fields**: Never read `promptTokens` / `completionTokens` / `thoughtsTokens` on `GatewayUsageMetadata`; see [Gateway Dialect Guidelines](../../guidelines/api-gateway-dialects.md).
- **No client-tool execution or empty-arg substitution**: Never execute client tools or replace malformed tool arguments with `{}` inside the gateway.
- **No per-feature `connection.hello.*Version` flags**: Never add flat `connection.hello.*Version` or boolean capability keys for additive remote RPC methods, optional DTO fields, or opt-in subscriptions; rely on response-field presence and JSON-RPC `METHOD_NOT_FOUND`, reserving hello negotiation strictly for wire-framing or existing-channel semantic changes.

## Documentation map

| Document | Scope |
| --- | --- |
| [Protocol, Lifecycle, and Error Handling](./protocol-and-lifecycle.md) | Operator controls, full file tree, HTTP route tables, LAN & internal listeners, generation flow, streaming commitment, Cherry Cloud Auto, auth, and dialect error envelopes |
| [Remote Connectivity Design](./remote-connectivity.md) | Identity-based discovery, address-change recovery, VPN endpoints, Noise/JSON-RPC baseline, and relay ownership |
| [Remote Agent Access](./remote-agent-access.md) | Remote mobile WebSocket agent surface, device authorization, incremental delivery, and reverse-tunnel relay |
| [Gateway Dialect Guidelines](../../guidelines/api-gateway-dialects.md) | Compile-time `ts bad` anti-patterns for `InputFormat` / `OutputFormat` and v6 `GatewayUsageMetadata` |
| [AI Reference](../ai/README.md) | `AiStreamManager`, `streamPrompt`, `UIMessageChunk`, `CallOverrides`, and listeners |
| [Service Lifecycle](../lifecycle/README.md) | `BaseService`, `Activatable`, `@ServicePhase`, and `serviceRegistry.ts` |
| [Data Layer](../data/README.md) | Preferences (`feature.api_gateway.*`), Shared Cache, and paired-device DataApi records |

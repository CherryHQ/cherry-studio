# Agent Note: Provider default chat endpoint outranks model order; OpenAI-only relays override native endpoints

Status: implemented

English | [中文](2026-12-13-provider-default-endpoint-routing.zh.md)

## Problem

A relay station sets its default URL to OpenAI format, but Gemini and Claude models under the same provider still use the Gemini/Anthropic URLs from the preset instead of the edited default (#25759). The same routing decision is tracked in #19688: preset models ignore the provider's persisted `defaultChatEndpoint` even when the model supports it. #19286 implements the supported-default half; the residual scope is an edited default that applies to formats the model does not declare.

## Decision

Shared canonical chat precedence in `src/shared/utils/provider.ts` (`resolveCanonicalChatEndpoint`, `shouldUseRelayDefault`), reused by main chat routing (`src/main/ai/provider/endpoint.ts`), CLI resolvers (`src/shared/cliConfig/resolvers.ts`), web-search gating, `WebSearchButton`, OpenClaw sync, and DeepSeek Harness:

1. Supported provider default wins when the model declares it and the provider configures a base URL for it.
2. OpenAI-only relay override wins when the provider is user-manageable (custom-created or duplicated from a preset) or a known single-host relay family, the default is an OpenAI endpoint with an OpenAI-compatible adapter (missing adapter counts), and the model's native `anthropic-messages`/`google-generate-content` endpoint is itself configured. Two preservation guards bound the override: it only applies to native-only models (a model also declaring an OpenAI endpoint already has a well-defined route), and never when the default and native configs share an origin — the provider's per-protocol routes are already established on one host (a Poe provider duplicated for a second account), which also keeps a Pi-elected Anthropic transport sticky after gateway materialization instead of collapsing it onto the Responses default.
3. Otherwise the model's first endpoint wins; `getBaseUrl` still falls back to the default host when that endpoint has no base URL, which preserves multi-protocol `newapi`/`cherryin` routing.
4. Gateway-routed hosts (`aihubmix`/`dmxapi`) keep per-model routing: explicit model hint wins, otherwise the model-id route wins over the default fallback.
5. Non-chat models never take a chat default.

## Alternatives considered

- Always force the default for every provider. Breaks canonical native multi-protocol providers (Minimax keeps Anthropic on Anthropic) and multi-protocol `newapi`/`cherryin` hosts, confirmed by `config.test.ts` NewAPI cases.
- Copy the edited default `baseUrl` into every `endpointConfigs` entry in settings UX. Leaves already-broken rows unfixed and lets chat requests, compatibility checks, and exported CLI configs disagree on the protocol.
- Per-model endpoint preference UI (#17944 / PR #17383). Still required as the separate per-model control; this fix only makes the existing provider-level default effective.

## Consequences

- Duplicated/custom relays with stale native URLs now route every chat model through the edited OpenAI default; chat, compatibility, web search, and exported configs agree. Models that also declare an OpenAI endpoint, and providers whose per-protocol routes share the default origin, keep their native route.
- Residual ambiguity: a custom provider with deliberately distinct Chat and Anthropic hosts is indistinguishable in row data from a retargeted duplicate whose native URL is a stale preset leftover, so the override still elects the default there (the #25759 behavior). OpenClaw direct sync derives its API type/base URL from the same elected endpoint, so the serialized pair cannot disagree.
- Canonical native providers, gateway per-model routing, and multi-protocol relays keep their previous protocol; unconfigured secondaries still fall back to the default host with the model protocol.
- CherryIN's Chat transport is OpenAI-compatible and its serializer discards provider-defined tools, so native web-search/url-context eligibility is withheld on that endpoint (routing falls back to client tools) and no CherryIN web-search plugin config is emitted there; its Anthropic/Google/Responses transports still deliver provider tools.
- DeepSeek-style models declaring both Responses and Chat Completions now resolve to the configured default instead of declaration order (intended #19688 behavior change).

## Verification

- Regression — `pnpm vitest run --project main src/main/ai/provider/__tests__/endpoint.test.ts` (101 passed). Covers supported-default priority, relay override for duplicated/custom relays, native Minimax preservation, gateway preservation, non-chat guard, and Pi elections through the production `resolveGatewayRequest` + materialization + preference-less re-resolution path for duplicated Poe, CherryIN (Anthropic-first with a Chat default), MiniMax Global (Chat-first under the `minimax` preset), and DMXAPI namespace retention (`gpt-5` Chat route keeps the `openai` options namespace). Fault evidence: deleting the `materializeGatewayModel` call in `resolveGatewayRequest` fails all four production-path tests; reverting the two `shouldUseRelayDefault` preservation guards fails both Poe tests (`openai-responses` elected instead of `anthropic-messages`, at the re-resolution assertion); restoring passes.
- OpenClaw — `OpenClawService.test.ts` now asserts the serialized direct-sync config (written JSON pairs `openai-completions` with the Chat host for an anthropic-preset provider whose elected endpoint is Chat) instead of only the private `determineApiType` helper, including through the production `syncConfig → resolveSyncConfig → syncProviderConfig` path. Fault evidence: reverting `getModelEndpointType` to declaration order fails the production-path test (`anthropic-messages` on `api.anthropic.com` serialized instead); removing the Chat branch in `determineApiType` fails the serialized-config test; restoring passes (2 Chat-elected tests).
- Web search — CherryIN Chat-transport withholding is pinned in `provider.serverTools.test.ts` (native search/fetch unavailable on Chat, client route elected, Google transport still eligible) and `websearch.test.ts` (no plugin config on Chat, Responses still emits the openai config). Fault evidence: removing the CherryIN Chat guard fails the server-tools test (`true` elected instead of `false`); restoring passes (127 passed).
- DeepSeek Harness — `deepSeekHarness/__tests__/config.test.ts` pins fail-closed projection: a Responses-only model whose provider configures only a Chat default throws instead of selecting the unrelated default (saved direct selections reach the same projection), while a genuine relay override still elects Chat. Fault evidence: restoring the unrelated-default fallback (`DIRECT_ENDPOINTS.find(hasBaseUrl)`) fails the fail-closed test; restoring passes (31 passed).
- Regression — `pnpm vitest run --project main src/main/ai/provider/__tests__/endpoint.test.ts src/main/ai/provider/__tests__/listModels.test.ts src/main/ai/provider/__tests__/config.test.ts src/main/services/__tests__/OpenClawService.test.ts src/main/services/deepSeekHarness/__tests__/config.test.ts src/main/ai/utils/__tests__/websearch.test.ts src/main/ai/utils/__tests__/provider.test.ts` (804 passed across 7 files in the final combined run, rebased onto current `main`).
- Regression — `pnpm vitest run --project main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` (389 passed).
- Regression — `pnpm vitest run --project shared src/shared/cliConfig/__tests__/resolvers.test.ts src/shared/utils/__tests__/provider.serverTools.test.ts src/shared/utils/__tests__/providerTopology.test.ts` (152 passed).
- Regression — `pnpm vitest run --project renderer src/renderer/components/composer/tools/components/__tests__/WebSearchButton.test.tsx` (14 passed).
- `pnpm typecheck:web`, `pnpm typecheck:node`, `pnpm oxlint --deny-warnings` on touched files, `pnpm format:check`, and `pnpm docs:check` all pass.

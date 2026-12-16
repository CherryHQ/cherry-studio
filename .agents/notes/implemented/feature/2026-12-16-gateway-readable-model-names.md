# Agent Note: Readable gateway model names with legacy alias

Status: implemented

English | [中文](2026-12-16-gateway-readable-model-names.zh.md)

## Problem

Manually added providers carry UUID ids, so the gateway advertises models as opaque addresses (`fae1d752-…:Qwen3-32B`, #21479). Third-party OpenAI-compatible pickers render only the wire `id`, forcing users to try UUIDs one by one, and built-in short ids look inconsistent next to them (#27432). The machine hostname must not leak into the client-visible identifier.

## Decision

`GET /v1/models` and the gateway panel list the human-readable address `providerSlug:apiModelId`:

- Stable registry ids pass through verbatim (`openai:gpt-4o`), so built-in addresses never churn.
- Opaque UUID (manually added) providers resolve to the slugified provider name (`Work Provider` → `work-provider:Qwen3-32B`).
- Slugs are deterministic (providers sorted by id); stable raw ids are reserved first, so a custom provider named `OpenAI` becomes `openai-2` instead of stealing `openai`.
- The legacy opaque `providerId:apiModelId` address remains routable as an alias indefinitely; `resolveGatewayModelAddress` accepts either segment and always resolves to the real provider record.
- Segments never contain `:` or `@`, and the hostname never appears in the id. `api_gateway.models` additionally exposes `legacyId` (omitted when identical) so the UI can still find a model from a previously copied id.
- Partial successor of "Agent connections through the API gateway" (2026-11-20-gateway-agent-connections), which rejected model aliases; UUID opacity evidence (#21479, #27432) reopened that tradeoff.

## Alternatives considered

A per-model user-set display name was deferred: it needs schema plus migration, while the provider slug already fixes the reported opacity. A `/`-separated `provider/model` form was rejected because `/` already occurs inside apiModelIds (Fireworks, Antigravity paths) and every dialect splits the address on the first `:`. Rewriting CLI config writers to the readable form was deferred; internal and file-based consumers keep writing the legacy address, which stays valid.

## Consequences

A readable id changes when its provider is renamed; clients that copied the old readable id must re-copy, while legacy UUID addresses keep working. Built-in addresses are byte-identical to before. No hostname is exposed through model ids; hostname stays confined to pairing/LAN payloads.

## Verification

- AC1 — `src/main/features/apiGateway/utils/__tests__/models.test.ts` (3 new `#27432` tests): a UUID provider lists as `mlx-serve:Qwen3-32B` with `legacyId` `<uuid>:Qwen3-32B`; both forms resolve to the same model; no listed id contains `@`. Full file: 25 passed.
- AC2 — `src/shared/utils/__tests__/apiGateway.test.ts` (5 new slug tests): UUID detection, slug safety (`:`/`@` absent), verbatim stable ids, `openai` reservation with `openai-2` fallback, first-colon parsing.
- Regression — `routes.integration.test.ts` + `proxyStream.parse.test.ts` + `gatewayModel.test.ts`: 116 passed; `ApiGatewayService.test.ts`: 47 passed; `ApiGatewayPanel.test.tsx` + handler + shared suites: 30 passed.
- `pnpm docs:check`, `pnpm i18n:check`, and `oxlint` on touched files: clean. No Electron smoke run (gap, see PR).

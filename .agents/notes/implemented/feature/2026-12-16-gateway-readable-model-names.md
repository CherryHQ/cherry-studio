# Agent Note: Readable gateway model names with legacy alias

Status: implemented

English | [中文](2026-12-16-gateway-readable-model-names.zh.md)

## Problem

Manually added providers carry UUID ids, so the gateway advertises models as opaque addresses (`fae1d752-…:Qwen3-32B`, #21479). Third-party OpenAI-compatible pickers render only the wire `id`, forcing users to try UUIDs one by one, and built-in short ids look inconsistent next to them (#27432). The machine hostname must not leak into the client-visible identifier.

## Decision

`GET /v1/models` and the gateway panel list the human-readable address `providerSlug:apiModelId`:

- Stable registry ids pass through verbatim (`openai:gpt-4o`), so built-in addresses never churn.
- Opaque UUID (manually added) providers resolve to the slugified provider name, the reserved `~` separator, and the owner's full id without dashes (`Work Provider` → `work-provider~fae1d7524c88412092424968c74847b2:Qwen3-32B`). The full-id suffix is unique per provider, so no two readable slugs collide.
- `~` is a reserved namespace: provider creation (API schema and `ProviderService.create`) rejects ids containing it, so a provider created later can never claim an already-advertised readable slug as its raw id. In a restored pre-validation database where a raw id does equal a readable slug, the slug map claims readable slugs first (the raw provider is suffixed) and the resolver resolves `~`-marked segments only through the slug map (never exact lookup, so a raw-id claimant can never win a segment the map did not assign to it), and such a claimant's catalog `legacyId` falls back to its readable address instead of the ambiguous raw segment — the advertised address keeps its owner either way.
- The catalog and the resolver build the slug map from the same full provider population (including disabled providers) via a narrow id/name/preset projection, with no per-request hydration of every provider.
- The legacy opaque `providerId:apiModelId` address remains routable as an alias indefinitely; `resolveGatewayModelAddress` accepts either segment and always resolves to the real provider record. Response objects echo the requested provider segment (readable or legacy) with the canonical model id.
- Provider segments never contain `:` or `@` (native model ids keep their own punctuation after the first `:`), and the hostname never appears in the id. `api_gateway.models` additionally exposes `legacyId` (omitted when identical) so the UI can still find a model from a previously copied id.
- Partial successor of "Agent connections through the API gateway" (2026-11-20-gateway-agent-connections), which rejected model aliases; UUID opacity evidence (#21479, #27432) reopened that tradeoff.

## Alternatives considered

A per-model user-set display name was deferred: it needs schema plus migration, while the provider slug already fixes the reported opacity. A `/`-separated `provider/model` form was rejected because `/` already occurs inside apiModelIds (Fireworks, Antigravity paths) and every dialect splits the address on the first `:`. Persisted per-provider slugs were deferred: the reserved-separator namespace (enforced at provider creation) makes the deterministic slug unclaimable without a migration. DeepSeek Harness gateway targets use the readable slug (same map as the catalog) so live model switching exact-matches; other internal and file-based consumers keep writing the legacy address, which stays valid.

## Consequences

A readable id changes when its provider is renamed; clients that copied the old readable id must re-copy, while legacy UUID addresses keep working. Built-in addresses are byte-identical to before. No hostname is exposed through model ids; hostname stays confined to pairing/LAN payloads.

## Verification

- AC1 — `src/main/features/apiGateway/utils/__tests__/models.test.ts` (5 `#27432` tests): a UUID provider lists as `mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B` with `legacyId` `<uuid>:Qwen3-32B`; both forms resolve to the same model; when a later provider's raw id equals the advertised readable slug, the slug keeps its owner at catalog and resolve time (the claimant is suffixed, reachable there, and its `legacyId` is its suffixed address), and a `~` segment the slug map does not claim rejects instead of exact-matching a claimant raw id; no listed id contains `@`.
- AC2 — `src/shared/utils/__tests__/apiGateway.test.ts` (slug tests): UUID detection, slug safety (`:`/`@` absent), verbatim stable ids, full owner-suffix binding, readable-segment detection, slug stability when a later provider claims the slug or an earlier-sorting sibling is added, first-colon parsing. `providers` schema tests reject `~` in a new provider id; `ProviderService.create` tests reject it at the service boundary and cover `listProviderIdentities`.
- Regression — `routes.integration.test.ts` + `ApiGatewayService.test.ts` + `proxyStream.parse.test.ts` + `anthropicAgent.integration.test.ts`: 205 passed; `models.test.ts` + `ProviderService.create.test.ts` + `DeepSeekHarnessService.test.ts`: 85 passed; shared suites: 31 passed; `ApiGatewayPanel.test.tsx`: 7 passed; `gatewayModel.test.ts`: 7 passed; DeepSeek IPC handler + create suites: 13 passed. `typecheck:node` and `typecheck:web`: clean.
- `pnpm docs:check`, `pnpm i18n:check`, and `oxlint` on touched files: clean. No Electron smoke run (gap, see PR).

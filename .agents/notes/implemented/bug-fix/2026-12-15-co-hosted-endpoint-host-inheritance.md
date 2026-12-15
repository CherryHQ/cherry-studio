# Agent Note: Co-hosted endpoint host inheritance

Status: implemented

English | [中文](2026-12-15-co-hosted-endpoint-host-inheritance.zh.md)

## Problem

24 built-in presets declare the identical `baseUrl` for the primary chat endpoint and one or more siblings (e.g. dashscope `openai-chat-completions` + `openai-responses`). The provider Host editor writes only the primary endpoint, and delta reduction drops preset-equal siblings, so a user override of the primary host (Token Plan, proxy, LAN IP, custom port) is never persisted for siblings. Read-time merge then resurrects the preset host for the sibling, and Responses-preferred models (`endpointTypes[0] === openai-responses`) send requests — and credentials — to the wrong domain, failing with 401 (issue #27221; same endpoint-resolution class as #22861).

## Decision

- Detect co-hosted siblings in `getCoHostedSiblingEndpoints` (`src/main/data/services/utils/coHostedEndpoints.ts`, main-only per `docs/dev/references/architecture/shared-layer.md`): preset endpoints whose normalized `baseUrl` (trimmed, trailing-slash-insensitive) equals the effective primary's preset host.
- Inherit at read time in `ProviderRegistryService.mergeEndpointConfigs`: a co-hosted sibling without an explicit row `baseUrl` uses the row's primary override, including dialect-only rows. Distinct hosts (e.g. dashscope `anthropic-messages`) never inherit.
- Reduce at write time in `ProviderService.projectEndpointConfigOverrides`: drop same-as-primary echoes and stale inherited values only when the PATCH contains the primary (`incomingPrimaryBaseUrl` present), so a Responses-only replacement keeps its URL (#27843/1); preserve explicitly diverged siblings (stored sibling override present, or incoming diverges from both current and stored primary) and preserve an explicitly selected preset sibling while the primary stays custom, so a Request Configuration split to the catalog URL survives (#27843/3).
- Collapse overlapping Host saves in `useProviderEndpointActions`: claim `lastPersistedApiHostRef` synchronously before the awaited mutation and revert on failure, so a debounced autosave overlapping a blur commit with the same host cannot persist a stale sibling snapshot twice (#27843/2).
- Thread the effective `defaultChatEndpoint` through merge and projection callers (`rowToRuntimeProvider`, `rowToReasoningProviderContext`, `create`, `update`).

## Alternatives considered

- Removing sibling `baseUrl` values from presets: rejected — direct `Boolean(provider.endpointConfigs?.[ep]?.baseUrl)` consumers (`src/shared/cliConfig/resolvers.ts`, `src/renderer/services/cliConfig/modelSupport.ts`, `src/main/services/OpenClawService.ts`, `src/main/services/deepSeekHarness/config.ts`) rely on their presence.
- Falling back to `defaultChatEndpoint` at request time in `resolveEffectiveEndpoint`/`getBaseUrl`: rejected — masks explicitly diverged sibling hosts and changes routing semantics for all providers.
- Propagating the primary URL in the renderer Host editor only: rejected — freezes the inherited URL into the row on the next write, defeating the delta contract.

## Consequences

No database migration or catalog regeneration; fresh rows inherit immediately. Stale seed rows that already persist a sibling `baseUrl` (including an older catalog URL) are not covered by read-time inheritance until the next primary-host edit or reset drops the frozen value. Explicitly diverged sibling hosts survive primary edits; resets revert siblings to the preset. No preset `src/providers/*.ts` change, so `data/*.json` is untouched.

## Verification

- Regression — `src/main/data/services/__tests__/ProviderService.coHosted.test.ts` (8 tests): inherit, diverge preserved, stale drop, explicit survives edit, reset reverts, dialect-only inherits, Responses-only replacement keeps URL (#27843/1), explicit preset sibling preserved while primary stays custom (#27843/3).
- Regression — `src/main/data/services/utils/__tests__/coHostedEndpoints.test.ts` (3 tests, main-only): grouping, trailing-slash, empty cases.
- Regression — `src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/__tests__/useProviderEndpointActions.test.tsx` (18 tests): overlapping commits with the same host collapse into one mutation (#27843/2).
- Regression — `ProviderService.readMerge.test.ts`, `ProviderRegistryService.test.ts`, `ProviderService.updateEndpoints.test.ts` (including the CherryIN Responses replacement regression), `endpoint.test.ts`, `provider.test.ts`, `providerTopology.test.ts`: existing merge and routing behavior unchanged (214 passed across 8 files).
- Regression — `tsc --noEmit -p tsconfig.json`: clean; `oxlint` on touched files: clean.

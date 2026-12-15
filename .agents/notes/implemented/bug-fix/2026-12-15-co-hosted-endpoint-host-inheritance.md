# Agent Note: Co-hosted endpoint host inheritance

Status: implemented

English | [中文](2026-12-15-co-hosted-endpoint-host-inheritance.zh.md)

## Problem

24 built-in presets declare the identical `baseUrl` for the primary chat endpoint and one or more siblings (e.g. dashscope `openai-chat-completions` + `openai-responses`). The provider Host editor writes only the primary endpoint, and delta reduction drops preset-equal siblings, so a user override of the primary host (Token Plan, proxy, LAN IP, custom port) is never persisted for siblings. Read-time merge then resurrects the preset host for the sibling, and Responses-preferred models (`endpointTypes[0] === openai-responses`) send requests — and credentials — to the wrong domain, failing with 401 (issue #27221; same endpoint-resolution class as #22861).

## Decision

- Detect co-hosted siblings in `getCoHostedSiblingEndpoints` (`src/shared/utils/provider.ts`): preset endpoints whose normalized `baseUrl` (trimmed, trailing-slash-insensitive) equals the effective primary's preset host.
- Inherit at read time in `ProviderRegistryService.mergeEndpointConfigs`: a co-hosted sibling without an explicit row `baseUrl` uses the row's primary override, including dialect-only rows. Distinct hosts (e.g. dashscope `anthropic-messages`) never inherit.
- Reduce at write time in `ProviderService.projectEndpointConfigOverrides`: drop same-as-primary echoes and stale inherited values (incoming sibling equals the stored primary) so the next primary edit or reset is not frozen into the row; preserve explicitly diverged siblings (stored sibling override present, or incoming diverges from both current and stored primary).
- Thread the effective `defaultChatEndpoint` through merge and projection callers (`rowToRuntimeProvider`, `rowToReasoningProviderContext`, `create`, `update`).

## Alternatives considered

- Removing sibling `baseUrl` values from presets: rejected — direct `Boolean(provider.endpointConfigs?.[ep]?.baseUrl)` consumers (`src/shared/cliConfig/resolvers.ts`, `src/renderer/services/cliConfig/modelSupport.ts`, `src/main/services/OpenClawService.ts`, `src/main/services/deepSeekHarness/config.ts`) rely on their presence.
- Falling back to `defaultChatEndpoint` at request time in `resolveEffectiveEndpoint`/`getBaseUrl`: rejected — masks explicitly diverged sibling hosts and changes routing semantics for all providers.
- Propagating the primary URL in the renderer Host editor only: rejected — freezes the inherited URL into the row on the next write, defeating the delta contract.

## Consequences

No database migration or catalog regeneration; stale seed rows are covered by read-time inheritance. Explicitly diverged sibling hosts survive primary edits; resets revert siblings to the preset. No preset `src/providers/*.ts` change, so `data/*.json` is untouched.

## Verification

- Regression — `src/main/data/services/__tests__/ProviderService.coHosted.test.ts` (6 tests): inherit, diverge preserved, stale drop, explicit survives edit, reset reverts, dialect-only inherits.
- Regression — `src/shared/utils/__tests__/providerCoHosted.test.ts` (3 tests): grouping, trailing-slash, empty cases.
- Regression — `ProviderService.readMerge.test.ts` (30 tests), `ProviderRegistryService.test.ts`, `endpoint.test.ts`, `provider.test.ts`, `providerTopology.test.ts`: existing merge and routing behavior unchanged.
- Regression — `tsc --noEmit -p tsconfig.json`: clean; `oxlint` on touched files: clean.

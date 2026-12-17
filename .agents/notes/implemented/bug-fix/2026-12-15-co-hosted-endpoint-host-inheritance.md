# Agent Note: Co-hosted endpoint host inheritance

Status: implemented

English | [中文](2026-12-15-co-hosted-endpoint-host-inheritance.zh.md)

## Problem

24 built-in presets declare the identical `baseUrl` for the primary chat endpoint and one or more siblings (e.g. dashscope `openai-chat-completions` + `openai-responses`). The provider Host editor writes only the primary endpoint, and delta reduction drops preset-equal siblings, so a user override of the primary host (Token Plan, proxy, LAN IP, custom port) is never persisted for siblings. Read-time merge then resurrects the preset host for the sibling, and Responses-preferred models (`endpointTypes[0] === openai-responses`) send requests — and credentials — to the wrong domain, failing with 401 (issue #27221; same endpoint-resolution class as #22861).

## Decision

- Detect co-hosted siblings in `getCoHostedSiblingEndpoints` (`src/main/data/services/utils/coHostedEndpoints.ts`, main-only per `docs/dev/references/architecture/shared-layer.md`): preset endpoints whose normalized `baseUrl` (trimmed, trailing-slash-insensitive) equals the effective primary's preset host.
- Inherit at read time in `ProviderRegistryService.mergeEndpointConfigs`: a co-hosted sibling without an explicit row `baseUrl` uses the row's primary override, including dialect-only rows. Distinct hosts (e.g. dashscope `anthropic-messages`) never inherit.
- Reduce at write time in `ProviderService.projectEndpointConfigOverrides`: drop same-as-primary echoes and stale inherited values only when the PATCH contains the primary (`incomingPrimaryBaseUrl` present), so a Responses-only replacement keeps its URL (#27843/1); preserve explicitly diverged siblings (stored sibling override present, or incoming diverges from both current and stored primary) and preserve an explicitly selected preset sibling only when it differs from its pre-edit runtime value (stored override, else the stored primary host, else the preset), so a Request Configuration split to the catalog URL survives while a first Host edit that merely echoes the untouched preset sibling is still dropped (#27843/3).
- Serialize overlapping Host saves in `useProviderEndpointActions` through one queue registered synchronously at enqueue time: claim `lastPersistedApiHostRef` synchronously before enqueueing and revert on failure, so a debounced autosave overlapping a blur commit with the same host cannot persist a stale sibling snapshot twice (#27843/2), and a same-host blur adopts the pending persist's outcome without retrying after its failure. A different-host queued save waits for the save queued ahead of it (not only for the first in-flight one), then rebuilds its payload from a fresh row read, so a corrected host (autosave A racing blur B racing C) carries the post-write sibling the write-time delta already drops instead of re-pinning the preset sibling. If that fresh read fails, the queued save aborts without falling back to the stale pre-edit snapshot. The latest operation is retained after it settles, so the next save also rebuilds from a fresh read instead of the not-yet-refreshed provider prop (echoing the stale preset sibling after the predecessor landed would be preserved by the write-time delta as an explicit split); a failed save restores the claim to the last host that actually persisted, accounting for its predecessor's outcome. Reset enqueues through the same queue with a forced fresh read, so an in-flight autosave cannot land after the reset.
- Thread the effective `defaultChatEndpoint` through merge and projection callers (`rowToRuntimeProvider`, `rowToReasoningProviderContext`, `create`, `update`).

## Alternatives considered

- Removing sibling `baseUrl` values from presets: rejected — direct `Boolean(provider.endpointConfigs?.[ep]?.baseUrl)` consumers (`src/shared/cliConfig/resolvers.ts`, `src/renderer/services/cliConfig/modelSupport.ts`, `src/main/services/OpenClawService.ts`, `src/main/services/deepSeekHarness/config.ts`) rely on their presence.
- Falling back to `defaultChatEndpoint` at request time in `resolveEffectiveEndpoint`/`getBaseUrl`: rejected — masks explicitly diverged sibling hosts and changes routing semantics for all providers.
- Propagating the primary URL in the renderer Host editor only: rejected — freezes the inherited URL into the row on the next write, defeating the delta contract.

## Consequences

No database migration or catalog regeneration; fresh rows inherit immediately. Rows that already persist a sibling `baseUrl` (including older catalog URLs from historical seeds) are treated as explicit pins: read-time inheritance skips them, and later primary-host edits or resets preserve them unless the echoed sibling matches the previous or the new primary host. Explicitly diverged sibling hosts survive primary edits; inherited siblings (no stored override) revert with the primary on reset. No preset `src/providers/*.ts` change, so `data/*.json` is untouched.

## Verification

- Regression — `src/main/data/services/__tests__/ProviderService.coHosted.test.ts` (10 tests): inherit, diverge preserved, stale drop, explicit survives edit, reset reverts, dialect-only inherits, Responses-only replacement keeps URL (#27843/1), explicit preset sibling preserved while the primary stays unchanged (#27843/3), first Host edit drops the untouched preset sibling, stored explicit preset pin survives later primary edits.
- Regression — `src/main/data/services/utils/__tests__/coHostedEndpoints.test.ts` (3 tests, main-only): grouping, trailing-slash, empty cases.
- Regression — `src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/__tests__/useProviderEndpointActions.test.tsx`: overlapping commits with the same host collapse into one mutation and a racing blur adopts the pending outcome without retrying after a failed autosave (#27843/2); three overlapping different-host saves serialize through the queue (`patch:A → get → patch:B → get → patch:C`); a queued save whose fresh row read fails aborts with no patch from the stale snapshot, and an explicit retry then succeeds; a queued save failing after its predecessor also failed restores the claim past the unpersisted predecessor host; a save landing after its predecessor settled still fresh-reads when the prop has not refreshed; a reset queues behind an in-flight host save.
- Regression — `ProviderService.readMerge.test.ts`, `ProviderRegistryService.test.ts`, `ProviderService.updateEndpoints.test.ts` (including the CherryIN Responses replacement regression), `endpoint.test.ts`, `provider.test.ts`, `providerTopology.test.ts`: existing merge and routing behavior unchanged (235 passed across 9 files).
- Regression — `tsc --noEmit -p tsconfig.json`: clean; `oxlint` on touched files: clean.

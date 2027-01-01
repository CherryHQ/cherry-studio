# Agent Note: Subagent model keys are gateway ids with legacy read aliases

Status: implemented

English | [中文](2027-01-01-pi-subagent-model-key-dedup.zh.md)

## Problem

The piDurable host built a subagent model key as `providerId + '/' + gatewayId`, but the gateway id (`formatGatewayModelId` in `src/shared/utils/apiGateway.ts`) already starts with `providerId:`. Every key persisted in `cherry.subagent-origin` entries, every name the model could pass to `subagent({ model })`, and the UI Requested-model row showed the provider twice, for example `opencode/opencode:deepseek-v4.1-flash`. Gateway ids became fully resolvable in [#30956](https://github.com/CherryHQ/cherry-studio/pull/30956), so the repeated prefix is pure noise. Ledgers that shipped users already saved with the duplicated spelling must keep restoring.

## Decision

The canonical subagent model key is the gateway id `providerId:apiModelId`. The root key comes from `formatGatewayModelId` at the host construction site in `src/main/ai/runtime/piDurable/DurableBackend.ts`, and a freshly spawned child's origin stores only that form.

Existing ledgers are resolved, not rewritten:

- `createPiBehaviorHost` in `src/main/ai/runtime/piDurable/piBehaviorHost.ts` registers an in-memory alias `providerId/providerId:apiModelId` → canonical key for the root model and for every model discovered through the catalog lookup. The root alias is registered when the host is built, so a legacy root key still resolves after that provider is disabled.
- `configureChild` normalizes an alias before model lookup and binding, and keys the binding and the child thread record by the canonical form, so a child spawned from a restored legacy thread persists the canonical key. Continuing an existing child is narrower: `decideContinue` copies the latest run record's `modelKey` verbatim, so a continuation of a legacy-key child appends the duplicated spelling again; that record still resolves through the same alias. The duplicated form cannot spread on its own — nested spawning from inside a subagent is refused, so no grandchild origin is ever written from a child's key.
- `matchPiSubagentModel` in `src/main/ai/runtime/piDurable/piSubagentModelMatch.ts` keeps the duplicated spelling as a searchable name, so a model argument naming the old key matches the catalog entry and returns the canonical key. This path matters because a refused spawn never reaches `configureChild`'s alias map.
- A key that matches neither form gets one enabled-catalog discovery attempt; if it still fails to resolve, the host throws `Unknown subagent model` echoing the caller's original input. Rediscovery is an extra chance, not an error-free degradation.

## Alternatives considered

- Rewrite saved ledgers on upgrade: not selected. A one-time bad spelling with exactly one shipped generation and no propagation vector does not justify writing to user session data behind a version gate; aliases retire themselves as those ledgers age out.
- Drop the duplicated form with no compatibility path: not selected, because threads users already saved would fail to restore their recorded subagent model.
- Keep the duplicated key: not selected. The duplication is visible in model-facing names and the UI, and gateway ids are already the resolvable form.

## Consequences

- Downgrading to a pre-dedup build breaks threads saved after this fix: the older build resolves only `providerId/providerId:apiModelId` and refuses a stored canonical key with `Unknown subagent model`. No upgrade path is built for this; it is accepted as a downgrade limitation.
- Aliases exist only in memory. Once ledgers from the duplicated-key builds age out, the alias registrations can be removed.
- The legacy alias form assumes provider ids contain no `/`. A provider literally named `p/p` with model `m` has canonical key `p/p:m`, which is indistinguishable from the legacy alias of provider `p`, model `m`. Cherry provider ids do not contain `/`, and `formatGatewayModelId` already throws on ids containing `:`.

## Verification

- Regression — `pnpm vitest run src/main/ai/runtime/piDurable/piBehaviorHost.test.ts`: a saved `router/router:sonnet` origin resolves to binding `router::sonnet`, the restored child thread's current-model record reports the canonical `router:sonnet` key (the duplicated prefix is no longer recorded for it), a named lookup of the legacy spelling returns the canonical key as an exact match, and a legacy root key restores after its provider is disabled.
- Regression — `pnpm vitest run src/main/ai/runtime/piDurable/piSubagentModelMatch.test.ts`: `openrouter/openrouter:anthropic/claude-sonnet-4.5` matches exactly, and a different model sharing the provider prefix stays non-exact.

The `cherry.subagent-origin` entry itself and the continuation flow are owned by the [background subagent note](../feature/2026-10-14-agent-runtime-background-subagent.md); that note's key-format sentences are updated to this decision.

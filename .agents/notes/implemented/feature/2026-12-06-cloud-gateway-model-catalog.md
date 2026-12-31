# Agent Note: Limit Cherry Cloud models in the API gateway to the server's gateway catalog

Status: implemented

English | [中文](2026-12-06-cloud-gateway-model-catalog.zh.md)

## Problem

[CherryAI subscriptions through the public gateway](../../implemented/feature/2026-11-11-subscription-public-gateway.md) opens every entitled Cherry Cloud model to the API gateway, including free models. External clients and Cherry-launched Code tools can therefore spend free model capacity that the business intends only for in-app use. The client cannot change that policy without a release.

## Decision

Cherry Cloud publishes `GET /v1/gateway/models`, the models a deployment opens to the gateway. Model sync reads it next to the full catalog: signed out with the client HMAC, signed in with the Product Session and device signature v2, both with an empty body and no idempotency key. The sync intersects this catalog with the account’s usable models to produce `gatewayAvailableModelIds`; a failed read sets it to null and leaves the rest of the sync intact.

The public model list, public generation requests and all scoped credentials use the same set of gateway models. The gateway checks the final model after resolving any continuation. Code tools and BabelDOC PDF translation keep their existing credentials. Callers do not select the policy. An unreadable catalog opens no Cloud models on these paths. Work agent sessions, direct in-app calls and plain text translation keep their existing access.

This partially supersedes [CherryAI subscriptions through the public gateway](../../implemented/feature/2026-11-11-subscription-public-gateway.md). Only its entitlement-only eligibility rule for Cloud models changes; saved selections marked unavailable, gateway authentication, the provider's entitlement check before sending and server-enforced quota remain under that note.

## Alternatives considered

- Hard-code free model IDs in the client, as the managed default model is today: every policy change would need a release.
- Derive the rule from the existing `freeModelIds`: it cannot express a free model the server wants open, or a paid model it wants closed.
- Let callers choose the catalog policy. This would spread commercial rules into the runtime. PDF translation and OpenClaw can request identical credentials, so paths and models cannot reliably distinguish them.
- Restrict all internal requests. This would also limit Work agent sessions.
- Fall back to the entitlement rule when the catalog is unreadable: free models would reach the gateway during outages or before the server ships the endpoint.

## Consequences

- The client must not ship before the server serves `/v1/gateway/models`; until then the gateway offers no Cloud model.
- A running Code tool stays bound to its model; once the catalog drops that model, its requests fail with 400 instead of switching models.
- Each model sync makes one more request, cached with the existing 60-second snapshot.

## Verification

- AC1 — `src/main/services/cherryCloud/CherryCloudService.ts`, `src/main/services/cherryCloud/contracts.ts`, and `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` verify signed-out HMAC and signed-in session/device-v2 fetches of `/v1/gateway/models` and `gatewayAvailableModelIds: null` fallback on failure.
- AC2 — `src/main/features/apiGateway/utils/models.ts`, `src/main/features/apiGateway/gatewayRequest.ts`, and `src/main/features/apiGateway/utils/__tests__/models.test.ts` verify that public model listing and generation serve only entitled Cloud models present in the gateway catalog and fail closed when unreadable.
- AC3 — `src/main/features/apiGateway/utils/models.ts`, `src/main/features/apiGateway/gatewayRequest.ts`, `src/main/features/apiGateway/utils/__tests__/models.test.ts`, and `docs/dev/references/api-gateway/README.md` enforce gateway catalog filtering across scoped credentials while preserving Work agent session access.
- AC4 — `src/renderer/hooks/useCherryCloudModelAvailability.ts`, `src/renderer/hooks/__tests__/useCherryCloudModelAvailability.test.ts`, `src/renderer/hooks/agent/useLocalAgentModelSelection.ts`, `src/renderer/hooks/agent/__tests__/useLocalAgentModelSelection.test.ts`, `src/renderer/pages/localAgents/__tests__/LocalAgentsPage.test.tsx`, `src/renderer/pages/translate/TranslatePage.tsx`, and `src/renderer/pages/translate/__tests__/TranslatePage.test.tsx` restrict Code, local agent, and BabelDOC PDF pickers while keeping plain text translation unchanged.
- AC5 — `src/main/services/cherryCloud/CherryCloudService.ts`, `src/main/features/apiGateway/utils/models.ts`, `src/renderer/pages/localAgents/__tests__/LocalAgentsPage.test.tsx`, and `docs/dev/references/api-gateway/README.md` align gateway `/v1/models` and Code tool selection with the server gateway catalog contract.

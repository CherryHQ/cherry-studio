# Agent Note: Limit Cherry Cloud models in the API gateway to the server's gateway catalog

Status: proposed

English | [中文](2026-12-06-cloud-gateway-model-catalog.zh.md)

## Problem

[CherryAI subscriptions through the public gateway](../../implemented/feature/2026-11-11-subscription-public-gateway.md) opens every entitled Cherry Cloud model to the API gateway, including free models. External clients and Cherry-launched Code tools can therefore spend free model capacity that the business intends only for in-app use. The client cannot change that policy without a release.

## Proposal

Cherry Cloud publishes `GET /v1/gateway/models`, the models a deployment opens to the gateway. Model sync reads it next to the full catalog: signed out with the client HMAC, signed in with the Product Session and device signature v2, both with an empty body and no idempotency key. The sync result gains `gatewayModelIds`; a failed read sets it to null and leaves the rest of the sync intact.

The gateway serves a Cloud model only when the account is entitled to it and the gateway catalog lists it. This applies to the public `/v1/models` listing, to public requests, and to credentials that Cherry issues for Code tools: CLI launch bindings, ACP launches, OpenClaw and DeepSeek Harness. Their scoped credential carries `cloudGatewayCatalog`, which the request reader turns into the resolver option. The Code page and local agent gateway pickers apply the same rule. Work agents, PDF translation and other internal callers keep every entitled model. An unreadable gateway catalog opens no Cloud model to the gateway.

This partially supersedes [CherryAI subscriptions through the public gateway](../../implemented/feature/2026-11-11-subscription-public-gateway.md). Only its entitlement-only eligibility rule for Cloud models changes; saved selections marked unavailable, gateway authentication, the provider's entitlement check before sending and server-enforced quota remain under that note.

## Alternatives considered

- Hard-code free model IDs in the client, as the managed default model is today: every policy change would need a release.
- Derive the rule from the existing `freeModelIds`: it cannot express a free model the server wants open, or a paid model it wants closed.
- Restrict every internal gateway caller: Work agents and PDF translation would lose free models that in-app use relies on.
- Fall back to the entitlement rule when the catalog is unreadable: free models would reach the gateway during outages or before the server ships the endpoint.

## Acceptance criteria

- AC1 — Model sync reads `/v1/gateway/models` with the client HMAC while signed out and with the session and device signature v2 while signed in; a failed read yields `gatewayModelIds: null` without failing the model sync (verification: unit)
- AC2 — The public model listing and public requests serve only entitled Cloud models in the gateway catalog, and none while that catalog is unreadable (verification: unit)
- AC3 — Credentials issued for Code tools carry the catalog restriction, while Work agents, PDF translation and other internal callers keep every entitled model (verification: unit)
- AC4 — The Code page and local agent gateway pickers offer only Cloud models that are entitled and in the gateway catalog (verification: renderer)
- AC5 — Against a Cherry Cloud backend that serves the endpoint, an external client's `/v1/models` omits an entitled model the gateway catalog leaves out, and a Code tool cannot select it (verification: Electron)

## Risks

- The client must not ship before the server serves `/v1/gateway/models`; until then the gateway offers no Cloud model.
- A running Code tool stays bound to its model; once the catalog drops that model, its requests fail with 400 instead of switching models.
- Each model sync makes one more request, cached with the existing 60-second snapshot.

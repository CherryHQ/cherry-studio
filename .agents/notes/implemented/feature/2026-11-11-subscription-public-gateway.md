# Agent Note: CherryAI subscriptions through the public gateway

Status: implemented

English | [中文](2026-11-11-subscription-public-gateway.zh.md)

## Problem

CherryAI subscription models could be routed internally, but a separate public model filter hid and rejected them for external clients and Code Mate.

## Decision

The public model list and the Claude Code, OpenClaw, and DeepSeek Harness settings apply the gateway routing predicate and the current Cherry Cloud model entitlements. A model removed from the catalog or from the account's entitlements drops out of the available choices. Saved selections keep their model identity and are marked unavailable. The Cherry Cloud provider checks current entitlements before sending requests with the signed-in account, and the server enforces subscription quota. Gateway authentication remains required.

Partially superseded by [Limit Cherry Cloud models in the API gateway to the server's gateway catalog](../../implemented/feature/2026-12-06-cloud-gateway-model-catalog.md): that proposal replaces only the entitlement-only eligibility above with entitlement plus membership in the server's gateway catalog. Saved selections, gateway authentication, the provider's entitlement check and server-enforced quota stay as described here.

## Alternatives considered

- Keep subscriptions internal-only: this prevents the requested external-client use.
- Export account credentials to clients: unnecessary because the provider already owns authenticated requests.

## Consequences

Clients with the gateway key can consume the signed-in account's subscription quota. Non-chat models, disabled providers/models and the managed default model retain their existing restrictions. External requests do not gain internal Agent usage attribution or internal request privileges.

## Verification

- Regression — `src/main/features/apiGateway/utils/__tests__/models.test.ts`: subscription models are eligible, listed and resolved; unsupported models remain excluded.
- Regression — `src/main/ai/provider/__tests__/cherryCloud.test.ts`: managed authentication, entitlement failures and server quota responses retain their existing behavior.
- Regression — `src/renderer/pages/code/hooks/__tests__/useConfigMetadata.test.ts`: subscription models are selectable through the gateway.

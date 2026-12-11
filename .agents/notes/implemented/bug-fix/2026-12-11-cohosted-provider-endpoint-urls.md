# Agent Note: Resolve co-hosted provider endpoints through the saved primary URL

Status: implemented

English | [中文](2026-12-11-cohosted-provider-endpoint-urls.zh.md)

## Problem

[Issue #27221](https://github.com/CherryHQ/cherry-studio/issues/27221) reports that DashScope Responses uses the preset destination after the user changes the primary Chat destination. Both endpoints share the same URL in the preset, while the selected Responses model resolves a separate endpoint.

## Decision

At request resolution, an endpoint that still uses the primary endpoint's preset URL follows the user's saved primary URL. Independently hosted preset endpoints and distinct per-endpoint overrides retain their own destinations. Connection diagnostics use the resolved destination for model listing too.

## Alternatives considered

Materializing inherited URLs in provider reads would include them in the settings snapshot. Saving an older snapshot could then persist an inherited URL as a separate override. Resolving it when building the request keeps settings snapshots and the stored overrides independent of inheritance.

## Consequences

Existing saved primary URLs take effect without a migration. An endpoint-specific URL different from its preset continues to take precedence.

## Verification

- Regression — `ProviderService.readMerge.test.ts`: real SQLite verifies DashScope Responses routing across a host change, a stale snapshot save, a reset and a separate Responses URL.
- Regression — `connectivity.test.ts`: the model-list probe for a DashScope Responses model reaches the configured local HTTP endpoint.

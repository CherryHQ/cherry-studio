# Agent Note: Preview protocol changes for selected providers

Status: proposed

English | [中文](2026-12-22-provider-protocol-preview.zh.md)

## Problem

Editing several providers one by one makes it easy to change a default without noticing that a model pins a different endpoint. Copying one complete provider over another can also lose a working destination URL or unrelated settings.

## Proposal

Offer a batch action in the [provider list](../../../../src/renderer/pages/settings/ProviderSettings/ProviderList/ProviderList.tsx) for Chat Completions and Responses. Follow the same validation as [individual endpoint actions](../../../../src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/useProviderEndpointActions.ts). Distinguish adding or switching a protocol, changing the default, and removing an endpoint. Keep deletion separate and off by default. Allow inline selection of the endpoint to edit without changing the default.

Search by name, host or protocol and filter enabled providers. Preview current and proposed hosts, defaults, skipped items and reasons. Do not render query strings, user information, headers or credentials. Preserve existing destination URLs and unrelated edits. Revalidate each provider immediately before writing, then read back its effective default. Report partial failures per provider. A modal review must remain usable with keyboard navigation, a narrow window and reduced motion.

## Alternatives considered

- Overwrite the complete configuration. This loses concurrent edits unrelated to protocol selection.
- Remove the old endpoint on every switch. This can break models still using it.

## Acceptance criteria

- AC1 — Previewing and cancelling make no writes. Synthetic credentials and query parameters never appear in the preview. (verification: renderer, owner: provider list)
- AC2 — A model-pinned endpoint, preset or unverified dependency cannot be removed. A concurrent endpoint change is skipped, while unrelated settings survive. (verification: integration, owner: provider settings)
- AC3 — One failed write or read-back does not mark that provider successful or erase another provider’s verified result. (verification: integration, owner: provider settings)

## Risks

A protocol change can alter available model capabilities. Never change protocols automatically after a failed request.

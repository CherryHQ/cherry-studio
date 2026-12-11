# Agent Note: OpenAI Codex provider version header

Status: implemented

English | [中文](2026-12-05-codex-provider-version-header.zh.md)

## Problem

The OpenAI Codex provider omitted the client `version` header. Issue #26537 reported that the ChatGPT backend rejected `gpt-6.2-sol`. The rejection also showed provider users local Codex CLI upgrade guidance.

## Decision

The provider sends `version: 0.172.0` on every Codex request alongside `originator: cherry-studio`. The pin comes from the checked-in protocol generated from Codex CLI 0.172.0. [Request headers](../../../../src/main/ai/provider/codex.ts) · [Generated protocol](../../../../packages/agent-runtime-codex/src/protocol.ts)

For `openai-codex`, the rejection shows the model-access diagnosis and opens provider settings. Native Codex errors without a provider keep their CLI guidance, upgrade action when available, and local-agent settings destination. [Error classifier](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- Read the installed CLI version. The OAuth provider would depend on a local CLI installation.
- Derive the pin from generated protocol metadata. That would couple provider requests to local-agent protocol generation.
- Set the header only for GPT-6.2. That would tie a client compatibility marker to a model ID.

## Consequences

The provider controls the advertised version, including when SDK headers supply a different value. Future backend compatibility changes may require updating the pin and repeating the account check.

## Verification

- Regression — [Header test](../../../../src/main/ai/provider/__tests__/codex.test.ts) checks the compatibility version and existing request markers.
- Regression — [ErrorBlock tests](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx) render the same HTTP 400 rejection with and without provider identity and check the diagnosis, upgrade control, and Settings destination.

Live verification of GPT-6.2 access and a previously working model in Chat and Pi requires the same eligible ChatGPT account before and after the change.

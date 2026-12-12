# Agent Note: OpenAI Codex provider version header

Status: implemented

English | [中文](2026-12-05-codex-provider-version-header.zh.md)

## Problem

The OpenAI Codex provider omitted the client `version` header. Issue #26537 reported that the ChatGPT backend rejected `gpt-6.2-sol`. The rejection also showed provider users local Codex CLI upgrade guidance. With the first pin, `0.172.0`, the backend later rejected `gpt-6.3-astra` with the same message.

## Decision

The provider sends `version: 0.177.3` on every Codex request alongside `originator: cherry-studio`. The pin is a published Codex CLI version that meets the minimum version of every catalog model the backend offers. It is independent of the CLI version that generates the local agent protocol. [Request headers](../../../../src/main/ai/provider/codex.ts)

For `openai-codex`, the rejection shows the model-access diagnosis and opens provider settings. Native Codex errors without a provider keep their CLI guidance, upgrade action when available, and local-agent settings destination. [Error classifier](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- Read the installed CLI version. The OAuth provider would depend on a local CLI installation.
- Derive the pin from generated protocol metadata. That would couple provider requests to local-agent protocol generation.
- Set the header only for GPT-6.2. That would tie a client compatibility marker to a model ID.

## Consequences

The provider controls the advertised version, including when SDK headers supply a different value. The backend sets a minimum version per model, so adding a model to the provider's catalog requires checking the pin with a ChatGPT account. Catalog updates reach released apps without an app update, so an app with an older pin can list the new model but every request to it fails.

## Verification

- Regression — [Header test](../../../../src/main/ai/provider/__tests__/codex.test.ts) checks the compatibility version and existing request markers.
- Regression — [ErrorBlock tests](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx) render the same HTTP 400 rejection with and without provider identity and check the diagnosis, upgrade control, and Settings destination.

Live check on 2026-12-12 with one ChatGPT account, changing only the `version` header: `gpt-6.3-astra` returned HTTP 400 for `0.172.0`, `0.176.0`, `0.176.1`, and `0.177.0`, and replied for `0.177.1` and `0.177.3`. The other 14 catalog models gave the same result with `0.172.0` and `0.177.3`: 10 replied, and `gpt-5.3-codex-spark`, `gpt-5.4`, `gpt-5.4-mini`, and `gpt-5.5` returned HTTP 400. With `0.177.3`, a Pi session on `gpt-6.3-astra` also wrote a file, ran a shell command, and read the file back.

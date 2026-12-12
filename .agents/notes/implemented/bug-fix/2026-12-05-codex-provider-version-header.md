# Agent Note: OpenAI Codex provider version header

Status: implemented

English | [中文](2026-12-05-codex-provider-version-header.zh.md)

## Problem

The OpenAI Codex provider omitted the client `version` header. Issue #26537 reported that the ChatGPT backend rejected `gpt-6.2-sol`. The rejection also showed provider users local Codex CLI upgrade guidance. With the first pin, `0.172.0`, the backend later rejected `gpt-6.3-astra` with the same message.

## Decision

The provider sends a `version` header on every Codex request alongside `originator: cherry-studio`. The value is the latest Codex CLI release on npm, or the built-in `0.177.3` if npm has nothing newer or cannot be reached. It is independent of the CLI version that generates the local agent protocol. [Version lookup](../../../../src/main/ai/provider/codexClientVersion.ts)

Syncing models looks the release up first, because that is when new models appear. Other requests never wait for it: they use the last known release and repeat a lookup older than one day in the background. The lookup asks the official npm registry, then npmmirror.

The model list comes from the backend's `/models`, requested with the same version, so it contains only models that version can use. The bundled catalog supplies their metadata. A model the backend marks as hidden is listed only if the catalog has it, which keeps usable older models such as `gpt-5.6-sol` and leaves out internal ones. [Model listing](../../../../src/main/ai/provider/listModels.ts)

For `openai-codex`, the rejection shows the model-access diagnosis and opens provider settings. Native Codex errors without a provider keep their CLI guidance, upgrade action when available, and local-agent settings destination. [Error classifier](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- Read the installed CLI version. The OAuth provider would depend on a local CLI installation.
- Derive the pin from generated protocol metadata. That would couple provider requests to local-agent protocol generation.
- Set the header only for GPT-6.2. That would tie a client compatibility marker to a model ID.
- Pin the version in source. Each model with a higher minimum needed a new app release, twice within a week.
- Send a version far above any release, such as `999.0.0`. `/models` accepts it today, but no such release exists, and a check on the backend would break every request at once.
- List the bundled catalog. It offered four models the backend rejects, and catalog updates could add a model the reported version cannot use.

## Consequences

The provider controls the advertised version, including when SDK headers supply a different value. The backend sets a minimum version per model, so a model that needs a newer version appears once that release is on npm. A new release could also make the backend answer differently before anyone has checked it with this provider. Apps released before the list came from `/models` still list the catalog, where such a model appears but every request to it fails. Listing models requires a signed-in account.

## Verification

- Regression — [Header test](../../../../src/main/ai/provider/__tests__/codex.test.ts) checks the compatibility version and existing request markers.
- Regression — [Model list tests](../../../../src/main/ai/provider/__tests__/listModels.codex.test.ts) check which backend models are listed, and that the list request carries the account and the same version as chat requests.
- Regression — [Version lookup tests](../../../../src/main/ai/provider/__tests__/codexClientVersion.test.ts) check the mirror, the fallback to the last known and built-in versions, and that chat requests neither wait nor repeat the lookup within a day.
- Regression — [ErrorBlock tests](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx) render the same HTTP 400 rejection with and without provider identity and check the diagnosis, upgrade control, and Settings destination.

Live check on 2026-12-12 with one ChatGPT account, changing only the `version` header: `gpt-6.3-astra` returned HTTP 400 for `0.172.0`, `0.176.0`, `0.176.1`, and `0.177.0`, and replied for `0.177.1` and `0.177.3`. The other 14 catalog models gave the same result with `0.172.0` and `0.177.3`: 10 replied, and `gpt-5.3-codex-spark`, `gpt-5.4`, `gpt-5.4-mini`, and `gpt-5.5` returned HTTP 400. With `0.177.3`, a Pi session on `gpt-6.3-astra` also wrote a file, ran a shell command, and read the file back.

On the same account, `/models` omitted `gpt-6.3-astra` for `0.172.0` and `0.177.0` and returned it for `0.177.1` and `0.177.3`. It never returned the four rejected models.

With the built-in version set to `0.172.0` and no earlier lookup, syncing models found `0.177.3` on npm and listed `gpt-6.3-astra`, and a request to it then succeeded.

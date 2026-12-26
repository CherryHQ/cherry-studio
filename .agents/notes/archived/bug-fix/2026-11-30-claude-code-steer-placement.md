# Agent Note: Preserve Claude Code runtime reminder placement in the API gateway

Status: implemented

English | [中文](2026-11-30-claude-code-steer-placement.zh.md)

## Problem

Claude Code can send a steer or runtime update as an inline system message without declaring the mid-conversation system beta. Combining it with the initial instructions changes the cached prefix and obscures when the reminder arrived. The Open Responses adapter can perform the same merge during serialization.

## Decision

On authenticated Claude Code session requests without that beta, the gateway's compatibility fallback carries text system messages after the first assistant message as user content. Each reminder retains its text and carries a Claude Code runtime source label. Startup instructions retain their existing serialization. Eligible adapters preserve native inline roles. The Open Responses adapter uses the compatibility path.

A native Responses call can receive HTTP 400 from a server that explicitly rejects the developer role. The authenticated Claude Code request can retry once before output using the same model and credential, with startup text in `instructions` and mid-turn text reminders in the compatibility format.

## Alternatives considered

Passing an inline system message through can cause a strict endpoint to reject the request or merge it into the initial instructions. Classifying reminders by wording would miss runtime updates and new SDK wording.

## Consequences

Parallel tool results stay paired and precede the reminder on tool-capable endpoints. New textual reminders leave the earlier request prefix intact. The fallback uses the user role's instruction precedence.

## Verification

- Regression — `src/main/features/apiGateway/__tests__/anthropicAgent.integration.test.ts`: verifies the unchanged Chat Completions and Responses prefixes, reminder roles, and tool-result order on the wire.
- Regression — `src/main/features/apiGateway/utils/__tests__/inlineSystemMessages.test.ts`: checks reminder placement across fallback endpoints and the Claude Code beta downgrade on Open Responses.
- Regression — `OpenRouter /v1/responses with openai/gpt-5-nano`: a replay using the compatibility format preserves the warmed prefix when a steer and an MCP notice arrive.
- Regression — `src/main/features/apiGateway/__tests__/anthropicAgent.integration.test.ts`: covers a single same-route repair and failure for repeated rejection, unrelated errors, and external requests.

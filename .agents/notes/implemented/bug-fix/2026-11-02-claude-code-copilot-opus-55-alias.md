# Agent Note: Claude Code Copilot Opus 5.5 gateway alias

Status: implemented

English | [中文](2026-11-02-claude-code-copilot-opus-55-alias.zh.md)

## Problem

Claude Code 2.1.284 interprets the dotted Copilot model id as Opus 5 and uses a 200k local context budget even when the selected model declares a 1M window. Returning the dotted id in gateway responses also prevents ClaudeOwner from matching live usage to the dashed alias declared at startup.

## Decision

For internal gateway routes, use a narrow Claude version spelling alias only when enabled routable siblings cannot claim it. Add the CLI's 1M marker according to each slot's declared window and first-party host decision. Resolve the alias back to the original model row and wire id.

When an internal Anthropic request resolves through an alias, return that alias without `[1m]` in both streaming and non-streaming Anthropic `message.model` fields. ClaudeOwner strips only this marker when matching budgets, so it can report the window and output reservation before the first `result`.

## Alternatives considered

- Global dot replacement would change unrelated model ids and could route to a different model.
- Keeping the dotted spelling preserves routing but leaves the CLI display incorrect.

## Consequences

Ambiguous aliases retain their original spelling. Catalogue changes can change the derived connection signature. Public gateway admission and wire ids remain unchanged. Enabling a dashed sibling during a live turn can redirect an unpinned request to that exact match before the connection rebuilds.

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --no-cache --project main src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts -t Copilot` failed two cases before the fix and passed all three afterward. With real Anthropic SSE `message_start` and `message_delta` events, ClaudeOwner confirms 42 used tokens, a 1000000 window and a 64000 output reservation before the first result. The non-streaming response also returns the alias, exact dotted addresses stay intact and the upstream id stays dotted.
- Regression — `node node_modules/vitest/vitest.mjs run --no-cache --project main src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/features/apiGateway/utils/__tests__/models.test.ts` passes for `copilot:claude-opus-5-5[1m]` across slots, exact address precedence and ambiguity rejection.
- Regression — Against a local mock, Claude Code 2.1.350 reports `claude-opus-5-5` and a 1000000 window for both the dotted id and the marked alias, stripping the marker before egress. `/model` displays `Opus 5.5` without a window suffix. Authenticated Copilot 1M requests and first-party subscriptions remain unverified.

# Agent Note: Preserve incremental gateway tool calls

Status: implemented

English | [中文](2026-11-29-gateway-protocol-conversion.zh.md)

## Problem

The three protocol adapters emitted client tool calls only after full arguments arrived. A long file write could leave Claude Code showing reply progress while the model was generating the file contents. The shared HTTP and object transports also waited for a complete call before opening a tool-first response.

## Decision

The upstream SDK adapter emits tool start and argument fragments when available. The gateway translates each fragment into the client protocol, and the first semantic tool frame opens the response. The complete SDK tool call confirms the arguments and closes the tool item. Providers that deliver complete calls still use the same output path. Responses retains message item and parallel tool history boundaries.

## Alternatives considered

- Emitting tool progress only after arguments validate would keep the tool invisible during long generations.
- Replacing streamed arguments on completion would send conflicting inputs to clients that append deltas.

## Consequences

Clients can show a pending tool before they can execute it. A completed input cannot silently replace bytes already sent. Responses requests carry their history in the body.

## Verification

- Regression — `proxyStream.stream.test.ts` and `objectStream.startup.test.ts` observe tool fragments with upstream paused before argument completion. `anthropicAgent.integration.test.ts` verifies the same timing from a Chat SSE upstream to the Anthropic SDK.
- Regression — `openResponsesPatch.test.ts` verifies that the generic Responses SDK produces the first fragment before receiving the completed item.
- Regression — `protocolFidelity.test.ts`, `emptyThinkingReplay.serialization.test.ts` and the request converter suites cover response item order and annotations, native stop sequences, signed blank thinking, JSON Schema, and attachments.

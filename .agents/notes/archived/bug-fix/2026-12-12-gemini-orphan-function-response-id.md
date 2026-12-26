# Agent Note: Pair Gemini function responses whose id matches no call

Status: implemented

English | [中文](2026-12-12-gemini-orphan-function-response-id.zh.md)

## Problem

The API gateway's Gemini stream emits `functionCall` parts with only `name` and `args` ([AiSdkToGeminiSse.ts](../../../../src/main/features/apiGateway/adapters/stream/AiSdkToGeminiSse.ts)). gemini-cli releases before its May 2026 change give the matching `functionResponse` a client-generated id, such as `read_file-1`, but do not write that id back to the call in history. [GeminiMessageConverter.ts](../../../../src/main/features/apiGateway/adapters/converters/GeminiMessageConverter.ts) keyed every id-bearing response by its id and paired id-less calls only through the per-name queue. The response therefore never reached its call: the tool part stayed at `input-available`, the result was dropped, and the model repeated the same tool call.

## Decision

When `toUIMessages` collects function responses, it first gathers the ids of every `functionCall` in the request. A response is keyed by id only when its id matches one of those calls. Any other response with a name joins the per-name FIFO queue, the same path id-less responses already use. Responses whose id matches a call keep exact id pairing, so parallel same-name calls with ids are unaffected.

## Alternatives considered

- Emitting a synthetic id on each `functionCall` in the gateway's SSE output: clients that do not echo history ids would still send mismatched responses, and ids derived per stream, such as `call_0`, can repeat across turns in one history and pair a response with the wrong call.
- Leaving the behavior and relying on newer gemini-cli releases: users on older releases keep looping on the same tool call with no gateway-side signal.

## Consequences

A response whose id matches no call is paired by name in document order, so a client that ids both sides consistently sees no change. A stray response whose id and name both match nothing stays unpaired, as before. Removing the call-id check would reintroduce the loop for every client that ids only the response.

## Verification

- Regression — `src/main/features/apiGateway/adapters/__tests__/GeminiMessageConverter.test.ts` sends an id-less `functionCall` followed by a `functionResponse` with a client-generated id and expects the tool part to reach `output-available` with the response output; on the pre-fix converter the part stays at `input-available`.

# Agent Note: CherryIN Chat Completions tool length limits

Status: implemented

English | [中文](2026-11-30-cherryin-tool-max-length.zh.md)

## Problem

CherryIN Chat Completions rejects a tool declaration containing `maxLength` above 10000 with HTTP 400. The strict-tool pass already removes that keyword, but non-strict tools can still send it and block an entire turn ([#25844](https://github.com/CherryHQ/cherry-studio/issues/25844)).

## Decision

On the resolved CherryIN Chat Completions route, remove an oversized `maxLength` from the outgoing non-strict tool schema when removal can safely relax the constraint. Name the tool and keyword when the value is invalid or removal could change the meaning of a negation, conditional test, exclusive union, reference, or `contains` subschema bounded by `maxContains`. Unrelated references can coexist with the removal when every reference is a direct pointer to an unchanged root definition.

## Alternatives considered

Clamping to 10000 can make a string schema unsatisfiable when its minimum exceeds 10000. Applying the ceiling to all providers would change valid schemas on routes without evidence of that limit.

## Consequences

The provider can generate a string beyond the original limit. MCP's original schema still validates arguments locally, and gateway callers continue to own validation for their tools.

## Verification

- Regression — `toolSchemaCompatibility.test.ts` exercises streaming through the CherryIN SDK adapter against a simulated HTTP 400 ceiling, preserves MCP validation, and covers malformed values, unsafe removal, and another provider's schema.
- Regression — `anthropicAgent.integration.test.ts` sends an explicit non-strict declaration through the production object gateway to a simulated CherryIN Chat Completions upstream that enforces the reported ceiling.

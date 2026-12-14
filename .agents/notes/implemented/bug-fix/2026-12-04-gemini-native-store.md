# Agent Note: Omit store from Gemini GenerateContent

Status: implemented

English | [中文](2026-12-04-gemini-native-store.zh.md)

## Problem

An assistant can carry a saved `store` parameter into a native Gemini request through custom body passthrough. Google rejects that field before generation. [Issue #25567](https://github.com/CherryHQ/cherry-studio/issues/25567) reports this rejection. The original request's parameter source is unknown.

## Decision

Filter the flat `store` parameter for the effective GenerateContent endpoint before wrapping the SDK fetch. The [GenerateContent contract](https://ai.google.dev/api/generate-content) has no such field. The filter preserves saved assistant settings and leaves existing OpenAI Responses storage policy in effect.

## Alternatives considered

Removing unsupported fields after a provider rejection would require sending a request that the endpoint cannot parse. The known field can be filtered before dispatch.

## Consequences

Gemini-specific custom body fields still pass through. No stored settings need migration.

## Verification

- Regression — `buildAgentParams.test.ts` captures a request from the real Google SDK with an intercepted fetch. Before the fix the native request includes `store: false`. With the fix it omits that field and retains the supplied Gemini safety settings.

# Agent Note: Drop Gemini tools whose references the Google adapter cannot resolve

Status: implemented

English | [中文](2026-12-13-gemini-unsupported-schema-reference.zh.md)

## Problem

Cherry pins `@ai-sdk/google@3.0.146`. Its `convertJSONSchemaToOpenAPISchema` resolves a `$ref` only through `getReferencedDefinition`, which accepts pointers to direct children of the root-level `$defs` or `definitions` and calls `throwUnsupportedReference` for everything else — a pointer into a definition, a pointer into `properties`, the root pointer, an external URI, a missing definition, an encoded slash, an invalid tilde escape, or a non-string `$ref`. That throws `UnsupportedFunctionalityError` while the request is being built, and `prepareFunctionDeclaration` only falls back to `parametersJsonSchema` when the error is a recursive-reference error, so any other unsupported reference propagated and failed the whole turn: one tool's schema made every other tool unusable, and the user saw an internal error instead of an answer.

Nothing upstream of the middleware filters such references. MCP tools reach the request with the server's raw JSON Schema, because `createMcpInputSchema` only normalizes the root object and attaches a compiled validator.

## Decision

The existing native-Gemini compatibility pass in `toolSchemaCompatibility` decides reachability with the adapter's own traversal and acceptance conditions: a node's own `$ref` plus `properties` / `items` / `allOf` / `anyOf` / `oneOf`, entering definitions only through a reference, with the same name decoding and escape rules. When a tool's reachable reference is one the adapter cannot resolve, the tool is dropped from that request instead of failing the turn. The schema is not rewritten or inlined, so the tool keeps validating against the declaration it was published with.

The degradation is announced rather than silent: main broadcasts `ai.tool_schema.dropped` to the main window only, and `useToolSchemaDroppedNotification` shows a `toast.warning` naming the skipped tools. Recursive references stay, because the adapter itself falls back to `parametersJsonSchema` for them, and so do broken definitions that no reference reaches. The existing `#/$defs` `anyOf` + `required` normalization is unchanged.

## Alternatives considered

- Inlining the local JSON Pointers that can be proven safe was rejected: the request schema and the schema the tool validates locally would diverge, and proving safety means re-deriving the adapter's sibling-merge and cycle behavior for every pointer shape rather than reusing its own acceptance rule.
- Hoisting the target to root `$defs` and rewriting the references was rejected: it renames what the model sees and collides with definitions the tool already owns, and it still cannot express an external URI, a non-string `$ref`, or a root that must not host `$defs`.
- Keeping the whole-turn failure and waiting for upstream SDK support was rejected: every request carrying one such tool stays unusable, and Cherry does not control when the pinned adapter changes.
- Patching or vendoring the dependency was rejected: `patches/@ai-sdk__google@3.0.146.patch` is version-pinned and already carries unrelated changes, and forking the adapter's reference semantics there would need re-verification on every bump while changing behavior for every consumer of the package.

## Consequences

A declaration the adapter cannot convert is invisible to the model for that turn, so the turn has one tool fewer. The decision is per request, so a tool of the same name and shape is skipped again on every later turn. The user sees one toast naming the skipped tools. The crash is gone, but the capability is lost, and the mirror of the adapter's traversal must be re-checked whenever the pinned `@ai-sdk/google` version moves.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/features/__tests__/toolSchemaCompatibility.test.ts`: catches a reference shape the adapter rejects failing the whole request instead of dropping only that tool, a reachable reference wrongly dropped, a recursive reference or an unreachable broken definition wrongly dropped, and the missing `ai.tool_schema.dropped` broadcast.
- Regression — `pnpm test:renderer src/renderer/windows/main/hooks/__tests__/useToolSchemaDroppedNotification.test.ts`: catches the main window losing the warning toast that names the skipped tools, including a regression in the localized title and description text.

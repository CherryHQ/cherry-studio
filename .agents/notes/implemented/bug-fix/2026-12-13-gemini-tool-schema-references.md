# Agent Note: Tool schema references in native Gemini requests

Status: implemented

English | [中文](2026-12-13-gemini-tool-schema-references.zh.md)

## Problem

The Google adapter accepts references to direct children of root `$defs` or `definitions`. A single tool that references a nested schema can stop the entire turn before the HTTP request (#27505).

## Decision

Promote resolvable local targets to named root definitions in the outgoing declaration. Keep the original tool validator. If the converter would encounter an unsupported reference, omit that tool for the request and publish a warning naming it. Keep declarations whose unsupported references appear only in fields the converter ignores.

Resolve pointers before restructuring nullable types. Skip tools when promotion would lose a nested resource scope or repeated expansion exceeds the local traversal limits. Recheck references exposed by inherited properties.

## Alternatives considered

Inlining can duplicate shared schemas and recurse indefinitely. Silently discarding tools would leave users unable to tell which capabilities are missing.

## Consequences

The model may answer without the omitted tool. A forced choice of that tool, or a required choice with no remaining tools, falls back to automatic selection. Notification failures are logged and the request proceeds. Recheck which schema fields the converter visits when upgrading the Google adapter.

## Verification

- Regression — `toolSchemaCompatibility.test.ts` exercises the pinned adapter with simulated HTTP responses, including nested pointers, missing targets, retained tools, forced choices and warning delivery failures. The reporter’s exact schema and a live Gemini response were unavailable.

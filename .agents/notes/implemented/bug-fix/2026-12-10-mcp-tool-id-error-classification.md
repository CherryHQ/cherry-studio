# Agent Note: MCP tool-id mentions are not MCP connection failures

Status: implemented

English | [中文](2026-12-10-mcp-tool-id-error-classification.zh.md)

## Problem

`isMcpErrorMessage` in `src/shared/utils/errorCategory.ts` matched the bare substring `mcp_` anywhere in the joined error text. MCP function-call tools are namespaced `mcp__server__tool`, so any error mentioning such a tool classified as `mcp`.

CherryIN Chat Completions tool-schema normalization (`src/main/ai/runtime/aiSdk/params/features/toolSchemaCompatibility.ts`) rejects unsafe `maxLength` values before any provider or MCP round-trip with `Tool "<name>" has a maxLength ... cannot be removed safely.` When the tool came from an MCP server, the renderer mapped that local validation failure to `error.diagnosis.mcp` ("MCP server connection failed, check if service is running") with the MCP settings recovery action, instead of surfacing the schema message ([#26754](https://github.com/CherryHQ/cherry-studio/issues/26754)).

## Decision

Narrow `isMcpErrorMessage` so a tool id alone never implies an MCP failure:

- Return `false` for tool-schema normalization wordings (`cannot be removed safely`, `has an invalid maxlength`), even if the text also contains an MCP id.
- Keep the existing unconditional MCP signals (`mcp server`, `mcp connection`, `mcp error`, `mcp timeout`, `mcp transport`, `mcp client`, `mcp:` / `[mcp]` prefixes).
- Treat a bare `mcp_` id as MCP only when accompanied by failure semantics (`fail`, `timeout`/`timed out`, `connection`, `transport`, `unavailable`, `disconnected`, `refused`, `reset`, `closed`, `not connected`, `error`).

This keeps the fix in the shared classifier so main-process diagnostics, the renderer toast, and AI diagnosis context agree. Related CherryIN length-limit behavior stays owned by [2026-11-30-cherryin-tool-max-length](2026-11-30-cherryin-tool-max-length.md); this note owns only the error-category mapping.

## Alternatives considered

- Add a `bad_request` precedence for schema messages in `classifyErrorCategory` without touching the matcher: rejected because `buildContextHint` in `src/renderer/utils/errorDiagnosis.ts` shares `isMcpErrorMessage`, and status-less local rejections should match the non-MCP tool path (`unknown` without status, `bad_request` with HTTP 400) rather than diverge from it.
- Drop the `mcp_` branch entirely: rejected because genuine transport failures that only carry a tool id (for example `mcp__s__t failed to connect: ECONNREFUSED`) would lose the MCP diagnosis.
- Match unconditional `mcp tool` / `mcp operation` phrases too: rejected to keep the change minimal; existing MCP branches already cover server/connection/timeout/transport/client failures, and new unconditional phrases risk fresh false positives on validation text.

## Consequences

MCP tool schema rejections now classify like non-MCP tool rejections: `unknown` with the schema text as the title when no HTTP status is present, `bad_request` with the provider-settings path when the gateway normalizes to HTTP 400. Genuine MCP failures that name a server, connection, timeout, transport, client, error, or a tool id plus failure semantics still classify as `mcp`.

## Verification

- Regression — `pnpm exec vitest run --project shared src/shared/utils/__tests__/errorCategory.test.ts src/shared/ai/__tests__/executionFailure.test.ts --silent`: 303 passed, including new #26754 cases for unsafe `oneOf`/reference/invalid `maxLength` with `mcp__*` names, non-MCP parity, genuine MCP failures with tool ids, and bare tool mentions.
- Regression — `pnpm exec vitest run --project renderer src/renderer/utils/__tests__/errorClassifier.test.ts src/renderer/services/__tests__/toast.test.ts --silent`: 190 passed.
- Regression — `pnpm exec vitest run --project main src/main/ai/runtime/aiSdk/params/features/__tests__/toolSchemaCompatibility.test.ts --silent`: 103 passed, schema message unchanged.
- `pnpm exec oxfmt --check` and `pnpm exec oxlint --deny-warnings` pass on the changed files.

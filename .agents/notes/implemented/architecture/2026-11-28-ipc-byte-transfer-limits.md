# Agent Note: Bound IPC byte transfers with shared size caps

Status: implemented

English | [中文](2026-11-28-ipc-byte-transfer-limits.zh.md)

## Problem

Several renderer-to-main byte transfers cross IPC via structured clone with no size limit, forcing both processes to hold full copies simultaneously and multiplying peak memory: MCP `.dxt`/`.mcpb` package uploads (`mcp.package.upload_dxt` / `upload_mcpb`), the `bytes` branch of `file.batch_create_internal_entries`, pathless clipboard images via the legacy `File_Write` channel, and `file.write_if_unchanged` payloads. Only the MCP service had a main-side cap (100 MiB, enforced after the clone); the route schemas and renderer call sites had none.

## Decision

Enforce three layers from one shared contract in `src/shared/ipc/limits.ts`: `MCP_PACKAGE_UPLOAD_MAX_BYTES` (100 MiB, unchanged behavior), `FILE_IPC_MAX_BYTES_PER_ENTRY` (50 MiB), and `FILE_IPC_MAX_BATCH_BYTES_TOTAL` (100 MiB).

- Renderer pre-checks `file.size` / `blob.size` before `arrayBuffer()` (package modal, composer paste, translate paste, send-time parts, notes editor), so oversized payloads never enter IPC; user-facing toasts carry the MiB limit.
- Zod route schemas reject oversized buffers main-side (`package exceeds max size`, `bytes exceed max size`, `batch bytes exceed max size`, plus a base64 length cap). This also covers the legacy `File_CreateInternalEntry` channel, which parses the same schema.
- Main-side backstops for schema-less channels: `FileStorage.writeFile` rejects over-cap payloads, and `validatePackageUploadPayload` keeps the 100 MiB check.

The caps admit all legitimate traffic: 4K screenshots are 1–3 MB, compressed note images are smaller, `path` / `url` branches are unaffected, and 50 MiB per entry still allows large photos while the batch total bounds 100-item calls.

## Alternatives considered

- Chunked transfer with per-chunk ack backpressure: over-engineering while every caller fits the caps; the chat main path already uses small paginated objects.
- Renderer-to-main path handoff for packages (main reads the file directly): avoids the copy the way PDF preview's `?url` pattern does, but packaged files from drag/drop lack a reliable disk path in every window; kept as a future optimization.
- Lowering the MCP cap to ~50 MiB: rejected as a breaking change against the already-shipped 100 MiB service behavior.

## Consequences

Oversized uploads and pastes fail fast with explicit errors instead of transient multi-hundred-MiB memory peaks. Schema validation still runs after deserialization, so it cannot prevent the clone — renderer pre-checks are the load-bearing layer for memory, while schemas and services guard correctness against untrusted callers. Raising a cap means updating one constant; lowering one may strand callers that fit today.

## Verification

- AC1 — MCP package uploads over 100 MiB are rejected at the schema, service, and renderer pre-check (verification: unit + renderer: `ipcLimits.test.ts`, `McpPackageService.test.ts`)
- AC2 — Batch entry `bytes`/`base64` payloads are bounded per entry (50 MiB) and per batch (100 MiB) (verification: unit: `ipcLimits.test.ts` including the 3 x 40 MiB over-total case)
- AC3 — Over-cap clipboard pastes never reach IPC and surface an explicit toast (verification: renderer: `pasteHandling.test.ts`, `buildFileParts.test.ts`; `FileStorage.test.ts` for the main-side `writeFile` backstop)
- Regression — `pnpm typecheck:web`, `pnpm typecheck:node`, `oxlint --deny-warnings`, `eslint`, `oxfmt --check`, and `pnpm i18n:check` pass; handler, FileManager, Translate, and Files suites show no behavior change for in-cap payloads

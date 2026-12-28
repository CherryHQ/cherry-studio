# Agent Note: Bound IPC byte transfers with shared size caps

Status: implemented

English | [中文](2026-11-28-ipc-byte-transfer-limits.zh.md)

## Problem

Several renderer-to-main byte transfers cross IPC via structured clone with no size limit, forcing both processes to hold full copies simultaneously and multiplying peak memory: MCP `.dxt`/`.mcpb` package uploads (`plugin.install.preview_archive`, formerly `mcp.package.upload_dxt` / `upload_mcpb` before the skill-MCP plugin migration), the `bytes` branch of `file.batch_create_internal_entries`, pathless clipboard images via the legacy `File_Write` channel, and `file.write_if_unchanged` payloads. Only the package service had a main-side cap (100 MiB, enforced after the clone); the route schemas and renderer call sites had none.

## Decision

Enforce three layers from one shared contract in `src/shared/ipc/limits.ts`: `MCP_PACKAGE_UPLOAD_MAX_BYTES` (100 MiB, unchanged behavior), `FILE_IPC_MAX_BYTES_PER_ENTRY` (50 MiB), and `FILE_IPC_MAX_BATCH_BYTES_TOTAL` (100 MiB).

- Renderer pre-checks `file.size` / `blob.size` before `arrayBuffer()` (package modal, composer paste, translate paste, send-time parts, notes editor), plus allocation-free UTF-8 bytes via `exceedsUtf8ByteLimit` (early exit, no `TextEncoder.encode` buffer) for long-text-as-file pastes, so oversized payloads never enter IPC; user-facing toasts carry the MiB limit.
- Zod route schemas reject oversized buffers main-side with a clear error. `base64` uses decoded bytes (padding-subtracted, same helper for per-entry and batch-total) so a 50 MiB + 1 byte image is rejected and an exactly-100 MiB padded-base64 + binary mix is accepted. `file.write_if_unchanged` caps only `entry` handles (internal attachments); `path` handles (user documents) are exempt so folder-mode Export repairs of image-heavy Markdown preserve the version-checked rewrite. The same entry schema backs the `file.create_internal_entry` and `file.batch_create_internal_entries` IpcApi routes.
- Main-side backstops for schema-less channels: `FileStorage.writeFile` caps binary and string payloads only for clipboard-owned temp writes (inside `tempDir` with the `temp_file_*` prefix — a Notes document named `temp_file_archive.md` outside `tempDir` is not capped); Notes imports, configured-directory Export writes, and folder-mode export image assets (user files outside temp) bypass the cap for both payload kinds. `validateArchiveUploadPayload` enforces the same shared `MCP_PACKAGE_UPLOAD_MAX_BYTES` (no independent service constant to keep in sync), with a matching `plugin.install.preview_archive` schema refine.

User documents legitimately exceed 50 MiB (4K screenshots are 1–3 MB, but a Markdown export with four distinct 10 MiB embedded images exceeds the cap and remains supported via the save dialog, Notes import, and Export repair), and so do folder-mode export image assets: an inline image over 50 MiB (e.g. an MCP `generate_image` data URL) is written as an asset next to the exported .md rather than dropped; `path` / `url` branches are unaffected, and 50 MiB per entry still allows large photos while the batch total bounds 100-item calls.

## Alternatives considered

- Chunked transfer with per-chunk ack backpressure: over-engineering while every caller fits the caps; the chat main path already uses small paginated objects.
- Renderer-to-main path handoff for packages (main reads the file directly): avoids the copy the way PDF preview's `?url` pattern does, but packaged files from drag/drop lack a reliable disk path in every window; kept as a future optimization.
- Lowering the MCP cap to ~50 MiB: rejected as a breaking change against the already-shipped 100 MiB service behavior.

## Consequences

Oversized clipboard and attachment uploads fail fast with explicit errors instead of transient multi-hundred-MiB memory peaks, while user files (Notes imports, configured-directory exports, folder-mode export image assets, Export dangling-link repairs) preserve their supported inputs. `buildFileParts` screens every blob size before the first `createInternalEntry` so a mixed valid-path + over-cap-blob send leaves no unreferenced residue. Schema validation still runs after deserialization, so it cannot prevent the clone — renderer pre-checks are the load-bearing layer for memory, while schemas and services guard correctness against untrusted callers. Raising a cap means updating one constant; lowering one may strand callers that fit today.

## Verification

- AC1 — MCP package uploads over 100 MiB are rejected at the schema, service, and renderer pre-check (verification: unit + renderer: `ipcLimits.test.ts` for the `plugin.install.preview_archive` refine, `archive.test.ts` for the shared-constant service backstop, and `AddMcpServerModal.test.tsx` for the renderer pre-check — an over-limit `.dxt` selection toasts `packageTooLarge` with zero `arrayBuffer()` reads and zero preview IPC calls)
- AC2 — Batch entry `bytes`/`base64` payloads are bounded per entry (50 MiB) and per batch (100 MiB), with padding-consistent decoded sizing (50 MiB + 1 byte rejection, exactly-100 MiB padded mix acceptance, entry-only `write_if_unchanged` with path repair allowance) (verification: unit: `ipcLimits.test.ts` including the 3 x 40 MiB over-total case)
- AC3 — Over-cap clipboard pastes (images, blobs, and long-text UTF-8 counted without a full encode, with `TextEncoder.encode` never called on the oversized path) never reach IPC and surface an explicit toast; mixed valid-path + over-cap-blob sends create zero entries (verification: renderer: `pasteHandling.test.ts`, `buildFileParts.test.ts`; `FileStorage.test.ts` for the scoped `writeFile` backstop: binary and strings capped only for clipboard temp writes inside `tempDir`, including an oversized binary folder-mode export asset and an oversized `temp_file_*` Notes filename allowed outside temp, with the same shapes rejected inside temp)
- AC4 — Large Markdown repair preserves link stripping with version + contentHash intact, and oversized folder-mode image assets outside temp are not capped (verification: renderer: `markdownImageExport.test.ts` large-document repair; `ipcLimits.test.ts` path-handle allowance; `FileStorage.test.ts` oversized binary asset outside temp)
- Regression — `pnpm typecheck:web`, `pnpm typecheck:node`, `oxlint --deny-warnings`, `eslint`, `oxfmt --check`, and `pnpm i18n:check` pass; handler, FileManager, Translate, and Files suites show no behavior change for in-cap payloads

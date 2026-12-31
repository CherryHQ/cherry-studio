# Agent Note: MCP JSON and batch assistant export

Status: implemented

English | [中文](2026-11-03-mcp-and-assistant-export.zh.md)

## Problem

Users can import MCP configuration and assistant preset arrays, but cannot export MCP configuration or select multiple assistants for one export. Name-keyed MCP files can silently lose duplicate or unsupported keys. The assistant catalog's first page is not a complete export source.

## Decision

Add renderer-only export actions using existing reads and native file saving. MCP export uses the complete list, excludes built-in and in-memory servers, explicitly projects importable configuration, preserves credentials and local package paths, normalizes missing transport types, and validates both schema and cardinality. `__proto__` refuses the entire export before Save. Server names are display labels, not identity, so eligible servers that share a name are exported under distinct keys: the first keeps its name, each later one takes the first `<name>-<n>` key that is neither used nor another exported server's name, and every entry keeps its original `name` field so import recreates separate servers with the same label.

Batch assistant export loads fresh pages until the complete non-trashed list is available. A dialog defaults all IDs to selected, keeps hidden selections during independent search, and supports selecting or deselecting the entire list. Resolve groups successfully and fetch ordered prompts only for selected assistants; any unresolved group or read failure prevents saving. Save selected records in fetched order as one legacy preset array, with a UTF-8 size limit of 5,242,880 bytes. Cancellation and failure retain selection; only a returned path closes the dialog and announces success. Opening epochs prevent stale reads or saves from changing a later opening.

The note stays `proposed`; this PR does not claim an Approval on a Spec head.

## Alternatives considered

- Refusing the export when names repeat would leave no way to back up a configuration once duplicate names are allowed. Suffixing only the file key changes no stored name; clients that read the key as the name see the suffix.
- Exporting a subset or changing import semantics would conceal data loss.
- Redacting credentials or bundling package files would introduce a different transfer contract.
- Reusing the catalog page would omit assistants beyond 500 and inherit unrelated filters.
- Changing single export or import would broaden compatibility work beyond these two actions.

## Verification

- AC1 — `src/renderer/utils/mcpTransfer.ts` projects mixed-transport MCP configurations through the import schema while preserving names, URL aliases, and local package paths; covered by `src/renderer/utils/__tests__/mcpTransfer.test.ts`.
- AC2 — `src/renderer/utils/mcpTransfer.ts` assigns collision-free `<name>-<n>` export keys for duplicate server names, preserves original `name`, rejects `__proto__` before saving, and keeps case-distinct names and `constructor`; covered by `src/renderer/utils/__tests__/mcpTransfer.test.ts` (updated in PR #26233).
- AC3 — `src/renderer/utils/mcpTransfer.ts` preserves stored credentials and explicit `false`, `0`, `""`, and empty collection fields; covered by `src/renderer/utils/__tests__/mcpTransfer.test.ts`.
- AC4 — `src/renderer/hooks/resourceCatalog/useResourceCatalogController.ts` and `src/renderer/pages/extensions/plugins/PluginsSettings.tsx` exclude built-in/in-memory servers and export the full list independent of search filters; covered by `src/renderer/hooks/resourceCatalog/__tests__/useResourceCatalogController.test.tsx` and `src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx`.
- AC5 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` loads all pages beyond 500 with opening-epoch stale-completion guards; covered by `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx`.
- AC6 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` exports selected assistants in fetched order with resolved groups and ordered prompts, aborting save on group/prompt failure; covered by `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx`.
- AC7 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` supports default-all ID selection, select/deselect all, hidden search selections, cancellation, and retry; covered by `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx`.
- AC8 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` enforces the 5,242,880 UTF-8 byte cap before saving while permitting exact equality; covered by `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx`.
- AC9 — Existing single-assistant export and MCP/assistant import contracts remain covered by `src/renderer/hooks/resourceCatalog/__tests__/useResourceCatalogController.test.tsx` and `src/renderer/utils/__tests__/mcpTransfer.test.ts`.
- AC10 — Renderer locale catalogs (`src/renderer/i18n/locales/*.json`) and bilingual docs (`docs/dev/i18n/` / paired Agent Note) include all export strings and guide updates.
- AC11 — Native Save/cancel dialog wiring and keyboard accessibility in `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` and `src/renderer/hooks/resourceCatalog/useResourceCatalogController.ts` are covered by renderer unit tests; live Electron acceptance was not re-run in this verification.

## Consequences

Files contain credentials and must be shared carefully. Package paths do not transport binaries or files. Existing assistant import rejects empty prompts; export does not invent content or promise universal round-trip. Concurrent reads are not an atomic snapshot. Native dialogs, destination dependencies and Windows behavior require runtime measurement. No main-process, IPC, DataApi, schema or migration changes are proposed.

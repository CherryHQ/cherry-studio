# Agent Note: Deterministic knowledge base health report with new-finding diffs

Status: proposed

English | [中文](2026-12-31-kb-health-report.zh.md)

## Problem

After bulk imports a knowledge base accumulates silent debt — failed items, never-indexed items, exact duplicate documents, stale URL snapshots, empty folders. Item status exists per document, but there is no base-level view, and status alone can mislead (#23272: a folder stuck in "error" while every child is green). Users discover debt only when search behaves oddly. Issue #31384 asks for steps 1–2: a deterministic per-base health report plus a diff that surfaces only new findings. The bounded maintenance pass (step 3, write path) is deliberately a follow-up.

## Current behavior and evidence

- Per-item lifecycle states exist (`KnowledgeItemStatusSchema` in `@shared/data/types/knowledge`) and the UI polls them (`useKnowledgeItems`), but nothing aggregates them for a base.
- Duplicate detection needs no new computation: each material's `content_hash` (sha256 of indexed text) is persisted and indexed (`material.current_content_hash` + `material_content_idx`, `pipeline/vectorstore/indexStore/schema.ts`), and every base owns a separate index DB (`meta.base_id`) — a duplicate scan is one SELECT, base-scoped by construction.
- URL snapshots record their capture moment as the OKF frontmatter `timestamp` written by `serializeOkfFrontmatter` (`urlSnapshot.ts`); no reader exists for it outside the indexing strip.
- Report-worthy primitives already live behind `KnowledgeService` (facade over `KnowledgeQueryService`/`KnowledgeItemService`); renderer reach for runtime operations is the IpcApi request pattern (`src/shared/ipc/schemas/knowledge.ts` + `src/main/ipc/handlers/knowledge.ts`).

## Bounded context and domain model

- **Health scan** — a pure read over existing rows, index files and snapshot headers, returning deterministic findings; same data in, same findings out, no LLM, no network, no re-hash.
- **Finding** — one addressable issue: `kind` (failed / unindexed / duplicate_content / stale_snapshot / empty_folder), subject ids, human label, optional `ageDays`, and a stable `fingerprint` (`kind:sorted-subject-ids`).
- **Report** — the latest scan result for a base (`baseId`, `scannedAt`, `staleDays`, findings), persisted under the base's `.cherry/` control dir (the same dir that holds `index.sqlite`, unreachable as material by schema CHECK).
- **Baseline diff** — findings whose fingerprint is absent from the previously stored report; this is what the UI marks "New". The stored report itself is the baseline: no history table in v1.
- **Snapshot aging** — reading a URL snapshot's frontmatter `timestamp` and comparing it to the scan clock; a snapshot the reader cannot understand is never reported stale (absence of evidence is not evidence of staleness).

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Pure scan and diff logic | `health/healthScan.ts` (main) | Functions over collected inputs; zero I/O, fully unit-testable |
| Snapshot timestamp parsing | `health/snapshotAging.ts` | Tolerant reader of the writer's format; no inverse guarantee touched |
| Duplicate query | `KnowledgeIndexStore.listDuplicateContentGroups()` | SELECT over `material_content_idx`; read method on an existing owner |
| Data collection + report storage | `KnowledgeHealthService` | Reads only; report write is a control-dir artifact, not knowledge content |
| Cross-process contract | `knowledge.get_health_report` / `knowledge.scan_health` in the IpcApi schemas | Renderer never touches the filesystem or sqlite directly |
| Health view | `panels/health/KnowledgeHealthPanel` via a detail-header drawer | Reads the stored report on open, triggers scan on demand |

## Invariants

- A scan changes nothing in the knowledge domain: item rows, index DB, snapshot bytes and material files are identical before and after (the only write is the report artifact itself).
- Re-scanning an unchanged base yields an empty new-findings list.
- An empty or never-indexed base scans to zero findings rather than an error.
- The report is the single stored artifact per base (`health.json` under `.cherry/`), validated against its schema on read; a malformed report reads as "no baseline", not a crash.
- The staleness threshold has exactly one default (`KNOWLEDGE_HEALTH_DEFAULT_STALE_DAYS = 90`); callers may override per scan but no other constant may restate it.
- Items in flight (processing/reading/embedding) are not reported: the scan cannot tell a running job from an abandoned one without job-manager state, and a false alarm erodes trust in the panel.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Base not found | Not-found error through the standard DataApi error factory | Refresh the base list |
| Base without an index store (never embedded) | Duplicate arm silently returns nothing; other arms still run | Open the base's settings to enable embedding |
| Snapshot file missing or unreadable at scan time | No stale finding for that item (a missing file is already visible as item state) | None needed |
| Report file absent or malformed | Panel opens with "not scanned yet"; first scan becomes the baseline | Re-scan |
| Scan throws mid-way (disk/lock) | The IPC call rejects; the previous stored report stays untouched | Rescan |
| Re-add of a previously duplicated document | Same fingerprint as before → not flagged as "New" (it was already known) | — |

## Falsifiable assumptions and revisit conditions

- **File-per-base report beats a DB table.** The report is a portable control artifact, not queryable business data; revisit when step 3 needs machine queries over many bases.
- **Baseline = last report only, no history or user-archived findings.** Revisit if the "New"-only noise cut proves too coarse and users ask to dismiss individual findings permanently.
- **Idle leaf items are the safe "interrupted" signal.** Revisit by joining JobManager queue state once a reliable active-run signal exists.
- **90 days is a sane default staleness window for clippings.** Revisit with usage data; the value is a single overridable parameter.

## Alternatives considered

- **LLM "review the base" on demand.** Rejected (issue): nondeterministic, token-expensive, re-scans everything every time; the deterministic scan gives comparable findings at near-zero cost.
- **Rely on the per-item status list.** Rejected: status is per document, debt is a base-level property, and #23272 shows status alone can be wrong.
- **Store reports in a new DB table.** Rejected for v1: schema migration cost for data no other code queries yet; the control-dir file survives base restore/relocation with the folder.
- **A dedicated Health tab (new route).** Rejected for v1: the drawer mirrors the existing Recall Test affordance with far less navigation-state impact; promotion to a tab is a UI follow-up.
- **Auto-fix (merge duplicates / refresh stale) in the same PR.** Deliberately excluded: step 3 touches the write path and is scoped as a follow-up to keep this slice reviewable.

## Proposal

1. Add a read-only health module under `src/main/features/knowledge/health/`: pure scan (`healthScan.ts`), tolerant snapshot-aging reader (`snapshotAging.ts`), stored report IO with schema-validated reads (`healthReport.ts`), and an orchestrating `KnowledgeHealthService`.
2. Add `listDuplicateContentGroups()` to `KnowledgeIndexStore` as a read-only SELECT over the existing indexed `current_content_hash`.
3. Expose the contract through two IpcApi routes: `knowledge.get_health_report` (read the stored report) and `knowledge.scan_health` (scan, store, return `{report, newFindings}`).
4. Surface a Health drawer on the base detail page (detail-header button mirroring Recall Test) that opens with the stored report and marks fingerprint-new findings.
5. Keep the staleness default at 90 days in one exported constant.

## Compatibility and migration

No schema migration and no write path changes: new IpcApi routes are additive, the report file lives in the base control dir (excluded from material reads by existing CHECK), and older builds simply ignore that file. Item states are read, never rewritten. Step 3 of the issue (maintenance batches) can land on top of this report shape unchanged.

## Acceptance criteria

- AC1 — A base with a failed item, two byte-identical documents, an over-threshold URL snapshot and an empty folder produces one finding per category, each carrying subject ids and a readable label (verification: unit)
- AC2 — Scanning an empty or never-indexed base returns zero findings and does not throw (verification: unit)
- AC3 — Re-scanning an unchanged base returns an empty new-findings list; adding one new duplicate after a scan flags exactly that finding as new (verification: unit)
- AC4 — The report survives application restarts (stored under the base control dir, schema-validated on read, malformed content reads as absent) (verification: unit)
- AC5 — A scan leaves item rows, the index DB and snapshot files byte-identical (read-only proof) (verification: unit)
- AC6 — The staleness window defaults to a single exported 90-day constant and a per-scan override does not restate it (verification: unit | docs gate)
- AC7 — The Health drawer renders the stored report on open and badges only fingerprint-new findings after a rescan (verification: renderer)

## Risks

- "Interrupted indexing" is approximated by `idle` leaves; in-flight jobs are intentionally silent, so a wedged processing item is not yet caught — revisit conditions above.
- Duplicate groups are reported by material ids; users recognize sources, so the label joins snapshot paths — a mis-join would confuse, pinned by AC1.
- The panel invites manual cleanup one finding at a time until step 3 lands; without bounded maintenance passes some users may scan repeatedly without acting.

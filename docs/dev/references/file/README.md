---
description: Entry point for current FileManager, directory-tree, cleanup, watcher, and directory-search references
sources:
  - src/main/services/file
  - src/main/ipc/handlers/file.ts
  - src/shared/data/types/file.ts
---

# File Reference

English | [中文](README.zh.md)

The file domain covers persistent managed entries, filesystem-backed IPC, live directory trees,
background cleanup, and the legacy directory-listing/search surface. Start with the module
architecture for ownership and transport selection; use the narrower documents for implementation
contracts.

## Invariants

- `INV-FILE-01` — External file mutations and path-based edits reject any path or symlink target that overlaps Cherry Studio's managed storage root, preventing callers from corrupting managed files directly. (Enforced by: `src/main/services/file/utils/__tests__/managedStorageGuard.test.ts`, `src/main/services/file/__tests__/FileEditService.test.ts`)
- `INV-FILE-02` — `FileEditService` serializes competing writes to the same target and rejects saves against retargeted symlinks or rebound entry leases. (Enforced by: `src/main/services/file/__tests__/FileEditService.test.ts`)
- `INV-FILE-03` — `FileObservationService` shares native watch scopes across independent consumers, replays invalidations across open/activate boundaries, reports coverage loss, and closes native scopes only after the final consumer releases. (Enforced by: `src/main/services/file/__tests__/FileObservationService.test.ts`)
- `INV-FILE-04` — Unreferenced entry cleanup retires only unreferenced internal managed entries after waiting for in-flight writes while preserving referenced entries and user-owned external files; `DirectoryTreeManager` enforces per-`treeId` snapshot-baseline activation and bounded pending mutation buffers. (Enforced by: `src/main/services/file/internal/entry/__tests__/unreferencedCleanup.test.ts`, `src/main/services/file/tree/__tests__/DirectoryTreeManager.protocol.test.ts`)

| Document | What it covers |
|---|---|
| [File Module Architecture](./architecture.md) | Ownership, current shared types, DataApi/IpcApi split, legacy preload surface, and business references |
| [FileManager Architecture](./file-manager-architecture.md) | Storage, entry lifecycle, atomic writes, external liveness, watcher, caches, and orphan sweeps |
| [File Observation](./file-observation.md) | Native scope ownership, independent file subscriptions, invalidation and recovery |
| [File Editing Sessions](./file-editing.md) | Independent draft ownership, conditional saves, revalidation, and retained draft recovery |
| [Directory Tree Architecture](./directory-tree.md) | Builder/manager ownership, snapshot activation, mutation stream, renderer mirror, and cleanup |
| [File Entry Cleanup](./file-entry-cleanup.md) | Policy-based scan that reclaims old unreferenced automatic entries |
| [Upload Integrity](./upload-integrity.md) | Native mobile SHA-256, verified completion, recovery, and release acceptance |
| [Fuzzy Search for Directory Listings](./fuzzy-search.md) | Legacy listing modes, ripgrep-backed fuzzy matching, ranking, exclusions, and errors |

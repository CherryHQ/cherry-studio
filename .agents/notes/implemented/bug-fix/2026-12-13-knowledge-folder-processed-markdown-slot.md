# Agent Note: Reserve processed-markdown names during folder import

Status: implemented

English | [中文](2026-12-13-knowledge-folder-processed-markdown-slot.zh.md)

## Problem

A knowledge base with a document processor converts each `.pdf` into a `.md` beside it, at the path `getProcessedMarkdownRelativePath` returns. Single-file import reserves that path through `reserveImportedFileRelativePath`, so a `paper.md` imported next to `paper.pdf` is stored as `paper_1.md`.

Folder import in [directory.ts](../../../../src/main/features/knowledge/pipeline/sources/directory.ts) copied each file to its tree path without that reservation. For a folder holding `paper.pdf` and `paper.md` side by side, the two leaves were stored at `<prefix>/paper.pdf` and `<prefix>/paper.md`.

When [KnowledgeIngestionService.ts](../../../../src/main/features/knowledge/ingestion/KnowledgeIngestionService.ts) scheduled the PDF, `assertKnowledgeRelativePathNotReserved` threw `Knowledge file already exists: <prefix>/paper.md`. [prepareRootJobHandler.ts](../../../../src/main/features/knowledge/tasks/prepareRootJobHandler.ts) then marked every leaf not yet scheduled as failed and rethrew. The job retried up to three times, and each attempt first purged the previous attempt's leaves, including any already indexed. The folder always ended as failed.

## Decision

`expandDirectoryOwnerToTree` takes the base's `fileProcessorId` and keeps one set of claimed paths for the whole expansion. Each file's path goes through `reserveImportedFileRelativePath`. When `needsProcessedArtifactReservation` says the processor will convert the file, its processed-markdown path is reserved as well.

The prepare-root job reads the processor from the base when it pins the directory prefix, and passes it to the expansion.

## Alternatives considered

- Writing the processed output under a different name, such as `paper.pdf.md`: this changes the processed-artifact path that existing items and the indexer rely on.
- Skipping the colliding `.md`: this silently drops a file the user picked.
- Failing only the PDF instead of the whole folder: the PDF still cannot be indexed, and the only fix left to the user is renaming the source file.

## Consequences

Paths are claimed first come, first served in scan order, the rule single-file import already follows:

- If the scan reaches `paper.md` first, the PDF is stored as `paper_1.pdf` and its output as `paper_1.md`.
- Otherwise the markdown file is stored as `paper_1.md`.

Scan order comes from `readdir` and can differ between filesystems. The reservation uses the processor configured when the folder is expanded.

Removing the reservation brings back the whole-folder failure.

## Verification

- Regression — `src/main/features/knowledge/pipeline/sources/__tests__/directory.test.ts` expands a folder holding `paper.pdf` and `paper.md` with a processor set. Using the same reserved-path set that scheduling checks, it asserts that no other leaf occupies the PDF's processed-markdown path. Without the reservation the assertion fails.
- Regression — `src/main/features/knowledge/tasks/__tests__/prepareRootJobHandler.test.ts` checks that the prepare-root job passes the base's processor to the expansion.

# Agent Note: Fail local-document OCR loudly instead of indexing empty markdown

Status: implemented

English | [中文](2026-12-01-local-document-ocr-empty-result.zh.md)

## Problem

A scanned PDF whose pages all need OCR could complete local document processing with an empty markdown artifact. Knowledge indexing then failed later with only `empty_indexable_text` (`Knowledge item produced no indexable text; failing indexing`), hiding whether rendering, recognition, or the OCR model was at fault (#24551).

## Decision

`ocrPdfPagesToMarkdown` counts rendered and recognized pages. A partially renderable document still indexes the pages that rendered; a document with zero recognized pages throws a component-level error naming `rendered/total` and `recognized/total` and pointing to Settings → Local Models → OCR. Missing-model `prepare` copy now states that System OCR language settings do not affect local document parsing (PaddleOCR). `index-documents` keeps throwing the stable `empty_indexable_text` code and logs item type, processor, material path, and text sizes for the residual direct-index path.

## Alternatives considered

- Keep returning `""` and improve only the indexing error: the indexing layer no longer knows page-level OCR outcomes, so the actionable cause stays lost.
- Add a new `KnowledgeItemErrorCode` for OCR-empty: a free-form processor error already surfaces through `check-file-processing-result`, avoiding enum, migration, and 20-locale churn for the same user-visible text.
- Fail on the first unrenderable or empty page: a mixed scan with one bad page would lose all readable pages instead of indexing the rest.

## Consequences

All-empty OCR now fails the file-processing task with an actionable message; reindex re-runs the processor (`forceFileReprocess`) rather than reusing an empty artifact. Partial OCR output behavior is unchanged. Log volume grows by one warn per unrenderable page plus one summary warn on total failure.

## Verification

- Regression — `pnpm vitest run src/main/features/fileProcessing/processors/localDocument/__tests__/handler.test.ts src/main/features/knowledge/tasks/__tests__/indexDocumentsJobHandler.test.ts --silent`: 2 files, 56 tests passed, including the 15-page all-empty OCR and all-unrenderable cases.
- Regression — `pnpm oxlint src/main/features/fileProcessing/processors/localDocument/pdfPageOcr.ts src/main/features/fileProcessing/processors/localDocument/documentToMarkdown/handler.ts src/main/features/knowledge/tasks/indexDocumentsJobHandler.ts --deny-warnings`: passed.
- Regression — `pnpm docs:check-notes`: Agent Note format OK.

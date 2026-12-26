# Agent Note: Convert scanned PDFs with the default document processor

Status: implemented

English | [中文](2026-11-22-agent-scanned-pdf-conversion.zh.md)

## Problem

Agent `to_markdown` uses AnyDoc for local conversion. A scanned PDF can fail with `needsOcr`, and a mixed PDF can yield incomplete text when a page lacks a text layer. Cherry Studio already lets users select a default document processor. Agents need the selected document processor to convert PDFs that require OCR.

## Decision

Use AnyDoc for ordinary documents and PDFs with text on every page. For a PDF with a textless page, or one for which AnyDoc returns `needsOcr`, send the complete PDF through the user's current default **Document processing** processor. Use the existing `FileProcessingService` task contract for processor selection, execution, cancellation, and results. The **OCR** setting applies to image recognition. If the document processor is unset or unavailable, tell the user what to configure. Surface other conversion errors directly.

Use the existing default for both local and remote document processing. A remote processor receives the document directly when selected. The settings page describes use by knowledge bases and Agents.

Only files resolved by the tool's existing workspace, agent-data and session-attachment checks are eligible. Wait for the selected task's result and return the tool's private Markdown file receipt. Propagate cancellation to the conversion task.

## Alternatives considered

- Call local PaddleOCR directly: bypasses the user's processor selection and the shared task handling.
- Ask for a separate grant or per-file confirmation: adds an action to the existing processor choice.
- Apply the default document processor to every conversion: would add latency and potentially incur charges for documents AnyDoc can convert locally.

## Verification

- AC1 — `src/main/ai/mcp/servers/cherryDocumentTools.ts`, `src/main/utils/pdfText.ts`, and `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` convert regular documents and text-layer PDFs locally with AnyDoc without requiring a configured document processor.
- AC2 — `src/main/ai/mcp/servers/cherryDocumentTools.ts`, `src/main/features/fileProcessing/FileProcessingService.ts`, `src/main/features/fileProcessing/processors/localDocument/documentToMarkdown/handler.ts`, `src/main/features/fileProcessing/processors/localDocument/__tests__/handler.test.ts`, and `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` route scanned/mixed PDFs to the default document processor and return actionable guidance when unset or unavailable.
- AC3 — `src/main/ai/mcp/servers/cherryDocumentTools.ts` and `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` verify repeated PDF conversions through a configured remote default processor.
- AC4 — `src/main/ai/mcp/servers/cherryDocumentTools.ts` and `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` return private Markdown receipts, propagate cancellation, and enforce workspace/agent-data/session-attachment path authorization.

## Consequences

A remote default receives eligible Agent files. Verify repeated conversions in Electron with a controlled endpoint.

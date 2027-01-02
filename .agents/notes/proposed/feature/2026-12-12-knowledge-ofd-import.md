# Agent Note: Import OFD documents into the knowledge base

Status: proposed

English | [中文](2026-12-12-knowledge-ofd-import.zh.md)

## Problem

The knowledge base does not accept OFD files. Users who collect official documents, invoices, or electronic receipts must convert each OFD file to PDF before importing it. Direct import needs to make both native text and text in scans searchable. Invoice identifiers must retain their leading zeros.

## Proposal

Add `.ofd` only to `knowledgeSupportedFileExts`, which drives both the knowledge base file picker and admission checks. Index OFD files as documents. Keep `knowledgeFileProcessingExts` at `['.pdf']` and leave `documentExts` unchanged, so OFD files bypass both `document_to_markdown` and `officeparser`.

Add a dedicated `OfdReader` and a domain-local extractor under `src/main/features/knowledge/pipeline/readers/files/`. Use the installed `jszip` and `fast-xml-parser` packages with zero new dependencies. Follow the declared document and page references for reading order, traverse nested `PageBlock` elements, and include text from referenced templates. Read namespace-qualified `TextCode` values as strings to preserve leading zeros.

On textless pages, resolve referenced `ImageObject` resources through `PageRes`, `DocumentRes`, and `PublicRes` using `BaseLoc`. Pass PNG and JPEG through and convert TIFF, WebP, and GIF with the existing PNG helper. Call `FileProcessingService.ocrImage()` sequentially with the indexing job's cancellation signal. This uses the global `image_to_text` processor selected under **Settings → OCR**. Remove temporary files on success, failure, and cancellation. Pages with native text skip OCR.

Out of scope are `CompositeObject` expansion, coordinate clustering and table reconstruction, case-insensitive ZIP repair, vector rendering, glyph remapping (`CGTransform` or PUA), signature verification, decryption, BMP decoding via canvas, and JBIG2 decoding. The spec also excludes per-base processor mapping, an OFD-specific page quota, preview and icons, and changes to chunking, embedding, or retrieval.

## Alternatives considered

- Use a third-party OFD npm library. A browser-first renderer adds a dependency and risks requiring native or DOM shims in the main process.
- Route OFD through `document_to_markdown`, either directly or by converting to PDF before parsing. Remote document processors reject OFD, PDF conversion adds a hop, and both routes violate the triage constraint to keep whole-document processing limited to PDF.
- Extend an installed converter. `@firecrawl/anydoc`, `officeparser`, and `@vectorstores/readers` currently lack OFD support, so this would require adding format support to a converter.

## Acceptance criteria

- AC1 — A native text-layer OFD imports into a knowledge base through the existing file picker and admission path. Retrieval returns its invoice-style text with leading zeros intact. (verification: unit and Electron; owner: Knowledge ingestion)
- AC2 — Scanned and mixed OFD files index through the existing OCR path. Pages with native text skip OCR, textless pages use OCR, and the recognised text is retrievable from the knowledge base. (verification: unit and Electron; owner: Knowledge reader integration)
- AC3 — Existing document formats imported into the same knowledge base retain their current import, indexing, and retrieval behaviour. (verification: Electron; owner: Knowledge indexing and retrieval)

## Risks

Sequential OCR adds indexing time for scans. OCR quality depends on the source images and the selected processor. If the selected processor is remote, it receives images from textless pages. Scanned content that requires an unsupported image encoding or vector rendering may be missed.

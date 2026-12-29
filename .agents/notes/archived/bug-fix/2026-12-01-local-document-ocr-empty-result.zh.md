# Agent Note: 本地文档 OCR 无结果时直接失败，不再索引空 Markdown

Status: implemented

[English](2026-12-01-local-document-ocr-empty-result.md) | 中文

## Problem

全部页面都需要 OCR 的扫描版 PDF，可能在本地文档处理阶段产出空 Markdown 工件并标记为完成。知识库索引随后只能以 `empty_indexable_text`（`Knowledge item produced no indexable text; failing indexing`）失败，无法区分渲染失败、识别为空还是 OCR 模型缺失（#24551）。

## Decision

`ocrPdfPagesToMarkdown` 统计已渲染和已识别页面数。部分可渲染的文档仍索引成功渲染的页面；零识别页面时抛出组件级错误，给出 `rendered/total` 和 `recognized/total`，并指向“设置 → 本地模型 → OCR”。缺模型时 `prepare` 的文案明确说明系统 OCR 语言设置不影响本地文档解析（PaddleOCR）。`index-documents` 仍抛出稳定的 `empty_indexable_text` 错误码，并在日志中记录条目类型、处理器、物化路径和文本规模，用于覆盖直接索引路径。

## Alternatives considered

- 仍返回 `""`、只改进索引错误：索引层已拿不到页面级 OCR 结果，根本原因依然丢失。
- 新增 `KnowledgeItemErrorCode` 表示 OCR 为空：处理器错误已可经由 `check-file-processing-result` 以自由文本透出，无需枚举、迁移和 20 个语言包的同步成本。
- 首个不可渲染或空页面即失败：含一页坏页的混合扫描文档会丢失全部可读页面，不如保留其余页面。

## Consequences

全空 OCR 现在使文件处理任务直接失败并给出可操作信息；重建索引经 `forceFileReprocess` 重跑处理器，不再复用空工件。部分 OCR 成功的行为不变。日志增加每页不可渲染一条 warn，全空失败时再加一条汇总 warn。

## Verification

- Regression — `pnpm vitest run src/main/features/fileProcessing/processors/localDocument/__tests__/handler.test.ts src/main/features/knowledge/tasks/__tests__/indexDocumentsJobHandler.test.ts --silent`：2 个文件、56 个用例通过，包含 15 页全空 OCR 与全部不可渲染用例。
- Regression — `pnpm oxlint src/main/features/fileProcessing/processors/localDocument/pdfPageOcr.ts src/main/features/fileProcessing/processors/localDocument/documentToMarkdown/handler.ts src/main/features/knowledge/tasks/indexDocumentsJobHandler.ts --deny-warnings`：通过。
- Regression — `pnpm docs:check-notes`：Agent Note 格式检查通过。

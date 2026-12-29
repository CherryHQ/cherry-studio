# Agent Note: 使用默认文档处理器转换扫描 PDF

Status: implemented

[English](2026-11-22-agent-scanned-pdf-conversion.md) | 中文

## 问题

智能体的 `to_markdown` 使用 AnyDoc 在本地转换文件。扫描 PDF 可能返回 `needsOcr`，混合 PDF 如果有页面缺少文字层，可能只得到部分内容。Cherry Studio 已允许用户选择默认文档处理器。需要 OCR 的 PDF 应支持通过选定的处理器转换。

## 决策

普通文档以及每页都有文字层的 PDF 交给 AnyDoc。如果 PDF 中至少有一页没有文字层，或 AnyDoc 返回 `needsOcr`，则将整份 PDF 交给用户在「文档处理」中选定的默认处理器。通过现有 `FileProcessingService` 任务接口选择处理器、执行、取消和获取结果。**OCR** 设置用于图片识别。文档处理器未配置或不可用时，提示用户如何配置。其他转换错误直接提示。

本地与远程文档处理均使用现有默认选项。选择远程处理器时，直接将文档交给该服务。设置页说明知识库和智能体都会使用这项选择。

只处理通过工具现有工作区、智能体数据目录和会话附件检查的文件。等待所选任务的结果，并按工具现有格式返回私有 Markdown 文件回执。取消工具时同步取消转换任务。

## 考虑过的替代方案

- 直接调用本地 PaddleOCR：绕过用户的处理器选择和共享任务流程。
- 另行请求授权或逐次确认：在现有处理器选择之外增加操作。
- 所有转换都走默认文档处理器：会增加 AnyDoc 可以在本地转换的文档的耗时，并可能产生费用。

## 验证

- AC1 — `src/main/ai/mcp/servers/cherryDocumentTools.ts`、`src/main/utils/pdfText.ts` 和 `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` 验证普通文档及每页带文字层的 PDF 无需配置文档处理器即可由 AnyDoc 本地转换。
- AC2 — `src/main/ai/mcp/servers/cherryDocumentTools.ts`、`src/main/features/fileProcessing/FileProcessingService.ts`、`src/main/features/fileProcessing/processors/localDocument/documentToMarkdown/handler.ts`、`src/main/features/fileProcessing/processors/localDocument/__tests__/handler.test.ts` 和 `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` 将扫描/混合 PDF 交给默认文档处理器，并在未配置或不可用时给出配置提示。
- AC3 — `src/main/ai/mcp/servers/cherryDocumentTools.ts` 和 `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` 验证选用远程默认处理器后连续转换 PDF 使用同一项配置。
- AC4 — `src/main/ai/mcp/servers/cherryDocumentTools.ts` 和 `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts` 验证私有 Markdown 回执、取消透传以及工作区/智能体数据目录/会话附件路径授权检查。

## 后果

远程默认处理器会接收符合条件的智能体文件。使用受控服务端在 Electron 内验证连续转换。

# Agent Note: 文件夹导入时预留转换后 Markdown 的文件名

Status: implemented

[English](2026-12-13-knowledge-folder-processed-markdown-slot.md) | 中文

## Problem

配置了文档处理器的知识库会把每个 `.pdf` 转换成一个 `.md`，写在 PDF 旁边，路径由 `getProcessedMarkdownRelativePath` 给出。单文件导入会通过 `reserveImportedFileRelativePath` 预留这个路径，所以在 `paper.pdf` 旁边导入的 `paper.md` 会存成 `paper_1.md`。

[directory.ts](../../../../src/main/features/knowledge/pipeline/sources/directory.ts) 中的文件夹导入直接按目录树路径复制每个文件，没有做这个预留。如果一个文件夹里同时有 `paper.pdf` 和 `paper.md`，两个叶子会分别存到 `<prefix>/paper.pdf` 和 `<prefix>/paper.md`。

[KnowledgeIngestionService.ts](../../../../src/main/features/knowledge/ingestion/KnowledgeIngestionService.ts) 调度这个 PDF 时，`assertKnowledgeRelativePathNotReserved` 抛出 `Knowledge file already exists: <prefix>/paper.md`。随后 [prepareRootJobHandler.ts](../../../../src/main/features/knowledge/tasks/prepareRootJobHandler.ts) 把所有尚未调度的叶子标记为失败，并把错误继续抛出。任务最多重试三次，每次都会先清除上一次生成的叶子，包括已经完成索引的叶子。这个文件夹最终总是失败。

## Decision

`expandDirectoryOwnerToTree` 接收知识库的 `fileProcessorId`，并在整次展开中维护同一个已占用路径集合。每个文件的路径都经过 `reserveImportedFileRelativePath`。如果 `needsProcessedArtifactReservation` 判断处理器会转换这个文件，它转换后的 Markdown 路径也会一并预留。

prepare-root 任务在固定目录前缀时从知识库读取处理器，再传给展开函数。

## Alternatives considered

- 把转换结果写到别的名字，例如 `paper.pdf.md`：这会改变现有条目和索引器依赖的转换产物路径。
- 跳过冲突的 `.md`：这会悄悄丢掉用户选中的文件。
- 只让这个 PDF 失败，而不是整个文件夹失败：这个 PDF 仍然无法索引，用户只能去改源文件名。

## Consequences

路径按扫描顺序先到先得，这也是单文件导入已有的规则：

- 如果先扫描到 `paper.md`，PDF 存成 `paper_1.pdf`，转换结果存成 `paper_1.md`。
- 否则 Markdown 文件存成 `paper_1.md`。

扫描顺序来自 `readdir`，不同文件系统之间可能不同。预留时使用的是展开这个文件夹时知识库配置的处理器。

去掉这个预留，整个文件夹失败的问题就会重新出现。

## Verification

- 回归测试：`src/main/features/knowledge/pipeline/sources/__tests__/directory.test.ts` 在配置了处理器时展开一个同时含有 `paper.pdf` 和 `paper.md` 的文件夹。它使用调度时检查的同一个已占用路径集合，断言没有其他叶子占用 PDF 转换后的 Markdown 路径。没有预留时，这个断言失败。
- 回归测试：`src/main/features/knowledge/tasks/__tests__/prepareRootJobHandler.test.ts` 检查 prepare-root 任务会把知识库的处理器传给展开函数。

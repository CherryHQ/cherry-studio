# Agent Note: 将 OFD 文档导入知识库

Status: proposed

[English](2026-12-12-knowledge-ofd-import.md) | 中文

## 问题

知识库目前不接受 OFD 文件。收集公文、发票或电子回单的用户必须先逐份将 OFD 文件转换为 PDF，再导入知识库。直接导入后，原生文字和扫描图像中的文字都应可以检索。发票编号必须保留前导零。

## 提案

仅将 `.ofd` 加入 `knowledgeSupportedFileExts`。知识库的文件选择器和导入校验均使用该列表。将 OFD 文件作为文档建立索引。保持 `knowledgeFileProcessingExts` 为 `['.pdf']`，并保留现有 `documentExts`，使 OFD 文件绕过 `document_to_markdown` 和 `officeparser`。

在 `src/main/features/knowledge/pipeline/readers/files/` 下添加专用的 `OfdReader` 和知识库内部的内容提取模块。复用已安装的 `jszip` 和 `fast-xml-parser`，无需新增依赖。按声明的文档和页面引用顺序读取，遍历嵌套的 `PageBlock` 元素，并提取引用模板中的文字。将带命名空间限定的 `TextCode` 值作为字符串读取，以保留前导零。

对于没有文字的页面，通过 `PageRes`、`DocumentRes` 和 `PublicRes`，结合 `BaseLoc` 解析被引用的 `ImageObject` 资源。PNG 和 JPEG 原样传入，TIFF、WebP 和 GIF 通过现有工具转换为 PNG。依次调用 `FileProcessingService.ocrImage()`，传入索引任务的取消信号。该方法使用在「设置 → OCR」中选定的全局 `image_to_text` 处理器。成功、失败或取消时均清理临时文件。含有原生文字的页面跳过 OCR。

本提案不涵盖 `CompositeObject` 展开、坐标聚类与表格重建、忽略大小写的 ZIP 修复、矢量渲染、字形重映射（`CGTransform` 或 PUA）、签名验证、解密、通过 canvas 解码 BMP，以及 JBIG2 解码。本提案也不涵盖按知识库配置处理器映射、OFD 专用页数配额、预览和图标，以及对分块、嵌入或检索的改动。

## 考虑过的替代方案

- 使用第三方 OFD npm 库。面向浏览器的渲染器会引入新依赖，并可能需要在主进程中增加原生或 DOM 兼容层。
- 让 OFD 走 `document_to_markdown`，直接处理或先转换为 PDF 再解析。远程文档处理器会拒绝 OFD，转换为 PDF 会多一道处理步骤，两种做法也都违反了整份文档处理仅适用于 PDF 的约束。
- 扩展已安装的转换器。`@firecrawl/anydoc`、`officeparser` 和 `@vectorstores/readers` 目前均不支持 OFD，因此需要为转换器新增该格式的支持。

## 验收标准

- AC1 — 带原生文字层的 OFD 通过现有文件选择器和导入校验流程进入知识库。检索可返回发票样式的文字，且前导零完整保留。(verification: unit and Electron; owner: Knowledge ingestion)
- AC2 — 扫描版和混合型 OFD 通过现有 OCR 流程建立索引。有原生文字的页面跳过 OCR，无文字的页面使用 OCR，识别出的文字可以从知识库检索。(verification: unit and Electron; owner: Knowledge reader integration)
- AC3 — 导入同一知识库的现有文档格式保持原有的导入、索引和检索行为。(verification: Electron; owner: Knowledge indexing and retrieval)

## 风险

串行 OCR 会延长扫描件的索引时间。OCR 的识别质量取决于源图像和选用的处理器。如果选用远程处理器，该处理器会收到无文字页面中的图像。需要使用不受支持的图像编码或依赖矢量渲染的扫描内容可能会被遗漏。

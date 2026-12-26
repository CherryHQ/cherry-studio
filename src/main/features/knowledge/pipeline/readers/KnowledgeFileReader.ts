import { isUtf8 } from 'node:buffer'

import { Document, FileReader as VectorStoreFileReader } from '@vectorstores/core'
import { PDFReader } from '@vectorstores/readers/pdf'

import { getFileExt } from '@main/utils/legacyFile'
import { tryExtractLegacyXlsText } from '@main/utils/legacyXls'
import { decodeTextBufferIfText } from '@main/utils/textEncoding'
import type { KnowledgeItemOf, KnowledgeSourceMetadata } from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'

import { toMaterialRelativePath } from '../../items'
import { getKnowledgeBaseFilePath } from '../../pathStorage'
import { AnydocReader } from './files/AnydocReader'

class LazyTextFileReader extends VectorStoreFileReader<Document> {
  private readerPromise: Promise<VectorStoreFileReader<Document>> | undefined

  constructor(private readonly loadReader: () => Promise<VectorStoreFileReader<Document>>) {
    super()
  }

  async loadDataAsContent(fileContent: Uint8Array, filename?: string): Promise<Document[]> {
    const reader = await (this.readerPromise ??= this.loadReader())
    if (!isUtf8(fileContent) || fileContent.includes(0)) {
      const bytes = Buffer.from(fileContent.buffer, fileContent.byteOffset, fileContent.byteLength)
      const decoded = decodeTextBufferIfText(bytes)
      if (decoded !== null) return reader.loadDataAsContent(Buffer.from(decoded), filename)
    }
    return reader.loadDataAsContent(fileContent, filename)
  }
}

class XlsReader extends AnydocReader {
  override async loadDataAsContent(fileContent: Uint8Array, filename?: string): Promise<Document[]> {
    const text = await tryExtractLegacyXlsText(fileContent)
    if (text === null) return super.loadDataAsContent(fileContent, filename)
    return text ? [new Document({ text })] : []
  }
}

export function createSupportedFileReader(
  filePath: AbsoluteFilePath,
  options?: { signal?: AbortSignal }
): VectorStoreFileReader<Document> {
  const extension = getFileExt(filePath).toLowerCase()

  switch (extension) {
    case '.pdf':
      return new PDFReader()
    case '.csv':
      return new LazyTextFileReader(async () =>
        import('@vectorstores/readers/csv').then(({ CSVReader }) => new CSVReader())
      )
    case '.doc':
      return new AnydocReader(async () => {
        const { DocReader } = await import('./files/DocReader')
        return new DocReader()
      })
    case '.docx':
      return new AnydocReader(async () => {
        const { DocxReader } = await import('@vectorstores/readers/docx')
        return new DocxReader()
      })
    case '.epub':
      return new AnydocReader(async () => {
        const { EpubReader } = await import('./files/EpubReader')
        return new EpubReader()
      }, true)
    case '.xls':
      return new XlsReader()
    case '.ppt':
    case '.pptx':
    case '.xlsx':
    case '.odt':
    case '.odp':
    case '.ods':
    case '.rtf':
      return new AnydocReader()
    case '.html':
    case '.htm':
      return new LazyTextFileReader(async () =>
        import('./files/KnowledgeHtmlReader').then(
          ({ KnowledgeHtmlReader }) => new KnowledgeHtmlReader(options?.signal)
        )
      )
    case '.json':
      return new LazyTextFileReader(async () =>
        import('@vectorstores/readers/json').then(({ JSONReader }) => new JSONReader())
      )
    case '.markdown':
    case '.md':
    case '.mdx':
      return new LazyTextFileReader(async () =>
        import('./files/KnowledgeMarkdownReader').then(({ KnowledgeMarkdownReader }) => new KnowledgeMarkdownReader())
      )
    case '.draftsexport':
      return new LazyTextFileReader(async () =>
        import('./files/DraftsExportReader').then(({ DraftsExportReader }) => new DraftsExportReader())
      )
    default:
      return new LazyTextFileReader(async () =>
        import('@vectorstores/readers/text').then(({ TextFileReader }) => new TextFileReader())
      )
  }
}

/**
 * Read a base-relative file with the extension's reader and tag every document
 * with `source`.
 */
export async function loadDocumentsFromKnowledgeBaseFile(
  baseId: string,
  relativePath: string,
  source: string,
  signal?: AbortSignal
): Promise<Document[]> {
  signal?.throwIfAborted()
  const filePath = getKnowledgeBaseFilePath(baseId, relativePath)

  const reader = createSupportedFileReader(filePath, { signal })
  const documents = await reader.loadData(filePath)
  signal?.throwIfAborted()
  const sourceMetadata: KnowledgeSourceMetadata = { source }

  return documents.map(
    (document) =>
      new Document({
        text: document.text,
        metadata: { ...sourceMetadata }
      })
  )
}

export async function loadFileDocuments(item: KnowledgeItemOf<'file'>, signal?: AbortSignal): Promise<Document[]> {
  return loadDocumentsFromKnowledgeBaseFile(item.baseId, toMaterialRelativePath(item), item.data.source, signal)
}

import fs from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'

import type * as MarkdownReaderModule from '@vectorstores/readers/markdown'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as FsUtils from '@main/utils/file'
import type { KnowledgeItemOf } from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'
import type { PosixRelativeFilePath } from '@shared/utils/file'

const fetchMock = vi.hoisted(() => vi.fn())
const loggerWarnMock = vi.hoisted(() => vi.fn())
const customReaderSpies = vi.hoisted(() => ({
  drafts: vi.fn(async (filePath: string) => [{ metadata: { reader: 'drafts', filePath } }])
}))
const readerSpies = vi.hoisted(() => ({
  csv: vi.fn(async (filePath: string) => [{ metadata: { reader: 'csv', filePath } }]),
  html: vi.fn(async (filePath: string) => [{ metadata: { reader: 'html', filePath } }]),
  json: vi.fn(async (filePath: string) => [{ metadata: { reader: 'json', filePath } }]),
  markdown: vi.fn(async (filePath: string) => [{ metadata: { reader: 'markdown', filePath } }]),
  pdf: vi.fn(async (filePath: string) => [{ metadata: { reader: 'pdf', filePath } }]),
  text: vi.fn(async (filePath: string) => [{ metadata: { reader: 'text', filePath } }])
}))
const fallbackReaderSpies = vi.hoisted(() => ({
  doc: vi.fn(async () => []),
  docx: vi.fn(async () => []),
  epub: vi.fn(async () => []),
  text: vi.fn(async () => [])
}))
const toMarkdownBytesMock = vi.hoisted(() => vi.fn())

vi.mock('@firecrawl/anydoc', () => ({
  toMarkdownBytes: toMarkdownBytesMock
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: loggerWarnMock,
      error: vi.fn()
    })
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('electron', () => ({
  net: {
    fetch: fetchMock
  }
}))

vi.mock('@vectorstores/readers/csv', () => ({
  CSVReader: class {
    loadData = readerSpies.csv
  }
}))

vi.mock('@vectorstores/readers/docx', () => ({
  DocxReader: class {
    loadDataAsContent = fallbackReaderSpies.docx
  }
}))

vi.mock('@vectorstores/readers/html', () => ({
  HTMLReader: class {
    loadData = readerSpies.html
  }
}))

vi.mock('@vectorstores/readers/json', () => ({
  JSONReader: class {
    loadData = readerSpies.json
  }
}))

vi.mock('@vectorstores/readers/markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof MarkdownReaderModule>()
  return {
    ...actual,
    MarkdownReader: class extends actual.MarkdownReader {
      override async loadData(filePath: string) {
        void readerSpies.markdown(filePath)
        return super.loadData(filePath)
      }
    }
  }
})

vi.mock('@vectorstores/readers/pdf', () => ({
  PDFReader: class {
    loadData = readerSpies.pdf
  }
}))

vi.mock('@vectorstores/readers/text', () => ({
  TextFileReader: class {
    loadData = readerSpies.text
    loadDataAsContent = fallbackReaderSpies.text
  }
}))

vi.mock('../files/DocReader', () => ({
  DocReader: class {
    loadDataAsContent = fallbackReaderSpies.doc
  }
}))

vi.mock('../files/DraftsExportReader', () => ({
  DraftsExportReader: class {
    loadData = customReaderSpies.drafts
  }
}))

vi.mock('../files/EpubReader', () => ({
  EpubReader: class {
    loadDataAsContent = fallbackReaderSpies.epub
  }
}))

// The URL reader reads its snapshot verbatim via fs, not a vectorstores reader.
const readFileMock = vi.hoisted(() => vi.fn())
vi.mock('@main/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof FsUtils>()),
  read: readFileMock
}))

const { loadKnowledgeItemDocuments } = await import('../KnowledgeReader')
const { createSupportedFileReader } = await import('../KnowledgeFileReader')

function createFileItem(ext: string, sourcePath?: string): KnowledgeItemOf<'file'> {
  return {
    id: 'item-1',
    baseId: 'base-1',
    groupId: null,
    type: 'file',
    status: 'processing',
    error: null,
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:00.000Z',
    data: {
      source: sourcePath ?? resolvePath(`/tmp/sample${ext}`),
      relativePath: `sample${ext}` as PosixRelativeFilePath
    }
  }
}

function createNoteItem(content: string, relativePath = 'note-1.md' as PosixRelativeFilePath): KnowledgeItemOf<'note'> {
  return {
    id: 'note-1',
    baseId: 'base-1',
    groupId: null,
    type: 'note',
    status: 'processing',
    error: null,
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:00.000Z',
    data: {
      source: 'My note',
      content,
      relativePath
    }
  }
}

function createUrlItem(): KnowledgeItemOf<'url'> {
  return {
    id: 'url-1',
    baseId: 'base-1',
    groupId: null,
    type: 'url',
    status: 'processing',
    error: null,
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:00.000Z',
    data: {
      source: 'https://example.com',
      url: 'https://example.com',
      relativePath: 'example-page.md' as PosixRelativeFilePath
    }
  }
}

function createDirectoryItem(): KnowledgeItemOf<'directory'> {
  return {
    id: 'directory-1',
    baseId: 'base-1',
    groupId: null,
    type: 'directory',
    status: 'processing',
    error: null,
    createdAt: '2026-04-03T00:00:00.000Z',
    updatedAt: '2026-04-03T00:00:00.000Z',
    data: {
      source: resolvePath('/tmp/example-directory')
    }
  }
}

describe('loadKnowledgeItemDocuments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    toMarkdownBytesMock.mockRejectedValue(new Error('anydoc conversion failed'))
  })

  it.each(['[manual](https://example.com/reference)', '![[INVOICE-2026]]'])(
    'preserves literal OCR text: %s',
    async (text) => {
      const item = createFileItem('.png')
      item.data.indexedRelativePath = 'sample.md' as PosixRelativeFilePath
      readFileMock.mockResolvedValueOnce(text)
      const docs = await loadKnowledgeItemDocuments(item)
      expect(docs[0].text).toBe(text)
      expect(readerSpies.markdown).not.toHaveBeenCalled()
      expect(readFileMock).toHaveBeenCalledWith(resolvePath('/mock/feature.knowledgebase.data/base-1/raw/sample.md'))
    }
  )

  it('can read a processed artifact path while preserving source metadata', async ({ onTestFinished }) => {
    const item = {
      ...createFileItem('.pdf', resolvePath('/tmp/source.pdf')),
      data: {
        source: resolvePath('/tmp/source.pdf'),
        relativePath: 'source.pdf' as PosixRelativeFilePath,
        indexedRelativePath: 'source.md' as PosixRelativeFilePath
      }
    }

    const read = vi.spyOn(fs, 'readFile').mockResolvedValueOnce(Buffer.from('\uFEFFconverted text', 'utf16le'))
    onTestFinished(() => read.mockRestore())
    const docs = await loadKnowledgeItemDocuments(item)

    expect(read).toHaveBeenCalledWith(resolvePath('/mock/feature.knowledgebase.data/base-1/raw/source.md'))
    expect(docs[0]).toMatchObject({
      text: expect.stringContaining('converted text'),
      metadata: {
        source: resolvePath('/tmp/source.pdf')
      }
    })
  })

  it.for(['.md', '.markdown', '.mdx'])(
    'keeps prose between wiki embeds in %s files',
    async (ext, { onTestFinished }) => {
      const source =
        '![[before.png]] Hold for 30 seconds. ![[after.png]] See [[Checklist]].\n![[map.png]] Read [the guide](guide.md).'
      const read = vi.spyOn(fs, 'readFile').mockResolvedValueOnce(Buffer.from(source))
      onTestFinished(() => read.mockRestore())

      const docs = await loadKnowledgeItemDocuments(createFileItem(ext))
      expect(docs.map((doc) => doc.text.trim())).toEqual(['Hold for 30 seconds.  See [[Checklist]].\n Read the guide.'])
    }
  )

  it.each(['.ppt', '.pptx', '.xls', '.xlsx', '.odt', '.odp', '.ods', '.rtf'])(
    'throws instead of falling back to TextFileReader for %s when anydoc conversion fails',
    async (ext) => {
      const failure = new Error('anydoc conversion failed')
      toMarkdownBytesMock.mockRejectedValueOnce(failure)
      const content = new Uint8Array([1, 2, 3])
      const reader = createSupportedFileReader(resolvePath(`/tmp/sample${ext}`) as AbsoluteFilePath)

      await expect(reader.loadDataAsContent(content, `sample${ext}`)).rejects.toBe(failure)
      expect(fallbackReaderSpies.text).not.toHaveBeenCalled()
    }
  )

  it('creates a note reader that returns a single Document from its snapshot', async () => {
    readFileMock.mockResolvedValueOnce('hello world')
    const item = createNoteItem('hello world', 'my-note.md' as PosixRelativeFilePath)
    const docs = await loadKnowledgeItemDocuments(item)

    expect(readFileMock).toHaveBeenCalledWith(resolvePath('/mock/feature.knowledgebase.data/base-1/raw/my-note.md'))
    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      text: 'hello world',
      metadata: {
        source: 'My note'
      }
    })
  })

  it('reads a url item verbatim from its captured snapshot, minus the cherry frontmatter', async () => {
    readFileMock.mockResolvedValueOnce(
      '---\ncherry:\n  type: url-snapshot\n  source: "https://example.com"\n---\n# Page\n\nbody\n'
    )
    const item = createUrlItem()
    const docs = await loadKnowledgeItemDocuments(item)

    // The reader never fetches; the indexing job's ensure-snapshot step does.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readFileMock).toHaveBeenCalledWith(
      resolvePath('/mock/feature.knowledgebase.data/base-1/raw/example-page.md')
    )
    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      text: '# Page\n\nbody\n',
      metadata: {
        source: 'https://example.com'
      }
    })
  })

  it('throws when a url item has no captured snapshot', async () => {
    const item = { ...createUrlItem(), data: { source: 'https://example.com', url: 'https://example.com' } }

    await expect(loadKnowledgeItemDocuments(item)).rejects.toThrow('has no captured snapshot to read')
  })

  it('throws for unsupported directory items', async () => {
    const item = createDirectoryItem()

    await expect(
      loadKnowledgeItemDocuments(item as unknown as Parameters<typeof loadKnowledgeItemDocuments>[0])
    ).rejects.toThrow(`Unsupported knowledge item type: ${item.type}`)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

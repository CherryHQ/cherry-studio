vi.mock('../attachmentWorkerClient', async () => {
  const { allocateInlineCaps } = await import('../attachmentInlineBudget')
  return {
    runAttachmentWorker: async (_type: string, input: { bodies: string[]; tokens: number }, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      return allocateInlineCaps(input.bodies, input.tokens)
    }
  }
})

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as AttachmentTextExtractionModule from '../attachmentTextExtraction'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

const { files, entryExts, extractMock } = vi.hoisted(() => ({
  files: new Map<string, { content: Buffer; mime: string }>(),
  entryExts: new Map<string, string | null>(),
  extractMock: vi.fn<() => Promise<string | null>>()
}))

vi.mock('@application', () => ({
  application: {
    get: () => ({
      read: async (id: string) => {
        const entry = files.get(id)
        if (!entry) throw new Error(`Missing entry: ${id}`)
        return { content: entry.content.toString('base64'), mime: entry.mime }
      },
      getById: async (id: string) => ({ ext: entryExts.get(id) ?? null })
    })
  }
}))

vi.mock('@main/utils/file', () => ({
  read: async (filePath: string) => {
    const entry = files.get(filePath)
    if (!entry) throw new Error(`Missing file: ${filePath}`)
    return { data: entry.content.toString('base64'), mime: entry.mime }
  }
}))

vi.mock('../attachmentTextExtraction', async (importOriginal) => {
  const actual = await importOriginal<typeof AttachmentTextExtractionModule>()
  return {
    ...actual,
    extractDocumentText: extractMock
  }
})

import { prepareChatMessages } from '../attachmentRouting'

const TINY_PDF_BYTES = Buffer.from('%PDF-1.4 tiny test 31425')
const TINY_PDF_BASE64 = TINY_PDF_BYTES.toString('base64')

const context = {
  attachments: [],
  nativeSupport: { image: true, pdf: true, audio: false, video: false },
  isToolCapable: false
}

afterEach(() => {
  files.clear()
  entryExts.clear()
  extractMock.mockReset()
})

describe('normal chat empty file routing', () => {
  it.each(['file', 'entry', 'data'] as const)(
    'degrades a 0-byte %s PDF to a note so follow-up turns never send empty file_data',
    async (kind) => {
      files.set('/empty-31425.pdf', { content: Buffer.alloc(0), mime: 'application/pdf' })
      files.set('empty-pdf-entry', { content: Buffer.alloc(0), mime: 'application/pdf' })
      entryExts.set('empty-pdf-entry', 'pdf')

      const part = {
        type: 'file' as const,
        filename: 'empty-31425.pdf',
        mediaType: 'application/pdf',
        url: kind === 'data' ? 'data:application/pdf;base64,' : 'file:///empty-31425.pdf',
        ...(kind === 'entry' ? { providerMetadata: { cherry: { fileEntryId: 'empty-pdf-entry' } } } : {})
      }
      const messages = [
        { id: 'turn-1', role: 'user' as const, parts: [part] },
        { id: 'turn-2', role: 'user' as const, parts: [{ type: 'text' as const, text: 'follow-up question' }] }
      ]
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      const snapshot = structuredClone(messages)

      const out = await prepareChatMessages(messages, context)

      expect(out[0].parts).toEqual([
        { type: 'text', text: 'Attached file "empty-31425.pdf": [could not read this file].' }
      ])
      expect(out[0].parts.filter((p) => p.type === 'file')).toHaveLength(0)
      expect(out[1]).toEqual(messages[1])
      expect(messages).toEqual(snapshot)
    }
  )

  it('keeps a non-empty 24-byte PDF as a native file part with base64 data', async () => {
    files.set('tiny-pdf-entry', { content: TINY_PDF_BYTES, mime: 'application/pdf' })
    entryExts.set('tiny-pdf-entry', 'pdf')

    const messages = [
      {
        id: 'turn-1',
        role: 'user' as const,
        parts: [
          {
            type: 'file' as const,
            filename: 'tiny-31425.pdf',
            mediaType: 'application/pdf',
            url: 'file:///tiny-31425.pdf',
            providerMetadata: { cherry: { fileEntryId: 'tiny-pdf-entry' } }
          }
        ]
      }
    ]

    const out = await prepareChatMessages(messages, context)

    expect(out[0].parts).toEqual([
      expect.objectContaining({
        type: 'file',
        filename: 'tiny-31425.pdf',
        mediaType: 'application/pdf',
        url: `data:application/pdf;base64,${TINY_PDF_BASE64}`
      })
    ])
  })

  it('keeps a 0-byte .txt file on the text extraction path', async () => {
    files.set('empty-txt-entry', { content: Buffer.alloc(0), mime: 'text/plain' })
    entryExts.set('empty-txt-entry', 'txt')
    extractMock.mockResolvedValueOnce('')

    const messages = [
      {
        id: 'turn-1',
        role: 'user' as const,
        parts: [
          {
            type: 'file' as const,
            filename: 'empty.txt',
            mediaType: 'text/plain',
            url: 'file:///empty.txt',
            providerMetadata: { cherry: { fileEntryId: 'empty-txt-entry' } }
          }
        ]
      }
    ]

    const out = await prepareChatMessages(messages, context)

    expect(extractMock).toHaveBeenCalledWith('empty-txt-entry', { signal: undefined })
    expect(out[0].parts.filter((p) => p.type === 'file')).toHaveLength(0)
    expect(out[0].parts).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('No extractable text found in "empty.txt"')
      }
    ])
  })
})

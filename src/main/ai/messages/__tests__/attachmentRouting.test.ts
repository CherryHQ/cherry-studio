import { readFileSync } from 'node:fs'

import { MockApplicationUtils } from '@test-mocks/main/application'

vi.mock('../attachmentWorkerClient', async () => {
  const { allocateInlineCaps } = await import('../attachmentInlineBudget')
  return {
    runAttachmentWorker: async (_type: string, input: { bodies: string[]; tokens: number }, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      return allocateInlineCaps(input.bodies, input.tokens)
    }
  }
})

import type { UIMessage } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeModel, makeProvider } from '@main/ai/__tests__/fixtures'
import { type NativeFileSupport, resolveNativeFileSupport } from '@main/ai/runtime/aiSdk/params/nativeFileSupport'
import { assertQuadrants } from '@main/utils/__tests__/heifFixture'
import { transcodeHeifToPng } from '@main/utils/image'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import type * as FileProcessorModule from '../fileProcessor'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

const { getByIdMock, ocrMock } = vi.hoisted(() => ({
  getByIdMock: vi.fn<(id: string) => Promise<{ ext: string | null }>>(),
  ocrMock: vi.fn<() => Promise<string>>()
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    FileManager: { getById: getByIdMock },
    FileProcessingService: { ocrImage: ocrMock }
  } as never)
})

const { resolveMock } = vi.hoisted(() => ({ resolveMock: vi.fn() }))
vi.mock('../fileProcessor', () => ({ materializeNativeFilePart: resolveMock }))

const { extractMock } = vi.hoisted(() => ({ extractMock: vi.fn<() => Promise<string | null>>() }))
vi.mock('../attachmentTextExtraction', () => ({
  extractDocumentText: extractMock,
  noExtractableTextNote: (name: string) => `No text in ${name}`
}))

import { collectFileAttachments, prepareChatMessages } from '../attachmentRouting'
import { HeifAttachmentError } from '../HeifAttachmentError'

const NONE: NativeFileSupport = { image: false, pdf: false, audio: false, video: false }
const ALL: NativeFileSupport = { image: true, pdf: true, audio: true, video: true }

function userMessage(parts: CherryMessagePart[]): CherryUIMessage {
  return { id: 'm1', role: 'user', parts }
}
const fileWithEntry = (
  id: string,
  filename: string,
  mediaType: string,
  fileTokenSourceId?: string
): CherryMessagePart => ({
  type: 'file',
  url: `file:///x/${filename}`,
  mediaType,
  filename,
  providerMetadata: { cherry: { fileEntryId: id, ...(fileTokenSourceId ? { fileTokenSourceId } : {}) } }
})

const composerText = (text: string, ...fileTokenSourceIds: string[]): CherryMessagePart => ({
  type: 'text',
  text,
  providerMetadata: {
    cherry: {
      composer: {
        version: 1,
        tokens: fileTokenSourceIds.map((sourceId, index) => ({
          id: `file:${sourceId}`,
          kind: 'file',
          label: `${sourceId}.png`,
          index,
          textOffset: 0
        }))
      }
    }
  }
})

/** One token per character, so a test's `cap` reads directly as a character cap. */

const run = (
  parts: CherryMessagePart[],
  ns: NativeFileSupport,
  opts: { isToolCapable?: boolean; cap?: number } = {}
) => {
  const messages = [userMessage(parts)] as UIMessage[]
  return prepareChatMessages(messages, {
    attachments: collectFileAttachments(messages),
    nativeSupport: ns,
    isToolCapable: opts.isToolCapable ?? true,
    budget: opts.cap === undefined ? undefined : { tokens: opts.cap }
  })
}

const textOf = (parts: UIMessage['parts']) =>
  parts.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text)

afterEach(() => {
  vi.clearAllMocks()
  MockApplicationUtils.resetServices()
})

describe('prepareChatMessages — routing', () => {
  it('keeps a native image inline (no extraction)', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    resolveMock.mockImplementation(async (p) => p)
    const [out] = await run([fileWithEntry('e1', 'a.png', 'image/png')], ALL)
    expect(out.parts.filter((p) => p.type === 'file')).toHaveLength(1)
    expect(resolveMock).toHaveBeenCalled()
    expect(ocrMock).not.toHaveBeenCalled()
    expect(extractMock).not.toHaveBeenCalled()
  })

  it.each([
    ['audio', 'mp3', 'audio/mpeg'],
    ['video', 'mp4', 'video/mp4']
  ] as const)('keeps a supported managed %s part inline', async (_kind, ext, mediaType) => {
    getByIdMock.mockResolvedValueOnce({ ext })
    resolveMock.mockImplementation(async (part) => part)

    const [out] = await run([fileWithEntry('e1', `media.${ext}`, mediaType)], ALL)

    expect(out.parts).toEqual([expect.objectContaining({ type: 'file', filename: `media.${ext}`, mediaType })])
    expect(resolveMock).toHaveBeenCalledOnce()
    expect(extractMock).not.toHaveBeenCalled()
  })

  it('OCRs a legacy non-vision image without composer source metadata', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    ocrMock.mockResolvedValueOnce('ocr body')
    const [out] = await run([fileWithEntry('e1', 'a.png', 'image/png')], NONE)
    expect(out.parts.filter((p) => p.type === 'file')).toHaveLength(0)
    expect(textOf(out.parts)[0]).toContain('ocr body')
  })

  it('OCRs a modern non-vision image whose composer token matches its source id', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    ocrMock.mockResolvedValueOnce('ocr body')

    const [out] = await run(
      [composerText('attached', 'source-1'), fileWithEntry('e1', 'a.png', 'image/png', 'source-1')],
      NONE
    )

    expect(textOf(out.parts)).toEqual(['attached', 'Attached file "a.png":\nocr body'])
    expect(ocrMock).toHaveBeenCalledOnce()
  })

  it('ignores a modern managed image whose composer token no longer references its source id', async () => {
    const [out] = await run(
      [composerText('text only', 'different-source'), fileWithEntry('e1', 'stale.png', 'image/png', 'stale-source')],
      NONE
    )

    expect(out.parts).toEqual([composerText('text only', 'different-source')])
    expect(getByIdMock).not.toHaveBeenCalled()
    expect(ocrMock).not.toHaveBeenCalled()
  })

  it('does not OCR a stale retained attachment when the effective messages are text-only', async () => {
    const message = userMessage([{ type: 'text', text: 'text only' }])

    const out = await prepareChatMessages([message] as UIMessage[], {
      attachments: [{ fileEntryId: 'stale-entry', handle: 'stale.png', displayName: 'stale.png' }],
      nativeSupport: NONE,
      isToolCapable: true
    })

    expect(out).toEqual([message])
    expect(getByIdMock).not.toHaveBeenCalled()
    expect(ocrMock).not.toHaveBeenCalled()
  })

  it('omits an image with no readable text instead of blocking the turn', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    ocrMock.mockResolvedValueOnce('   ')

    // A picture with no text is a normal outcome, not a failure. It must not
    // make the conversation unsendable (#24989), especially when the image is
    // historical and the current message has no attachment at all.
    const [out] = await run([fileWithEntry('e1', 'a.png', 'image/png')], NONE)
    expect(textOf(out.parts)).toEqual(['[image attachment "a.png" omitted: this model does not accept image input]'])

    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('does not let a historical no-text image block a later text-only turn', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    ocrMock.mockResolvedValueOnce('')

    const past = userMessage([
      composerText('look at this', 'source-1'),
      fileWithEntry('e1', 'old.png', 'image/png', 'source-1')
    ])
    const current = userMessage([{ type: 'text', text: 'now answer without images' }])
    const messages = [past, current] as UIMessage[]

    const out = await prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: NONE,
      isToolCapable: true
    })

    expect(out).toHaveLength(2)
    expect(textOf(out[1].parts)).toEqual(['now answer without images'])
    expect(ocrMock).toHaveBeenCalledOnce()
  })

  it('rejects before native materialization when OCR is unconfigured or fails', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    ocrMock.mockRejectedValueOnce(new Error('Default file processor for image_to_text is not configured'))

    await expect(run([fileWithEntry('e1', 'a.png', 'image/png')], NONE)).rejects.toMatchObject({
      name: 'NonVisionImageOcrError',
      i18nKey: 'image_unreadable_for_non_vision_model',
      detailI18nKey: 'ocr_detail_failed',
      detailI18nValues: { reason: 'Default file processor for image_to_text is not configured' }
    })

    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('keeps a surrogate pair intact when capping a long OCR failure reason', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    const prefix = 'x'.repeat(499)
    ocrMock.mockRejectedValueOnce(new Error(`${prefix}😀tail`))

    await expect(run([fileWithEntry('e1', 'a.png', 'image/png')], NONE)).rejects.toMatchObject({
      detailI18nValues: { reason: prefix }
    })
  })

  it('inlines extracted text for office docs', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'docx' })
    extractMock.mockResolvedValueOnce('word body')
    const [out] = await run([fileWithEntry('e1', 'a.docx', 'application/octet-stream')], ALL)
    expect(textOf(out.parts)[0]).toContain('word body')
  })

  it('inlines XML text with an unrecognized extension', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'lrmx' })
    const text = '  <XingMing>张三</XingMing>\r\n'
    extractMock.mockResolvedValueOnce(text)
    const [out] = await run([fileWithEntry('e1', 'a.lrmx', 'application/octet-stream')], NONE)
    expect(textOf(out.parts)).toEqual([`Attached file "a.lrmx":\n${text}`])
  })

  it('inlines extracted text for an extensionless text file', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: null })
    extractMock.mockResolvedValueOnce('license body')
    const [out] = await run([fileWithEntry('e1', 'LICENSE', 'application/octet-stream')], NONE)
    expect(textOf(out.parts)[0]).toContain('license body')
  })

  it('uses the empty-text note for an attachment containing only whitespace', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'txt' })
    extractMock.mockResolvedValueOnce(' \t\r\n')
    const [out] = await run([fileWithEntry('e1', 'blank.txt', 'text/plain')], NONE)
    expect(textOf(out.parts)).toEqual(['Attached file "blank.txt":\nNo text in blank.txt'])
  })

  it('keeps a native PDF inline, extracts text for a non-native one', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'pdf' })
    resolveMock.mockImplementation(async (p) => p)
    const [nativeOut] = await run([fileWithEntry('e1', 'a.pdf', 'application/pdf')], ALL)
    expect(nativeOut.parts.filter((p) => p.type === 'file')).toHaveLength(1)

    getByIdMock.mockResolvedValueOnce({ ext: 'pdf' })
    extractMock.mockResolvedValueOnce('pdf body')
    const [textOut] = await run([fileWithEntry('e1', 'a.pdf', 'application/pdf')], NONE)
    expect(textOf(textOut.parts)[0]).toContain('pdf body')
  })

  it.each([
    ['audio', 'mp3', 'audio/mpeg'],
    ['video', 'mp4', 'video/mp4']
  ] as const)('notes a managed %s part the endpoint cannot process', async (kind, ext, mediaType) => {
    getByIdMock.mockResolvedValueOnce({ ext })

    const [out] = await run([fileWithEntry('e1', `media.${ext}`, mediaType)], NONE)

    expect(textOf(out.parts)[0]).toContain(`can't process the attached ${kind} file`)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  // An AVIF/HEIC image is accepted wildcard-style on the agent surface, yet no ext list
  // classifies it — the note above would drop the only usable reference to the file.
  it('keeps an unlisted-extension attachment as a file part for a path-forwarding caller', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'avif' })
    const part = fileWithEntry('e1', 'photo.avif', 'image/avif')

    const [out] = await prepareChatMessages([userMessage([part])] as UIMessage[], {
      attachments: [{ fileEntryId: 'e1', handle: 'photo.avif', displayName: 'photo.avif' }],
      nativeSupport: ALL,
      isToolCapable: true,
      keepUnroutableFileParts: true
    })

    expect(out.parts).toEqual([part])
    expect(extractMock).not.toHaveBeenCalled()
  })

  it('degrades a native file to a note when materialization returns null', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'png' })
    resolveMock.mockResolvedValueOnce(null)
    const [out] = await run([fileWithEntry('e1', 'a.png', 'image/png')], ALL)
    expect(out.parts.filter((p) => p.type === 'file')).toHaveLength(0)
  })

  it('caps long text with a read_file pointer for tool models', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'txt' })
    extractMock.mockResolvedValueOnce('0123456789')
    const [out] = await run([fileWithEntry('e1', 'a.txt', 'text/plain')], NONE, { isToolCapable: true, cap: 5 })
    const text = textOf(out.parts)[0]
    expect(text).toContain('01234')
    expect(text).toContain('read_file("a.txt", offset=5)')
  })

  it('caps long text without a read_file pointer for non-tool models', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: 'txt' })
    extractMock.mockResolvedValueOnce('0123456789')
    const [out] = await run([fileWithEntry('e1', 'a.txt', 'text/plain')], NONE, { isToolCapable: false, cap: 5 })
    const text = textOf(out.parts)[0]
    expect(text).toContain('[Truncated 5/10 chars.]')
    expect(text).not.toContain('read_file')
  })

  // The cap used to be per file, so two attachments cost twice the cap and
  // nothing bounded a turn's total.
  it('splits one pool across the attachments of a turn instead of giving each the full cap', async () => {
    getByIdMock.mockResolvedValue({ ext: 'txt' })
    extractMock.mockResolvedValueOnce('a'.repeat(100)).mockResolvedValueOnce('b'.repeat(100))
    const [out] = await run(
      [fileWithEntry('e1', 'a.txt', 'text/plain'), fileWithEntry('e2', 'b.txt', 'text/plain')],
      NONE,
      { cap: 60 }
    )

    expect(textOf(out.parts)).toEqual([
      expect.stringContaining('[Truncated 30/100 chars'),
      expect.stringContaining('[Truncated 30/100 chars')
    ])
  })

  // The pool is drawn across every message, and each cap has to land back in the
  // message it came from — the routing pass runs them concurrently.
  it('shares the pool across messages and writes each cap back to its own message', async () => {
    getByIdMock.mockResolvedValue({ ext: 'txt' })
    extractMock.mockResolvedValueOnce('a'.repeat(100)).mockResolvedValueOnce('b'.repeat(20))
    const messages = [
      userMessage([fileWithEntry('e1', 'a.txt', 'text/plain')]),
      userMessage([fileWithEntry('e2', 'b.txt', 'text/plain')])
    ] as UIMessage[]

    const out = await prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: NONE,
      isToolCapable: true,
      budget: { tokens: 60 }
    })

    // b.txt fits whole, so a.txt takes the 40 it leaves behind rather than half.
    expect(textOf(out[0].parts)[0]).toContain('[Truncated 40/100 chars')
    expect(textOf(out[1].parts)[0]).toBe(`Attached file "b.txt":\n${'b'.repeat(20)}`)
  })

  it('rethrows on abort instead of degrading', async () => {
    const controller = new AbortController()
    controller.abort()
    getByIdMock.mockRejectedValueOnce(new Error('aborted'))
    await expect(
      prepareChatMessages([userMessage([fileWithEntry('e1', 'a.pdf', 'application/pdf')])] as UIMessage[], {
        attachments: [{ fileEntryId: 'e1', handle: 'a.pdf', displayName: 'a.pdf' }],
        nativeSupport: NONE,
        isToolCapable: true,
        signal: controller.signal
      })
    ).rejects.toThrow()
  })

  it('eager-inlines legacy parts without a fileEntryId (no getById)', async () => {
    resolveMock.mockResolvedValueOnce({ type: 'file', url: 'data:inlined', mediaType: 'application/pdf' })
    const legacy = { type: 'file', url: 'file:///x/legacy.pdf', mediaType: 'application/pdf' } as CherryMessagePart
    const [out] = await prepareChatMessages([userMessage([legacy])] as UIMessage[], {
      attachments: [],
      nativeSupport: NONE,
      isToolCapable: true
    })
    expect(getByIdMock).not.toHaveBeenCalled()
    expect(out.parts).toEqual([{ type: 'file', url: 'data:inlined', mediaType: 'application/pdf' }])
  })

  it.each([
    ['audio', 'wav', 'audio/wav'],
    ['video', 'mp4', 'video/mp4']
  ] as const)(
    'omits a normalized legacy %s part when the endpoint does not accept it',
    async (kind, ext, mediaType) => {
      resolveMock.mockResolvedValueOnce({ type: 'file', url: `data:${mediaType};base64,AA`, mediaType })
      const legacy = {
        type: 'file',
        url: `file:///x/legacy.${ext}`,
        mediaType: 'application/octet-stream'
      } as CherryMessagePart
      const [out] = await prepareChatMessages([userMessage([legacy])] as UIMessage[], {
        attachments: [],
        nativeSupport: NONE,
        isToolCapable: true
      })

      expect(getByIdMock).not.toHaveBeenCalled()
      expect(out.parts).toEqual([
        { type: 'text', text: `[${kind} attachment omitted: this model does not accept ${kind} input]` }
      ])
    }
  )

  it.each([
    ['audio', 'wav', 'audio/wav'],
    ['video', 'mp4', 'video/mp4']
  ] as const)('keeps a normalized legacy %s part when the endpoint accepts it', async (_kind, ext, mediaType) => {
    const materialized = { type: 'file', url: `data:${mediaType};base64,AA`, mediaType }
    resolveMock.mockResolvedValueOnce(materialized)
    const legacy = {
      type: 'file',
      url: `file:///x/legacy.${ext}`,
      mediaType: 'application/octet-stream'
    } as CherryMessagePart

    const [out] = await prepareChatMessages([userMessage([legacy])] as UIMessage[], {
      attachments: [],
      nativeSupport: ALL,
      isToolCapable: true
    })

    expect(getByIdMock).not.toHaveBeenCalled()
    expect(out.parts).toEqual([materialized])
  })
})

describe('collectFileAttachments', () => {
  it('flattens fileEntry attachments with unique handles, preserving the display name', () => {
    const messages = [
      userMessage([fileWithEntry('e1', 'report.pdf', 'application/pdf')]),
      userMessage([fileWithEntry('e2', 'report.pdf', 'application/pdf')])
    ] as UIMessage[]
    expect(collectFileAttachments(messages)).toMatchObject([
      { fileEntryId: 'e1', displayName: 'report.pdf' },
      { fileEntryId: 'e2', displayName: 'report.pdf' }
    ])
  })

  it('disambiguates a generated alias that would collide with a real name', () => {
    const messages = [
      userMessage([fileWithEntry('e1', 'a.txt', 'text/plain')]),
      userMessage([fileWithEntry('e2', 'a.txt (2)', 'text/plain')]),
      userMessage([fileWithEntry('e3', 'a.txt', 'text/plain')])
    ] as UIMessage[]
    const handles = collectFileAttachments(messages).map((a) => a.handle)

    expect(new Set(handles).size).toBe(3)
  })

  it('ignores file parts without a fileEntryId', () => {
    const legacy = { type: 'file', url: 'file:///x/legacy.pdf', mediaType: 'application/pdf' } as CherryMessagePart
    expect(collectFileAttachments([userMessage([legacy])] as UIMessage[])).toEqual([])
  })

  it('ignores orphaned modern file parts but keeps matching and legacy attachments', () => {
    const messages = [
      userMessage([
        composerText('attached', 'live-source'),
        fileWithEntry('live', 'live.png', 'image/png', 'live-source'),
        fileWithEntry('stale', 'stale.png', 'image/png', 'stale-source'),
        fileWithEntry('legacy', 'legacy.png', 'image/png')
      ])
    ] as UIMessage[]

    expect(collectFileAttachments(messages)).toEqual([
      { fileEntryId: 'live', handle: 'live.png', displayName: 'live.png' },
      { fileEntryId: 'legacy', handle: 'legacy.png', displayName: 'legacy.png' }
    ])
  })
})

describe('OpenAI audio route restrictions', () => {
  it.each([
    ['audio/ogg', 'ogg', false],
    ['audio/x-flac', 'flac', false],
    ['audio/aac', 'aac', false],
    ['audio/wav', 'wav', true],
    ['audio/mpeg', 'mp3', true],
    ['audio/mp3', 'mp3', true]
  ] as const)('keeps Chat Completions history sendable with %s', async (mediaType, ext, supported) => {
    const support = resolveNativeFileSupport(makeProvider(), makeModel({ inputModalities: ['text', 'audio'] }), {
      aiSdkProviderId: 'openai-chat',
      runtimeProviderId: 'openai-chat',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    const part = { type: 'file' as const, filename: 'recording', mediaType, url: `data:${mediaType};base64,QUFB` }
    resolveMock.mockResolvedValue(part)
    getByIdMock.mockResolvedValue({ ext })
    for (const source of [part, fileWithEntry('audio-entry', 'recording', mediaType)]) {
      const [out] = await run([source, { type: 'text', text: 'Continue' }], support)
      if (supported) expect(out.parts[0]).toEqual(part)
      else expect(out.parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('omitted') })
      expect(textOf(out.parts)).toContain('Continue')
    }
  })

  it.each(['audio/aac', 'audio/flac', 'audio/wav'])(
    'omits unsupported or oversized historical %s files and keeps the next turn sendable',
    async (mediaType) => {
      const data = mediaType === 'audio/wav' ? Buffer.alloc(40 * 1024 * 1024) : Buffer.from('recording')
      const part = {
        type: 'file' as const,
        filename: 'recording',
        mediaType,
        url: `data:${mediaType};base64,${data.toString('base64')}`
      }
      resolveMock.mockResolvedValue(part)
      getByIdMock.mockResolvedValue({ ext: mediaType === 'audio/wav' ? 'wav' : mediaType.split('/')[1] })
      for (const source of [part, fileWithEntry('audio-entry', 'recording', mediaType)]) {
        const [out] = await run([source, { type: 'text', text: 'Continue' }], {
          ...ALL,
          audioInputPolicy: 'openai-responses'
        })
        expect(out.parts.some((p) => p.type === 'file')).toBe(false)
        expect(textOf(out.parts).join(' ')).toMatch(/audio.*omitted/)
        expect(textOf(out.parts)).toContain('Continue')
      }
      const [gemini] = await run([part], ALL)
      expect(gemini.parts[0].type).toBe('file')
    }
  )

  it('omits oversized inline audio whose data URL scheme is mixed-case', async () => {
    const data = Buffer.alloc(40 * 1024 * 1024)
    const part = {
      type: 'file' as const,
      filename: 'recording',
      mediaType: 'audio/wav',
      url: `DATA:audio/wav;base64,${data.toString('base64')}`
    }
    resolveMock.mockResolvedValue(part)
    const [out] = await run([part, { type: 'text', text: 'Continue' }], {
      ...ALL,
      audioInputPolicy: 'openai-responses'
    })
    expect(out.parts.some((p) => p.type === 'file')).toBe(false)
    expect(textOf(out.parts).join(' ')).toMatch(/audio.*omitted/)
    expect(textOf(out.parts)).toContain('Continue')
  })
})

describe('HEIF routing', () => {
  it('rejects a non-vision HEIF before any OCR request', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.HEIC' })
    await expect(run([fileWithEntry('heif-entry', 'photo.heic', 'image/heic')], NONE)).rejects.toMatchObject({
      name: 'HeifAttachmentError',
      i18nKey: 'heif_non_vision_unsupported',
      detailI18nKey: 'heif_detail_non_vision'
    })
    expect(ocrMock).not.toHaveBeenCalled()
  })
  it('omits a historical non-vision HEIF so a later text-only turn succeeds', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heic' })
    const past = userMessage([fileWithEntry('heif-old', 'photo.heic', 'image/heic')])
    const current = userMessage([{ type: 'text', text: 'follow-up question' }])
    const messages = [past, current] as UIMessage[]

    const out = await prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: NONE,
      isToolCapable: true
    })

    expect(textOf(out[0].parts)).toEqual([
      '[image attachment "photo.heic" omitted: this model does not accept image input]'
    ])
    expect(textOf(out[1].parts)).toEqual(['follow-up question'])
    expect(ocrMock).not.toHaveBeenCalled()
  })
  it('keeps a non-vision HEIF as a file part for a path-forwarding caller', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heic' })
    const part = fileWithEntry('heif-entry', 'photo.heic', 'image/heic')

    const [out] = await prepareChatMessages([userMessage([part])] as UIMessage[], {
      attachments: [{ fileEntryId: 'heif-entry', handle: 'photo.heic', displayName: 'photo.heic' }],
      nativeSupport: NONE,
      isToolCapable: true,
      keepUnroutableFileParts: true
    })

    expect(out.parts).toEqual([part])
    expect(ocrMock).not.toHaveBeenCalled()
  })
  it('keeps a HEIF file part when conversion fails for a path-forwarding caller', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heif' })
    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    const part = fileWithEntry('heif-entry', 'photo.heif', 'image/heif')

    const [out] = await prepareChatMessages([userMessage([part])] as UIMessage[], {
      attachments: [{ fileEntryId: 'heif-entry', handle: 'photo.heif', displayName: 'photo.heif' }],
      nativeSupport: ALL,
      isToolCapable: true,
      keepUnroutableFileParts: true
    })

    expect(out.parts).toEqual([part])
  })
  it('rethrows abort errors for a path-forwarding caller even on HEIF parts', async () => {
    const controller = new AbortController()
    controller.abort()
    getByIdMock.mockResolvedValueOnce({ ext: '.heic' })
    const abortError = new DOMException('Aborted', 'AbortError')
    resolveMock.mockRejectedValueOnce(abortError)
    const part = fileWithEntry('heif-entry', 'photo.heic', 'image/heic')

    await expect(
      prepareChatMessages([userMessage([part])] as UIMessage[], {
        attachments: [{ fileEntryId: 'heif-entry', handle: 'photo.heic', displayName: 'photo.heic' }],
        nativeSupport: ALL,
        isToolCapable: true,
        keepUnroutableFileParts: true,
        signal: controller.signal
      })
    ).rejects.toThrow('Aborted')
  })
  it('lets a conversion failure stop vision dispatch rather than becoming a generic note', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heif' })
    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    await expect(run([fileWithEntry('heif-entry', 'photo.heif', 'image/heif')], ALL)).rejects.toBeInstanceOf(
      HeifAttachmentError
    )
  })
  it('omits a historical vision HEIF when conversion fails so a later text-only turn succeeds', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heif' })
    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    const past = userMessage([fileWithEntry('heif-old', 'photo.heif', 'image/heif')])
    const current = userMessage([{ type: 'text', text: 'follow-up question' }])
    const messages = [past, current] as UIMessage[]

    const out = await prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: ALL,
      isToolCapable: true
    })

    expect(textOf(out[0].parts)).toEqual(['[image attachment "photo.heif" omitted: could not convert HEIF image]'])
    expect(textOf(out[1].parts)).toEqual(['follow-up question'])
  })
  it('handles legacy HEIF conversion failures across historical, current, and path-forwarding turns', async () => {
    const legacy = {
      type: 'file',
      url: 'file:///x/legacy.heic',
      mediaType: 'image/heic',
      filename: 'legacy.heic'
    } as CherryMessagePart
    const current = userMessage([{ type: 'text', text: 'follow-up question' }])

    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    const historicalOut = await prepareChatMessages([userMessage([legacy]), current] as UIMessage[], {
      attachments: [],
      nativeSupport: ALL,
      isToolCapable: true
    })
    expect(textOf(historicalOut[0].parts)).toEqual([
      '[image attachment "legacy.heic" omitted: could not convert HEIF image]'
    ])
    expect(textOf(historicalOut[1].parts)).toEqual(['follow-up question'])

    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    await expect(
      prepareChatMessages([userMessage([legacy])] as UIMessage[], {
        attachments: [],
        nativeSupport: ALL,
        isToolCapable: true
      })
    ).rejects.toBeInstanceOf(HeifAttachmentError)

    resolveMock.mockRejectedValueOnce(new HeifAttachmentError())
    const [forwarded] = await prepareChatMessages([userMessage([legacy])] as UIMessage[], {
      attachments: [],
      nativeSupport: ALL,
      isToolCapable: true,
      keepUnroutableFileParts: true
    })
    expect(forwarded.parts).toEqual([legacy])
  })
  it('preserves ordinary materialization failures as the existing generic note', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.png' })
    resolveMock.mockRejectedValueOnce(new Error('ordinary failure'))
    const [out] = await run([fileWithEntry('entry', 'photo.png', 'image/png')], ALL)
    expect(out.parts.some((part) => part.type === 'file')).toBe(false)
    expect(textOf(out.parts).join('')).toContain('could not read')
  })
})

it('delivers only the decoded PNG part to a vision model through the real materializer', async () => {
  const { materializeNativeFilePart } = await vi.importActual<typeof FileProcessorModule>('../fileProcessor')
  const bytes = readFileSync('tests/fixtures/heif/quadrants.heic')
  MockApplicationUtils.setService('HeifRenditionService', { getRendition: async () => transcodeHeifToPng(bytes) })
  getByIdMock.mockResolvedValueOnce({ ext: '.heic' }).mockResolvedValueOnce({ ext: '.heic' })
  resolveMock.mockImplementationOnce(materializeNativeFilePart)
  const [out] = await run([fileWithEntry('heif-vision', 'photo.heic', 'image/heic')], ALL)
  const file = out.parts.find((part) => part.type === 'file')
  expect(file).toMatchObject({ mediaType: 'image/png', filename: 'photo.png' })
  await assertQuadrants(Buffer.from(file!.url.split(',')[1], 'base64'))
  expect(file?.url.startsWith('data:image/png;base64,')).toBe(true)
  expect(Buffer.from(file!.url.split(',')[1], 'base64').subarray(0, 4).toString('hex')).toBe('89504e47')
  expect(ocrMock).not.toHaveBeenCalled()
})

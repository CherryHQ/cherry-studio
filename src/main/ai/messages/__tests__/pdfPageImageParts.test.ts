vi.mock('../attachmentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker('./src/main/ai/messages/attachmentWorker.ts', {
        ...options,
        execArgv: ['--require', 'tsx/cjs'],
        env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.node.json' }
      })
  }
})

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { generateText, type UIMessage } from 'ai'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { NativeFileSupport } from '@main/ai/runtime/aiSdk/params/nativeFileSupport'

import { collectFileAttachments, prepareChatMessages } from '../attachmentRouting'
import { toModelMessages } from '../messageRules'

const { read, getVersion } = vi.hoisted(() => ({
  read: vi.fn<
    (
      _entryId: string,
      options: { encoding: 'base64' | 'binary' }
    ) => Promise<{ content: string | Uint8Array; mime: string }>
  >(),
  getVersion: vi.fn<() => Promise<{ mtime: number; size: number }>>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    FileManager: { getVersion, read, getById: async () => ({ ext: 'pdf' }) }
  })
})

const VISION: NativeFileSupport = { image: true, pdf: false, audio: false, video: false }
const VISION_CAPS = { image: true, audio: false, video: false }
const messages: UIMessage[] = [
  {
    id: 'message',
    role: 'user',
    parts: [
      {
        type: 'file',
        filename: 'bid.pdf',
        mediaType: 'application/pdf',
        url: 'data:application/pdf;base64,JVBERg==',
        providerMetadata: { cherry: { fileEntryId: 'bid' } }
      }
    ]
  }
]

async function prepare(nativeSupport = VISION) {
  const [message] = await prepareChatMessages(messages, {
    attachments: collectFileAttachments(messages),
    nativeSupport,
    isToolCapable: false
  })
  return message.parts
}

async function uploadPdf(pages: string[]) {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const scan = await pdf.embedPng(
    await sharp({ create: { width: 50, height: 100, channels: 3, background: '#d04040' } })
      .png()
      .toBuffer()
  )
  for (const content of pages) {
    const page = pdf.addPage([150, 300])
    if (content === 'scan') page.drawImage(scan, { x: 0, y: 0, width: 150, height: 300 })
    else page.drawText(content, { x: 5, y: 100, size: 8, font })
  }
  const bytes = await pdf.save()
  read.mockImplementation(async (_entryId, { encoding }) => ({
    content: encoding === 'base64' ? Buffer.from(bytes).toString('base64') : bytes,
    mime: 'application/pdf'
  }))
}

beforeEach(() => {
  MockMainCacheServiceUtils.resetMocks()
  read.mockReset()
  getVersion.mockReset().mockResolvedValue({ mtime: 1, size: 2 })
})

describe('scanned PDF attachments', () => {
  it('sends scanned page pixels and extracted text together in the model message', async () => {
    await uploadPdf(['Bid terms', 'scan'])

    const parts = await prepare()
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        id: 'test-response',
        created: 1,
        model: 'vision',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    )
    const model = createOpenAICompatible({ name: 'test', baseURL: 'https://provider.invalid/v1', fetch })('vision')
    await generateText({
      model,
      messages: await toModelMessages([{ ...messages[0], parts }], VISION_CAPS),
      maxRetries: 0
    })

    const request = JSON.parse(String(fetch.mock.calls[0][1]?.body))
    expect(request.messages).toMatchObject([
      {
        role: 'user',
        content: [
          { type: 'text', text: expect.stringContaining('Bid terms') },
          { type: 'text', text: '[PDF "bid.pdf" page 2]' },
          { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } }
        ]
      }
    ])
    const imageUrl: string = request.messages[0].content[2].image_url.url
    const jpeg = Buffer.from(imageUrl.split(',')[1], 'base64')
    const { format, width, height } = await sharp(jpeg).metadata()
    expect({ format, width, height }).toEqual({ format: 'jpeg', width: 900, height: 1800 })
    const { dominant } = await sharp(jpeg).stats()
    expect(dominant.r).toBeGreaterThan(150)
    expect(dominant.g).toBeLessThan(120)
  })

  it('preserves the output for text-layer PDFs, including pages with short text', async () => {
    await uploadPdf(['Bid terms', 'End'])

    expect(await prepare()).toEqual(await prepare({ ...VISION, image: false }))
  })

  it('keeps the native PDF route and the non-vision text fallback', async () => {
    await uploadPdf(['scan'])

    expect(await prepare({ ...VISION, pdf: true })).toMatchObject([{ type: 'file', mediaType: 'application/pdf' }])
    expect(await prepare({ ...VISION, image: false })).toMatchObject([{ type: 'text' }])
  })

  it('caps the images from one PDF and tells the model about omitted pages', async () => {
    await uploadPdf(Array.from({ length: 11 }, () => 'scan'))

    const parts = await prepare()

    expect(parts.filter((part) => part.type === 'file')).toHaveLength(10)
    expect(parts.at(-1)).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Remaining pages without extractable text: 1')
    })
  })

  it('tells the model when an unreadable PDF cannot be sent as page images', async () => {
    read.mockResolvedValue({ content: new TextEncoder().encode('not a PDF'), mime: 'application/pdf' })

    expect(await prepare()).toContainEqual({
      type: 'text',
      text: 'Page images from PDF "bid.pdf" could not be read.'
    })
  })
})

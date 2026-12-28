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

import path from 'node:path'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { generateText, type UIMessage } from 'ai'
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { NativeFileSupport } from '@main/ai/runtime/aiSdk/params/nativeFileSupport'
import { resolveModelTokenDialect } from '@main/ai/tokens/dialect'
import { estimateModelMessagesFootprint } from '@main/ai/tokens/footprint'
import { getTextTokenizer } from '@main/ai/tokens/profiles'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { type AttachmentBudget, resolveAttachmentBudget } from '../attachmentBudget'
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
  const mocked = mockApplicationFactory({
    FileManager: { getVersion, read, getById: async () => ({ ext: 'pdf' }) }
  })
  mocked.application.getPath.mockImplementation((key: string) => {
    if (key !== 'feature.pdfjs.wasm') throw new Error(`Unexpected path: ${key}`)
    return path.resolve('node_modules/pdfjs-dist/wasm')
  })
  return mocked
})

const VISION: NativeFileSupport = { image: true, pdf: false, audio: false, video: false }
const VISION_CAPS = { image: true, audio: false, video: false }
const messageWith = (...names: string[]): UIMessage => ({
  id: 'message',
  role: 'user',
  parts: names.map((name) => ({
    type: 'file',
    filename: `${name}.pdf`,
    mediaType: 'application/pdf',
    url: 'data:application/pdf;base64,JVBERg==',
    providerMetadata: { cherry: { fileEntryId: name } }
  }))
})
const messages = [messageWith('bid')]

async function prepare(nativeSupport = VISION, budget?: AttachmentBudget, input = messages) {
  const [message] = await prepareChatMessages(input, {
    attachments: collectFileAttachments(input),
    nativeSupport,
    isToolCapable: false,
    budget
  })
  return message.parts
}

/** A 50x100 JPEG 2000 image filled with #d04040. */
const JPEG2000 = Buffer.from(
  'AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAZAAAADIAAwcHAAAAAAAPY29scgEAAAAAABAAAAC7anAyY/9P/1EALwAAAAAAMgAAAGQAAAAAAAAAAAAAADIAAABkAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAAUEBAAB/1wAE0BASEhQSEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAANAAB/5PPtCAUABHgAhH/f8+0DBFQF8+0DBFQF4CAgICAgICAgICAgICAgP/Z',
  'base64'
)

async function uploadPdf(pages: string[], { scanData }: { scanData?: Uint8Array } = {}) {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const scan = await pdf.embedPng(
    await sharp({ create: { width: 50, height: 100, channels: 3, background: '#d04040' } })
      .png()
      .toBuffer()
  )
  // Shared by every page that uses it, like a scanner's repeated image.
  const jpeg2000 = pdf.context.register(
    pdf.context.stream(scanData ?? JPEG2000, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 50,
      Height: 100,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      Filter: 'JPXDecode'
    })
  )
  for (const content of pages) {
    const page = pdf.addPage([150, 300])
    if (content === 'jpeg2000') {
      page.node.setXObject(PDFName.of('Scan'), jpeg2000)
      page.node.addContentStream(pdf.context.register(pdf.context.stream('q 150 0 0 300 0 0 cm /Scan Do Q')))
    } else if (content === 'noise') {
      const noise = await sharp({
        create: {
          width: 900,
          height: 1800,
          channels: 3,
          background: '#808080',
          noise: { type: 'gaussian', mean: 128, sigma: 90 }
        }
      })
        .jpeg()
        .toBuffer()
      page.drawImage(await pdf.embedJpg(noise), { x: 0, y: 0, width: 150, height: 300 })
    } else if (content === 'scan') page.drawImage(scan, { x: 0, y: 0, width: 150, height: 300 })
    else page.drawText(content, { x: 5, y: 100, size: 8, font })
  }
  await servePdf(pdf)
}

async function servePdf(pdf: PDFDocument) {
  const bytes = await pdf.save()
  read.mockImplementation(async (_entryId, { encoding }) => ({
    content: encoding === 'base64' ? Buffer.from(bytes).toString('base64') : bytes,
    mime: 'application/pdf'
  }))
}

/** One page per entry, each filled by a 50x100 image that is drawn as `kind` says. `size` applies to inline images. */
async function uploadPainted(
  pages: { kind: 'inline' | 'inline mask' | 'mask'; data: Uint8Array; size?: [width: string, height: string] }[]
) {
  const pdf = await PDFDocument.create()
  for (const { kind, data, size = ['/W 50', '/H 100'] } of pages) {
    const page = pdf.addPage([150, 300])
    let paint: Uint8Array = Buffer.from('/Scan Do')
    if (kind === 'mask') {
      const mask = { Type: 'XObject', Subtype: 'Image', Width: 50, Height: 100, ImageMask: true, Filter: 'JBIG2Decode' }
      page.node.setXObject(PDFName.of('Scan'), pdf.context.register(pdf.context.stream(data, mask)))
    } else {
      const format = kind === 'inline' ? '/CS /RGB /BPC 8 /F /JPXDecode' : '/IM true /BPC 1 /F /JBIG2Decode'
      paint = Buffer.concat([Buffer.from(`BI ${size.join(' ')} ${format} ID `), data, Buffer.from('\nEI')])
    }
    const content = Buffer.concat([Buffer.from('q 150 0 0 300 0 0 cm '), paint, Buffer.from(' Q')])
    page.node.addContentStream(pdf.context.register(pdf.context.stream(content)))
  }
  await servePdf(pdf)
}

async function openAiVision(contextWindow: number) {
  const provider = makeProvider({ id: 'openai' })
  const model = makeModel({ id: 'openai::vision', providerId: 'openai', contextWindow })
  const budget = await resolveAttachmentBudget({
    provider,
    model,
    system: undefined,
    tools: undefined,
    maxOutputTokens: undefined,
    messages: [],
    mediaCapabilities: VISION_CAPS
  })
  const dialect = resolveModelTokenDialect(provider, model)
  const tokenizer = await getTextTokenizer(dialect)
  const footprint = async (parts: UIMessage['parts']) =>
    estimateModelMessagesFootprint(await toModelMessages([{ ...messages[0], parts }], VISION_CAPS), {
      dialect,
      tokenizer
    })
  return { budget: budget!, footprint }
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

  it('decodes JPEG 2000 scans', async () => {
    await uploadPdf(['jpeg2000'])

    const image = (await prepare()).find((part) => part.type === 'file')
    const { dominant } = await sharp(Buffer.from(image!.url.split(',')[1], 'base64')).stats()
    expect(dominant.r).toBeGreaterThan(150)
    expect(dominant.g).toBeLessThan(120)
  })

  it('reports each page whose scan cannot be decoded instead of sending a blank image', async () => {
    const damaged = JPEG2000.subarray(0, 100)
    await uploadPdf(['jpeg2000', 'scan', 'jpeg2000', 'jpeg2000', 'jpeg2000'], { scanData: damaged })

    const parts = await prepare()

    expect(parts.filter((part) => part.type === 'file')).toHaveLength(1)
    expect(parts).toContainEqual({
      type: 'text',
      text: 'Pages of PDF "bid.pdf" that could not be sent as images: 1, 3, 4, 5.'
    })
  })

  it('reports a damaged inline image or image mask, which pdf.js drops without a trace', async () => {
    // A JBIG2 segment of a type that does not exist.
    const damagedMask = Uint8Array.from([0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0])
    await uploadPainted([
      { kind: 'inline', data: JPEG2000 },
      { kind: 'inline', data: JPEG2000.subarray(0, 100) },
      { kind: 'inline mask', data: damagedMask },
      { kind: 'mask', data: damagedMask }
    ])

    const parts = await prepare()

    expect(parts.slice(1).map((part) => (part.type === 'text' ? part.text : part.type))).toEqual([
      '[PDF "bid.pdf" page 1]',
      'file',
      'Pages of PDF "bid.pdf" that could not be sent as images: 2, 3, 4.'
    ])
  })

  it('reports an image without a numeric size, which pdf.js drops without a trace', async () => {
    const mask = Buffer.alloc(700)
    await uploadPainted([
      { kind: 'inline', data: JPEG2000, size: ['', ''] },
      { kind: 'inline', data: JPEG2000, size: ['/W 50', '/H /Tall'] },
      { kind: 'inline mask', data: mask, size: ['/W 50', ''] },
      { kind: 'inline', data: JPEG2000 }
    ])

    const parts = await prepare()

    expect(parts.slice(1).map((part) => (part.type === 'text' ? part.text : part.type))).toEqual([
      '[PDF "bid.pdf" page 4]',
      'file',
      'Pages of PDF "bid.pdf" that could not be sent as images: 1, 2, 3.'
    ])
  })

  it('renders a PDF with an oversized page once per file version', async () => {
    await uploadPdf(['scan', 'noise'])

    const first = await prepare()
    expect(first).toContainEqual({
      type: 'text',
      text: 'Pages of PDF "bid.pdf" that could not be sent as images: 2.'
    })
    expect(await prepare()).toEqual(first)
    expect(read).toHaveBeenCalledTimes(1)

    getVersion.mockResolvedValue({ mtime: 2, size: 2 })
    await prepare()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps page images and text inside a known context window', async () => {
    await uploadPdf(['Bid terms', ...Array.from({ length: 10 }, () => 'scan')])
    const contextWindow = 8_000
    const { budget, footprint } = await openAiVision(contextWindow)

    const parts = await prepare(VISION, budget)

    const sent = parts.filter((part) => part.type === 'file').length
    expect(sent).toBeGreaterThan(0)
    expect(sent).toBeLessThan(10)
    const notes = parts.filter((part) => part.type === 'text' && part.text.includes('the request has no room'))
    const unsent = Array.from({ length: 10 - sent }, (_, i) => sent + 2 + i).join(', ')
    expect(notes).toEqual([{ type: 'text', text: expect.stringMatching(new RegExp(`: ${unsent}\\.$`)) }])
    expect(parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Bid terms') })
    expect(await footprint(parts)).toBeLessThan(contextWindow)
  })

  it('keeps the notes for omitted pages of several PDFs inside a small context window', async () => {
    await uploadPdf(Array.from({ length: 10 }, () => 'scan'))
    const contextWindow = 4_096
    const { budget, footprint } = await openAiVision(contextWindow)

    const parts = await prepare(VISION, budget, [messageWith('bid', 'invoice', 'contract', 'plan')])

    expect(parts.some((part) => part.type === 'file')).toBe(true)
    for (const name of ['bid', 'invoice', 'contract', 'plan']) {
      const notes = parts.filter((part) => part.type === 'text' && part.text.startsWith(`Pages of PDF "${name}.pdf"`))
      expect(notes).toHaveLength(1)
    }
    expect(await footprint(parts)).toBeLessThan(contextWindow)
  })

  it('keeps one failure note per PDF inside a small context window', async () => {
    await uploadPainted(Array.from({ length: 10 }, () => ({ kind: 'inline', data: JPEG2000, size: ['', ''] })))
    const contextWindow = 4_096
    const { budget, footprint } = await openAiVision(contextWindow)
    const names = [0, 1, 2, 3].map((index) => 'a1'.repeat(60) + index)

    const parts = await prepare(VISION, budget, [messageWith(...names)])

    for (const name of names) {
      const notes = parts.filter((part) => part.type === 'text' && part.text.startsWith(`Pages of PDF "${name}.pdf"`))
      expect(notes).toEqual([
        { type: 'text', text: expect.stringMatching(/could not be sent as images: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10\.$/) }
      ])
    }
    expect(await footprint(parts)).toBeLessThan(contextWindow)
  })

  it('replaces the notes of several PDFs with one short note when even the notes do not fit', async () => {
    await uploadPdf(['scan', 'jpeg2000'], { scanData: JPEG2000.subarray(0, 100) })
    const { budget } = await openAiVision(4_096)
    const names = [0, 1, 2, 3].map((index) => 'a1'.repeat(60) + index)
    const small = { ...budget, tokens: 300 }

    const parts = await prepare(VISION, small, [messageWith(...names)])

    expect(parts.filter((part) => part.type === 'file')).toEqual([])
    const notes = parts.filter((part) => part.type === 'text' && part.text.includes('sent as image'))
    expect(notes).toEqual([
      { type: 'text', text: 'Pages of the attached PDFs were not sent as images, because the request has no room.' }
    ])
    expect(budget.price(notes[0].type === 'text' ? notes[0].text : '')).toBeLessThan(small.tokens)
  })

  it('tells the model when an unreadable PDF cannot be sent as page images', async () => {
    read.mockResolvedValue({ content: new TextEncoder().encode('not a PDF'), mime: 'application/pdf' })

    expect(await prepare()).toContainEqual({
      type: 'text',
      text: 'Page images from PDF "bid.pdf" could not be read.'
    })
  })
})

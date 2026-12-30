import { randomBytes } from 'node:crypto'

import type { FetchFunction } from '@ai-sdk/provider-utils'
import type Sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { t } from '@main/i18n'

import { GOOGLE_INLINE_REQUEST_MAX_BYTES, withMaskedGoogleInlineLimit } from '../maskedGoogleInlineLimit'

const { loadSharp, encode } = vi.hoisted(() => ({ loadSharp: vi.fn(), encode: vi.fn() }))
vi.mock('sharp', async (importOriginal) => {
  loadSharp()
  const actual = await importOriginal<{ default: typeof Sharp }>()
  return { default: encode.mockImplementation(actual.default) }
})

const sharp = (await vi.importActual<{ default: typeof Sharp }>('sharp')).default
const endpoint = 'https://example.test/v1beta/models/google/gemini-nano-banana-3-preview:generateContent'
const reference = { inlineData: { mimeType: 'image/png', data: 'cmVm' } }
const mask = { inlineData: { mimeType: 'image/png', data: 'bWFzaw==' }, imageMetadata: { referenceType: 'MASK' } }
const baseMetadata = { referenceType: 'BASE_IMAGE' }
const generationConfig = { imageConfig: { aspectRatio: '3:2' } }

function imageBody(base: object, targetBytes = 20_000_001, padPrompt = false) {
  const prompt = { text: '蒙版"\\\n' }
  const parts = [prompt, reference, { ...base, imageMetadata: baseMetadata }, mask]
  const body = JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig })
  const padding = ' '.repeat(targetBytes - Buffer.byteLength(body, 'utf8'))
  if (!padPrompt) return body + padding
  prompt.text += padding
  return JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig })
}

async function pngBase() {
  const png = await sharp({ create: { width: 12, height: 8, channels: 4, background: '#88442280' } })
    .png()
    .toBuffer()
  return { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }
}

describe('withMaskedGoogleInlineLimit', () => {
  const response = new Response()
  const next = vi.fn<FetchFunction>(async () => response)
  const fetch = withMaskedGoogleInlineLimit(next)
  const localError = () => ({ code: 'REMOTE_ERROR', message: t('paintings.generate_failed') })

  beforeEach(() => {
    next.mockClear()
    encode.mockClear()
  })

  it('forwards exactly 20,000,000 UTF-8 bytes without parsing or loading sharp', async () => {
    const body = imageBody(await pngBase(), 20_000_000, true)
    expect(Buffer.byteLength(body, 'utf8')).toBe(20_000_000)
    const init = { method: 'POST', body }
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const result = await fetch(endpoint, init)
      expect(parse).not.toHaveBeenCalled()
      expect(loadSharp).not.toHaveBeenCalled()
      expect(result).toBe(response)
      expect(next.mock.calls[0]?.[1]).toBe(init)
    } finally {
      parse.mockRestore()
    }
  })

  it('replaces only the BASE_IMAGE at 20,000,001 bytes', async () => {
    const png = await sharp(randomBytes(64 * 64 * 3), { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer()
    const body = imageBody({ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }, 20_000_001, true)
    expect(Buffer.byteLength(body, 'utf8')).toBe(GOOGLE_INLINE_REQUEST_MAX_BYTES + 1)
    const original = JSON.parse(body)
    const input = new URL(endpoint + '?key=test')
    const headers = { 'content-type': 'application/json' }
    const signal = new AbortController().signal

    expect(await fetch(input, { method: 'post', body, headers, signal })).toBe(response)

    expect(next).toHaveBeenCalledExactlyOnceWith(input, { method: 'post', headers, signal, body: expect.any(String) })
    const output = next.mock.calls[0]?.[1]?.body as string
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(20_000_000)
    const parsed = JSON.parse(output)
    const { inlineData } = parsed.contents[0].parts[2]
    expect(inlineData.mimeType).toBe('image/jpeg')
    expect(await sharp(Buffer.from(inlineData.data, 'base64')).metadata()).toMatchObject({
      format: 'jpeg',
      width: 64,
      height: 64,
      channels: 3,
      hasAlpha: false
    })
    original.contents[0].parts[2].inlineData = inlineData
    expect(parsed).toEqual(original)
  })

  it('preserves display dimensions for an orientation-6 base image', async () => {
    const rotated = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#884422' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer()
    const body = imageBody({ inlineData: { mimeType: 'image/jpeg', data: rotated.toString('base64') } })
    const input = new Request(endpoint, { method: 'POST' })
    await fetch(input, { method: input.method, body })
    const { inlineData } = JSON.parse(next.mock.calls[0]?.[1]?.body as string).contents[0].parts[2]
    const metadata = await sharp(Buffer.from(inlineData.data, 'base64')).metadata()
    expect(metadata).toMatchObject({ width: 8, height: 12, hasAlpha: false })
    expect(metadata.orientation).toBeUndefined()
  })

  it('keeps an orientation-6 WebP base aligned with its mask', async () => {
    const webp = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ff0000' } })
      .composite([
        { input: { create: { width: 32, height: 48, channels: 3, background: '#00ff00' } }, left: 32, top: 0 }
      ])
      .withMetadata({ orientation: 6 })
      .webp({ lossless: true })
      .toBuffer()
    const maskPng = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer()
    const maskPart = { ...mask, inlineData: { mimeType: 'image/png', data: maskPng.toString('base64') } }
    const body = imageBody({ inlineData: { mimeType: 'image/png', data: webp.toString('base64') } }).replace(
      JSON.stringify(mask),
      JSON.stringify(maskPart)
    )

    await fetch(endpoint, { method: 'POST', body })

    const parts = JSON.parse(next.mock.calls[0]?.[1]?.body as string).contents[0].parts
    const { inlineData } = parts[2]
    expect(inlineData.mimeType).toBe('image/jpeg')
    const jpeg = sharp(Buffer.from(inlineData.data, 'base64'))
    const metadata = await jpeg.metadata()
    expect(metadata).toMatchObject({ format: 'jpeg', width: 64, height: 48, channels: 3, hasAlpha: false })
    expect(metadata.orientation).toBeUndefined()
    expect(parts[3]).toEqual(maskPart)
    expect(await sharp(Buffer.from(parts[3].inlineData.data, 'base64')).metadata()).toMatchObject({
      width: 64,
      height: 48
    })

    const pixels = await jpeg.raw().toBuffer()
    const redOffset = (12 * 64 + 16) * 3
    const greenOffset = (12 * 64 + 48) * 3
    expect(pixels[redOffset]).toBeGreaterThan(240)
    expect(pixels[redOffset + 1]).toBeLessThan(15)
    expect(pixels[redOffset + 2]).toBeLessThan(15)
    expect(pixels[greenOffset]).toBeLessThan(15)
    expect(pixels[greenOffset + 1]).toBeGreaterThan(240)
    expect(pixels[greenOffset + 2]).toBeLessThan(15)
  })

  it.each([
    ['remote fileData', { fileData: { fileUri: 'https://example.test/base.png' } }],
    ['non-string data', { inlineData: { data: 123 } }],
    ['empty data', { inlineData: { data: '' } }],
    ['undecodable data', { inlineData: { data: 'AAAA' } }],
    [
      'over 100 million input pixels',
      {
        inlineData: {
          data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10001" height="10000"/>').toString('base64')
        }
      }
    ]
  ])('rejects an oversize request with %s locally', async (_label, base) => {
    await expect(fetch(endpoint, { method: 'POST', body: imageBody(base) })).rejects.toMatchObject(localError())
    expect(next).not.toHaveBeenCalled()
  })

  it.each(['{', '{"contents":[{"parts":[{"text":"no base"}]}]}'])(
    'rejects an oversize invalid body %s',
    async (json) => {
      await expect(fetch(endpoint, { method: 'POST', body: json.padEnd(20_000_001) })).rejects.toMatchObject(
        localError()
      )
      expect(next).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['POST', 'https://example.test/language-model'],
    ['POST', 'https://example.test/models/model:predict'],
    ['GET', endpoint]
  ])('passes through %s %s unchanged', async (method, url) => {
    const init = { method, body: ' '.repeat(20_000_001) }
    expect(await fetch(url, init)).toBe(response)
    expect(next).toHaveBeenCalledExactlyOnceWith(url, init)
    expect(next.mock.calls[0]?.[1]).toBe(init)
    expect(encode).not.toHaveBeenCalled()
  })

  it('passes through a non-string request body', async () => {
    const init = { method: 'POST', body: new FormData() }
    expect(await fetch(endpoint, init)).toBe(response)
    expect(next.mock.calls[0]?.[1]).toBe(init)
  })

  it('propagates a prior abort without encoding or sending an image', async () => {
    const controller = new AbortController()
    const reason = new Error('Cancelled')
    controller.abort(reason)
    const body = imageBody(await pngBase())
    await expect(fetch(endpoint, { method: 'POST', body, signal: controller.signal })).rejects.toBe(reason)
    expect(encode).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  it('propagates an abort during conversion before sending', async () => {
    const controller = new AbortController()
    const reason = new Error('Cancelled during conversion')
    const body = imageBody(await pngBase())
    encode.mockImplementationOnce((bytes, options) => {
      const pipeline = sharp(bytes, options)
      const convert = pipeline.toBuffer.bind(pipeline)
      return Object.assign(pipeline, {
        toBuffer: () => {
          controller.abort(reason)
          return convert()
        }
      })
    })
    await expect(fetch(endpoint, { method: 'POST', body, signal: controller.signal })).rejects.toBe(reason)
    expect(next).not.toHaveBeenCalled()
  })
})

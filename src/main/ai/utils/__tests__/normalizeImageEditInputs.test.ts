import { readFileSync } from 'node:fs'

import { OpenAICompatibleImageModel } from '@ai-sdk/openai-compatible'
import { generateImage } from 'ai'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import { t } from '@main/i18n'

import { normalizeImageEditInputs } from '../normalizeImageEditInputs'

function dataUrl(bytes: Buffer, mediaType = 'image/jpeg'): string {
  return `data:${mediaType};base64,${bytes.toString('base64')}`
}

function decodeDataUrl(value: string): Buffer {
  return Buffer.from(value.slice(value.indexOf(',') + 1), 'base64')
}

function photo() {
  return sharp({ create: { width: 32, height: 24, channels: 3, background: '#c85020' } })
}

function orientedWebp(orientation: number) {
  const width = 200
  const height = 160
  const topRow = Buffer.concat([
    Buffer.alloc(400, Buffer.from([255, 0, 0, 128])),
    Buffer.alloc(400, Buffer.from([0, 255, 0, 128]))
  ])
  const bottomRow = Buffer.concat([
    Buffer.alloc(400, Buffer.from([0, 0, 255, 128])),
    Buffer.alloc(400, Buffer.from([255, 255, 0, 128]))
  ])
  const rgba = Buffer.concat([Buffer.alloc(topRow.length * 80, topRow), Buffer.alloc(bottomRow.length * 80, bottomRow)])
  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .withMetadata({ orientation })
    .webp({ lossless: true })
    .toBuffer()
}

describe('normalizeImageEditInputs', () => {
  const animatedError = {
    name: 'PaintingGenerateError',
    code: 'REMOTE_ERROR',
    message: t('paintings.edit.animated_image_unsupported')
  }
  // Two 1x1 frames, red then green, with acTL before the first IDAT.
  const apng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAAxJREFUeJxj+M/AAAADAQEAyf6S7wAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQAKAADBDNoEAAAAEGZkQVQAAAACeJxjYPjPAAACAgEAGz+uYAAAAABJRU5ErkJggg=='

  it.each([false, true])(
    'keeps GIF pixels and dimensions in a PNG reference (transparent: %s)',
    async (transparent) => {
      const gif = await sharp(Buffer.from([255, 0, 0, 255, 0, 255, 0, transparent ? 0 : 255]), {
        raw: { width: 2, height: 1, channels: 4 }
      })
        .gif()
        .toBuffer()
      const png = dataUrl(await photo().png().toBuffer(), 'image/png')
      const original = dataUrl(gif, 'image/gif')
      const inputs = [png, original]
      const [base, reference] = await normalizeImageEditInputs(inputs, undefined, true)
      expect(base).toBe(png)
      expect(reference).toMatch(/^data:image\/png;base64,/)
      const output = sharp(decodeDataUrl(reference))
      expect(await output.metadata()).toMatchObject({ format: 'png', width: 2, height: 1 })
      expect(await output.ensureAlpha().raw().toBuffer()).toEqual(await sharp(gif).ensureAlpha().raw().toBuffer())
      expect(inputs).toEqual([png, original])
      if (transparent) {
        const [flat] = await normalizeImageEditInputs([original], undefined, true)
        expect(await sharp(decodeDataUrl(flat)).raw().toBuffer()).toEqual(Buffer.from([255, 0, 0, 255, 255, 255]))
      }
    }
  )

  it.each(['image/gif', 'image/png', 'application/octet-stream'])('checks GIF frames declared as %s', async (mime) => {
    const gif = await photo().gif().toBuffer()
    const animated = await sharp(Buffer.from([255, 0, 0, 0, 255, 0]), {
      raw: { width: 1, height: 2, pageHeight: 1, channels: 3 }
    })
      .gif({ delay: [100, 100] })
      .toBuffer()
    const png = dataUrl(await photo().png().toBuffer(), 'image/png')
    await expect(normalizeImageEditInputs([png, dataUrl(animated, mime)])).rejects.toMatchObject(animatedError)
    const [converted] = await normalizeImageEditInputs([dataUrl(gif, mime)])
    expect(await sharp(decodeDataUrl(converted)).metadata()).toMatchObject({ format: 'png' })
  })

  it('reports animation even when the combined frame area exceeds the pixel limit', async () => {
    // Enlarge the logical screen and both frame descriptors without allocating 120 million pixels.
    const gif = Buffer.from(
      'R0lGODlhAQABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAQABAAACAkwBACH5BAUKAAAALAAAAAABAAEAgExpcQD/AAICTAEAOw==',
      'base64'
    )
    for (const offset of [6, gif.indexOf(0x2c) + 5, gif.lastIndexOf(0x2c) + 5]) {
      gif.writeUInt16LE(10000, offset)
      gif.writeUInt16LE(6000, offset + 2)
    }
    expect(await sharp(gif).metadata()).toMatchObject({ width: 10000, height: 6000, pages: 2 })
    await expect(normalizeImageEditInputs([dataUrl(gif, 'image/gif')])).rejects.toMatchObject(animatedError)
  })

  it('rejects APNG and animated WebP but preserves static WebP and remote GIF URLs', async () => {
    const webp = await photo().webp().toBuffer()
    const inputs = [dataUrl(webp, 'image/webp'), 'https://example.com/photo.gif']
    expect(await normalizeImageEditInputs(inputs)).toEqual(inputs)
    const animated = await sharp([webp, await photo().negate().png().toBuffer()], { join: { animated: true } })
      .webp()
      .toBuffer()
    await expect(normalizeImageEditInputs([dataUrl(animated, 'image/webp')])).rejects.toMatchObject(animatedError)
    await expect(normalizeImageEditInputs([apng])).rejects.toMatchObject(animatedError)
  })

  it.each(['png', 'jpeg', 'webp'] as const)('corrects a GIF label on %s without re-encoding', async (format) => {
    const bytes = await photo().toFormat(format).toBuffer()
    expect(await normalizeImageEditInputs([dataUrl(bytes, 'IMAGE/GIF')])).toEqual([dataUrl(bytes, 'image/' + format)])
  })

  it('rejects unreadable and unsupported GIF attachments locally', async () => {
    for (const bytes of [Buffer.from('GIF89a'), Buffer.alloc(0), await photo().tiff().toBuffer()]) {
      await expect(normalizeImageEditInputs([dataUrl(bytes, 'image/gif')])).rejects.toMatchObject({
        name: 'PaintingGenerateError',
        code: 'REMOTE_ERROR',
        message: t('paintings.edit.unsupported_image_format')
      })
    }
  })

  it('uploads static GIF as PNG through the CherryIN edits endpoint', async () => {
    const gif = await photo().gif().toBuffer()
    const png = await photo().png().toBuffer()
    const requests: Request[] = []
    const model = new OpenAICompatibleImageModel('openai/gpt-image-2.6-flare', {
      provider: 'cherryin',
      url: ({ path }) => `https://open.cherryin.net/v1${path}`,
      headers: () => ({}),
      fetch: async (url, init) => {
        requests.push(new Request(url, init))
        return Response.json({ data: [{ b64_json: png.toString('base64') }] })
      }
    })
    await generateImage({
      model,
      prompt: { text: 'Edit', images: await normalizeImageEditInputs([dataUrl(gif, 'image/gif')]) },
      maxRetries: 0
    })
    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url).pathname).toBe('/v1/images/edits')
    const uploaded = (await requests[0].formData()).get('image') as File
    expect(uploaded.type).toBe('image/png')
    const output = sharp(Buffer.from(await uploaded.arrayBuffer()))
    expect(await output.metadata()).toMatchObject({ format: 'png', width: 32, height: 24 })
    expect(await output.raw().toBuffer()).toEqual(await sharp(gif).raw().toBuffer())
  })

  it('does not start reading an image when the request is already cancelled', async () => {
    const signal = AbortSignal.abort()
    const invalidJpeg = dataUrl(Buffer.from([0xff, 0xd8, 0xff, 0xe1]))
    await expect(normalizeImageEditInputs([invalidJpeg], signal)).rejects.toBe(signal.reason)
  })

  it.each([false, true])(
    'discards a cancelled conversion instead of returning or processing another image (next: %s)',
    async (hasNext) => {
      const controller = new AbortController()
      const reason = new DOMException('Cancelled', 'AbortError')
      const hdr = dataUrl(readFileSync(new URL('./fixtures/hdr.jpg', import.meta.url)))
      const encode = vi.spyOn(sharp.prototype, 'toBuffer').mockImplementationOnce(async () => {
        controller.abort(reason)
        return Buffer.alloc(0)
      })
      try {
        const images = hasNext ? [hdr, dataUrl(Buffer.from([0xff, 0xd8, 0xff, 0xe1]))] : [hdr]
        await expect(normalizeImageEditInputs(images, controller.signal)).rejects.toBe(reason)
      } finally {
        encode.mockRestore()
      }
    }
  )

  it('removes the HDR auxiliary image without resizing or replacing the SDR base with the gain map', async () => {
    const original = readFileSync(new URL('./fixtures/hdr.jpg', import.meta.url))
    expect((await sharp(original).metadata()).gainMap?.image.length).toBeGreaterThan(0)
    const inputs = [dataUrl(original)]
    const [result] = await normalizeImageEditInputs(inputs)
    const output = decodeDataUrl(result)
    const metadata = await sharp(output).metadata()

    expect(metadata).toMatchObject({ format: 'jpeg', width: 32, height: 24, space: 'srgb', channels: 3 })
    expect(metadata.gainMap).toBeUndefined()
    expect(metadata.xmp).toBeUndefined()
    expect(output.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
    const { data } = await sharp(output).raw().toBuffer({ resolveWithObject: true })
    const basePixels = await sharp(original).raw().toBuffer()
    for (const [channel, expected] of basePixels.subarray(0, 3).entries()) {
      expect(Math.abs(data[channel] - expected)).toBeLessThanOrEqual(5)
    }
    expect(inputs).toEqual([dataUrl(original)])
  })

  it('preserves pixel coordinates and EXIF orientation while stripping the gain map', async () => {
    const original = readFileSync(new URL('./fixtures/hdr-rotated.jpg', import.meta.url))
    expect(await sharp(original).metadata()).toMatchObject({ orientation: 6, gainMap: expect.any(Object) })
    const [result] = await normalizeImageEditInputs([dataUrl(original)])
    const metadata = await sharp(decodeDataUrl(result)).metadata()

    expect(metadata).toMatchObject({ width: 32, height: 24, orientation: 6 })
    expect(metadata.gainMap).toBeUndefined()
  })

  it('uses the actual JPEG bytes instead of trusting the declared MIME type', async () => {
    const original = readFileSync(new URL('./fixtures/hdr.jpg', import.meta.url))
    const [result] = await normalizeImageEditInputs([dataUrl(original, 'application/octet-stream')])

    expect(result.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect((await sharp(decodeDataUrl(result)).metadata()).gainMap).toBeUndefined()
  })

  it('preserves ordinary JPEG, transparent PNG, and remote URLs byte-for-byte and in order', async () => {
    const jpeg = await photo().withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const png = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } }
    })
      .png()
      .toBuffer()
    const inputs = [dataUrl(jpeg), dataUrl(png, 'image/png'), 'https://example.com/photo.jpg']

    expect(await normalizeImageEditInputs(inputs)).toEqual(inputs)
    expect(await normalizeImageEditInputs([])).toEqual([])
  })

  it('flattens the first RGBA PNG over white and preserves the second reference byte-for-byte', async () => {
    const base = await sharp(Buffer.from([10, 20, 30, 0, 0, 0, 255, 128, 40, 50, 60, 255]), {
      raw: { width: 3, height: 1, channels: 4 }
    })
      .png()
      .toBuffer()
    const reference = await photo().ensureAlpha(0).png().toBuffer()
    const inputs = [dataUrl(base, 'image/png'), dataUrl(reference, 'image/png')]

    const result = await normalizeImageEditInputs(inputs, undefined, true)

    expect(result[0]).toMatch(/^data:image\/png;base64,/)
    const output = sharp(decodeDataUrl(result[0]))
    expect(await output.metadata()).toMatchObject({ format: 'png', width: 3, height: 1, channels: 3, hasAlpha: false })
    const pixels = await output.raw().toBuffer()
    expect([...pixels.subarray(0, 3)]).toEqual([255, 255, 255])
    expect([
      [127, 127, 255],
      [128, 128, 255]
    ]).toContainEqual([...pixels.subarray(3, 6)])
    expect([...pixels.subarray(6, 9)]).toEqual([40, 50, 60])
    expect(result[1]).toBe(inputs[1])
    expect(inputs).toEqual([dataUrl(base, 'image/png'), dataUrl(reference, 'image/png')])
  })

  it('removes the alpha channel even when all pixels are opaque and passes through RGB PNG', async () => {
    const rgba = await photo().ensureAlpha(1).png().toBuffer()
    const rgb = dataUrl(await photo().png().toBuffer(), 'image/png')

    const [result] = await normalizeImageEditInputs([dataUrl(rgba, 'image/png')], undefined, true)
    const output = sharp(decodeDataUrl(result))
    expect(await output.metadata()).toMatchObject({ format: 'png', channels: 3, hasAlpha: false })
    expect(await output.raw().toBuffer()).toEqual(await photo().raw().toBuffer())
    expect(await normalizeImageEditInputs([rgb], undefined, true)).toEqual([rgb])
  })

  it('converts a transparent WebP base image to an opaque PNG', async () => {
    const webp = await photo().ensureAlpha(0).webp().toBuffer()

    const [result] = await normalizeImageEditInputs([dataUrl(webp, 'image/webp')], undefined, true)

    expect(result).toMatch(/^data:image\/png;base64,/)
    expect(await sharp(decodeDataUrl(result)).metadata()).toMatchObject({ format: 'png', channels: 3, hasAlpha: false })
  })

  it.each([2, 3, 4, 5, 6, 7, 8])(
    'preserves WebP pixel coordinates when EXIF orientation is %i',
    async (orientation) => {
      const webp = await orientedWebp(orientation)
      expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', hasAlpha: true, orientation })

      const [result] = await normalizeImageEditInputs([dataUrl(webp, 'image/webp')], undefined, true)
      const output = sharp(decodeDataUrl(result))
      const metadata = await output.metadata()
      expect(metadata).toMatchObject({ format: 'png', width: 200, height: 160, channels: 3, hasAlpha: false })
      expect(metadata.orientation).toBeUndefined()
      expect(metadata.exif).toBeUndefined()

      const pixels = await output.raw().toBuffer()
      const corners = [0, 199, 159 * 200, 160 * 200 - 1].map((index) => [...pixels.subarray(index * 3, index * 3 + 3)])
      expect(
        [127, 128].map((white) => [
          [255, white, white],
          [white, 255, white],
          [white, white, 255],
          [255, 255, white]
        ])
      ).toContainEqual(corners)
    }
  )

  it('keeps actual WebP pixels unrotated when the declared MIME type is PNG', async () => {
    const webp = await orientedWebp(6)

    const [result] = await normalizeImageEditInputs([dataUrl(webp, 'image/png')], undefined, true)
    const output = sharp(decodeDataUrl(result))
    expect(await output.metadata()).toMatchObject({ format: 'png', width: 200, height: 160 })
  })

  it('rotates the RGBA base image pixels to their display orientation before flattening', async () => {
    const rgba = Buffer.alloc(3 * 2 * 4)
    rgba.set([255, 0, 0, 255])
    const png = await sharp(rgba, { raw: { width: 3, height: 2, channels: 4 } })
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer()

    const [result] = await normalizeImageEditInputs([dataUrl(png, 'image/png')], undefined, true)
    const output = sharp(decodeDataUrl(result))
    const metadata = await output.metadata()
    expect(metadata).toMatchObject({ format: 'png', width: 2, height: 3, channels: 3, hasAlpha: false })
    expect(metadata.orientation).toBeUndefined()
    const pixels = await output.raw().toBuffer()
    expect([...pixels.subarray(0, 6)]).toEqual([255, 255, 255, 255, 0, 0])
  })

  it('rejects an unreadable base image when alpha flattening is enabled', async () => {
    await expect(normalizeImageEditInputs(['data:image/png;base64,AAAA'], undefined, true)).rejects.toThrow()
  })

  it('does not inspect the base image when alpha flattening is enabled but the request is already cancelled', async () => {
    const signal = AbortSignal.abort()
    const metadata = vi.spyOn(sharp.prototype, 'metadata')
    try {
      await expect(normalizeImageEditInputs(['data:image/png;base64,AAAA'], signal, true)).rejects.toBe(signal.reason)
      await expect(normalizeImageEditInputs(['data:image/gif;base64,R0lGODlh'], signal)).rejects.toBe(signal.reason)
      expect(metadata).not.toHaveBeenCalled()
    } finally {
      metadata.mockRestore()
    }
  })

  it('rejects an unreadable JPEG before it can be submitted', async () => {
    await expect(normalizeImageEditInputs([dataUrl(Buffer.from([0xff, 0xd8, 0xff, 0xe1]))])).rejects.toThrow()
  })

  it('rejects a JPEG declaring more than 100 million pixels before decoding', async () => {
    const bytes = await photo().jpeg().toBuffer()
    const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]))
    expect(frame).toBeGreaterThan(0)
    bytes.writeUInt16BE(10001, frame + 5)
    bytes.writeUInt16BE(10000, frame + 7)
    await expect(normalizeImageEditInputs([dataUrl(bytes)])).rejects.toThrow(/pixel limit/i)
  })

  it('sends a single-image JPEG with the correct MIME while preserving the PNG mask', async () => {
    const hdr = readFileSync(new URL('./fixtures/hdr-rotated.jpg', import.meta.url))
    const mask = await photo().ensureAlpha(0).png().toBuffer()
    const requests: Request[] = []
    const model = new OpenAICompatibleImageModel('gpt-image-1', {
      provider: 'test',
      url: ({ path }) => `https://example.com/v1${path}`,
      headers: () => ({}),
      fetch: async (url, init) => {
        requests.push(new Request(url, init))
        return Response.json({ data: [{ b64_json: mask.toString('base64') }] })
      }
    })

    await generateImage({
      model,
      prompt: {
        text: 'Blur the background',
        images: await normalizeImageEditInputs([dataUrl(hdr)]),
        mask: dataUrl(mask, 'image/png')
      },
      maxRetries: 0
    })

    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url).pathname).toBe('/v1/images/edits')
    const form = await requests[0].formData()
    const uploaded = form.get('image') as File
    expect(uploaded.type).toBe('image/jpeg')
    const metadata = await sharp(Buffer.from(await uploaded.arrayBuffer())).metadata()
    expect(metadata).toMatchObject({ format: 'jpeg', width: 32, height: 24, orientation: 6 })
    expect(metadata.gainMap).toBeUndefined()
    expect(Buffer.from(await (form.get('mask') as File).arrayBuffer())).toEqual(mask)
  })
})

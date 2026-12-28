import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import { ICON_LIMITS } from '../types'
import { workspaceIconDecoderService } from '../WorkspaceIconDecoderService'

const signal = new AbortController().signal

function image(width: number, height: number, background = '#99887780') {
  return sharp({ create: { width, height, channels: 4, background } })
}

function withAnimationControl(png: Buffer) {
  const control = Buffer.from('000000086163544c0000000200000000f38d9370', 'hex')
  return Buffer.concat([png.subarray(0, 33), control, png.subarray(33)])
}

describe('decodeIcon', () => {
  it('rejects cache bodies larger than the generated thumbnails before resizing', async () => {
    for (const [width, height] of [
      [65, 1],
      [1, 65],
      [72, 72]
    ]) {
      const webp = await image(width, height).webp().toBuffer()
      expect(await workspaceIconDecoderService.decodeIcon('cache.webp', webp, signal, 'cache')).toBeNull()
    }
    const webp = await image(64, 64).webp().toBuffer()
    expect(await workspaceIconDecoderService.decodeIcon('cache.webp', webp, signal, 'cache')).toMatchObject({
      width: 64,
      height: 64
    })
  })

  it.each(['png', 'webp', 'jpeg'] as const)('transcodes a static %s inside 64px, dropping metadata', async (format) => {
    const bytes = await image(180, 120)
      .toFormat(format)
      .withExif({ IFD0: { Artist: 'fixture' } })
      .toBuffer()
    const result = await workspaceIconDecoderService.decodeIcon('asset.' + format, bytes, signal)
    expect(result).toMatchObject({ width: 180, height: 120 })
    expect(result!.thumbnail.byteLength).toBeLessThanOrEqual(32 * 1024)
    const meta = await sharp(result!.thumbnail).metadata()
    expect(meta).toMatchObject({ width: 64, height: 43, format: 'webp', hasAlpha: format !== 'jpeg' })
    expect(meta.exif).toBeUndefined()
  })

  it('rejects spoofed formats, corrupt data, unsupported types, excess pixels and excess bytes', async () => {
    const png = await image(32, 32).png().toBuffer()
    const large = await image(4001, 4000).png().toBuffer()
    for (const bytes of [
      Buffer.from('<svg/>'),
      png.subarray(0, 50),
      large,
      Buffer.concat([png, Buffer.alloc(ICON_LIMITS.imageBytes)])
    ]) {
      expect(await workspaceIconDecoderService.decodeIcon('icon.png', bytes, signal)).toBeNull()
    }
    expect(await workspaceIconDecoderService.decodeIcon('icon.jpg', png, signal)).toBeNull()
    expect(await workspaceIconDecoderService.decodeIcon('icon.ico', png, signal)).toBeNull()
    expect(await workspaceIconDecoderService.decodeIcon('icon.PNG', png, signal)).toMatchObject({
      width: 32,
      height: 32
    })
  })

  it('skips APNG control chunks and multi-frame WebP', async () => {
    const first = await image(32, 32).png().toBuffer()
    const second = await image(32, 32, '#123456').png().toBuffer()
    const animated = await sharp([first, second], { join: { animated: true } })
      .webp()
      .toBuffer()
    expect(await workspaceIconDecoderService.decodeIcon('icon.png', withAnimationControl(first), signal)).toBeNull()
    expect(await workspaceIconDecoderService.decodeIcon('icon.webp', animated, signal)).toBeNull()
  })

  it('keeps an active decoder in its slot until it settles and skips aborted waiters', async () => {
    const png = await image(24, 24).png().toBuffer()
    const metadata = await sharp(png).metadata()
    const gate = Promise.withResolvers<typeof metadata>()
    const started = Promise.withResolvers<void>()
    const meta = vi.spyOn(sharp.prototype, 'metadata').mockImplementationOnce(() => {
      started.resolve()
      return gate.promise
    })
    const controller = new AbortController()
    try {
      const first = workspaceIconDecoderService.decodeIcon('icon.png', png, controller.signal)
      await started.promise
      const queued = workspaceIconDecoderService.decodeIcon('icon.png', png, controller.signal)
      controller.abort()
      const last = workspaceIconDecoderService.decodeIcon('icon.png', png, signal)
      await new Promise((resolve) => setImmediate(resolve))
      expect(meta).toHaveBeenCalledOnce()
      gate.resolve(metadata)
      const results = await Promise.allSettled([first, queued, last])
      expect(results.slice(0, 2).map((result) => result.status)).toEqual(['rejected', 'rejected'])
      expect(results[2]).toMatchObject({ status: 'fulfilled', value: { width: 24 } })
      expect(meta).toHaveBeenCalledTimes(2)
    } finally {
      meta.mockRestore()
    }
  })
})

function icoFrames(frames: { payload: Buffer; size: number }[]) {
  const directory = Buffer.alloc(6 + 16 * frames.length)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(frames.length, 4)
  let payloadOffset = directory.length
  for (const [index, { payload, size }] of frames.entries()) {
    const entry = 6 + 16 * index
    directory.fill(size, entry, entry + 2)
    directory.writeUInt16LE(1, entry + 4)
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(payload.length, entry + 8)
    directory.writeUInt32LE(payloadOffset, entry + 12)
    payloadOffset += payload.length
  }
  return Buffer.concat([directory, ...frames.map(({ payload }) => payload)])
}

function ico(payload: Buffer, size = 32) {
  return icoFrames([{ payload, size }])
}

function icns(payload: Buffer, type = 'icp5') {
  const header = Buffer.alloc(16)
  header.write('icns', 0)
  header.writeUInt32BE(header.length + payload.length, 4)
  header.write(type, 8)
  header.writeUInt32BE(8 + payload.length, 12)
  return Buffer.concat([header, payload])
}

describe('project icon containers and vector images', () => {
  it('renders a viewBox SVG with local gradient and clipping geometry', async () => {
    const svg = Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
           class="mark" aria-hidden="true" role="img" viewBox="0 0 128 96">
        <defs>
          <linearGradient id="paint"><stop stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>
          <clipPath id="bounds"><rect width="128" height="48"/></clipPath>
        </defs>
        <path d="M0 0h128v96H0Z" clip-path="url(#bounds)" fill="url(#paint)"/>
      </svg>`)
    const result = await workspaceIconDecoderService.decodeIcon('icon.svg', svg, signal)
    expect(result).toMatchObject({ width: 128, height: 96 })
    expect(await sharp(result!.thumbnail).metadata()).toMatchObject({ format: 'webp', width: 64, height: 48 })
    const { data } = await sharp(result!.thumbnail).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(data[3]).toBe(255)
    expect(data.at(-1)).toBe(0)
  })

  it('preserves source dimensions while limiting the raster surface and applies static inline styles', async () => {
    const svg = Buffer.from(
      '<svg width="4000" height="4000"><rect width="4000" height="4000" style="fill:#aabbcc; opacity:100%"/></svg>'
    )
    using spy = vi.spyOn(sharp.prototype, 'metadata')
    const result = await workspaceIconDecoderService.decodeIcon('icon.svg', svg, signal)
    expect(result).toMatchObject({ width: 4000, height: 4000 })
    await expect(spy.mock.results[0].value).resolves.toMatchObject({ width: 64, height: 64 })
    const data = await sharp(result!.thumbnail).ensureAlpha().raw().toBuffer()
    expect([...data.subarray(0, 4)]).toEqual([170, 187, 204, 255])
  })

  const svgDocument = (body: string) =>
    '<svg viewBox="0 0 64 64" xmlns:xlink="http://www.w3.org/1999/xlink">' + body + '</svg>'

  it('accepts plain geometry in the SVG wrapper used by the rejection cases', async () => {
    const svg = Buffer.from(svgDocument('<path d="M0 0l2 2"/>'))
    expect(await workspaceIconDecoderService.decodeIcon('icon.svg', svg, signal)).toMatchObject({
      width: 64,
      height: 64
    })
  })

  it.each([
    '<!DOCTYPE svg [<!ENTITY sample SYSTEM "file:///does-not-exist">]><svg>&sample;</svg>',
    '<svg width="4001" height="4000"><rect width="10" height="10"/></svg>',
    '<svg width="32" height="32" width="900"><rect width="10" height="10"/></svg>',
    '<svg><g><rect /></svg>',
    svgDocument('<script>void 0</script>'),
    svgDocument('<image href="https://example.invalid/image.png"/>'),
    svgDocument('<image xlink:href="https://example.invalid/test.png"/>'),
    svgDocument('<path onload="alert(0)" d="M0 0l2 2"/>'),
    svgDocument('<path fill="u&#114;l(https://example.invalid/paint)" d="M0 0l2 2"/>'),
    svgDocument('<style>@import "https://example.invalid/style.css";</style>'),
    svgDocument('<path style="fill:url(https://example.invalid/paint)" d="M0 0l2 2"/>'),
    svgDocument('<path clip-path="url(#missing)" d="M0 0l2 2"/>'),
    svgDocument('<defs><clipPath id="self"><path clip-path="url(#self)" d="M0 0l2 2"/></clipPath></defs>'),
    svgDocument('<defs><linearGradient id="self" href="#self"/></defs>'),
    svgDocument('<filter id="blur"><feGaussianBlur stdDeviation="100"/></filter>'),
    svgDocument('<use href="#self" id="self"/>'),
    svgDocument('<g>'.repeat(40) + '</g>'.repeat(40)),
    svgDocument('<path d="M0 0 ' + 'l1 1 '.repeat(30000) + '"/>')
  ])('rejects unsafe or unbounded SVG content %#', async (svg) => {
    expect(await workspaceIconDecoderService.decodeIcon('icon.svg', Buffer.from(svg), signal)).toBeNull()
  })

  it('validates an ICO frame against the encoded dimensions before orienting it', async () => {
    const frame = ico(await image(32, 16).withMetadata({ orientation: 6 }).png().toBuffer())
    frame[7] = 16
    expect(await workspaceIconDecoderService.decodeIcon('icon.ico', frame, signal)).toMatchObject({
      width: 16,
      height: 32
    })
  })

  it('unwraps matching PNG entries in ICO and ICNS into single-frame WebP', async () => {
    const png = await image(32, 32).png().toBuffer()
    for (const [name, bytes] of [
      ['icon.ico', ico(png)],
      ['icon.icns', icns(png)]
    ] as const) {
      const result = await workspaceIconDecoderService.decodeIcon(name, bytes, signal)
      expect(result).toMatchObject({ width: 32, height: 32 })
      expect(await sharp(result!.thumbnail).metadata()).toMatchObject({ format: 'webp', width: 32, height: 32 })
      expect(await workspaceIconDecoderService.decodeIcon(name, bytes, signal, 'cache')).toBeNull()
    }
  })

  it('falls back to a smaller valid frame after a preferred embedded PNG fails decoding', async () => {
    const invalid = await image(64, 64).png().toBuffer()
    const valid = await image(32, 32).png().toBuffer()
    invalid[invalid.indexOf('IDAT') + 4] ^= 0xff
    const bytes = icoFrames([
      { size: 32, payload: valid },
      { size: 64, payload: invalid }
    ])
    const result = await workspaceIconDecoderService.decodeIcon('icon.ico', bytes, signal)
    expect(result).toMatchObject({ width: 32, height: 32 })
  })

  it('decodes a bottom-up DIB and applies the ICO transparency mask', async () => {
    const dib = Buffer.alloc(40 + 16 + 8)
    dib.writeUInt32LE(40, 0)
    dib.writeInt32LE(2, 4)
    dib.writeInt32LE(4, 8)
    dib.writeUInt16LE(1, 12)
    dib.writeUInt16LE(32, 14)
    dib.set([255, 0, 0, 0, 255, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0], 40)
    dib[60] = 0x40
    const result = await workspaceIconDecoderService.decodeIcon('icon.ico', ico(dib, 2), signal)
    expect(result).toMatchObject({ width: 2, height: 2 })
    const { data } = await sharp(result!.thumbnail).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect([...data]).toEqual([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255])
  })

  it('rejects container length inconsistencies, forged dimensions and unsupported payloads', async () => {
    const png = await image(32, 32).png().toBuffer()
    const jpeg = await image(32, 32).jpeg().toBuffer()
    const apng = withAnimationControl(png)
    const badIco = ico(png)
    badIco.writeUInt32LE(6, 18)
    const badIcns = icns(png)
    badIcns.writeUInt32BE(7, 12)
    for (const bytes of [ico(png, 64), ico(jpeg), ico(apng), badIco, ico(png).subarray(0, -1)]) {
      expect(await workspaceIconDecoderService.decodeIcon('icon.ico', bytes, signal)).toBeNull()
    }
    for (const bytes of [icns(png, 'ic07'), icns(jpeg), icns(apng), badIcns, icns(png).subarray(0, -1)]) {
      expect(await workspaceIconDecoderService.decodeIcon('icon.icns', bytes, signal)).toBeNull()
    }
  })
})

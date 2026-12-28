import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as files from '../iconFiles'
import { resolveWorkspaceIcon } from '../resolveWorkspaceIcon'
import type { IconRoot } from '../types'

const bundle = 'Studio.icon'
const manifest = bundle + '/icon.json'
const asset = bundle + '/Assets/shape.png'
const layer = { 'image-name': 'shape.png' }
const fill = { solid: 'srgb:0,0,1,1' }

function png(background: string) {
  return sharp({ create: { width: 512, height: 256, channels: 4, background } })
    .png()
    .toBuffer()
}

describe('static Icon Composer discovery', () => {
  let root: IconRoot
  let directory: string
  const signal = new AbortController().signal

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'workspace-composer-')))
    await mkdir(join(directory, bundle, 'Assets'), { recursive: true })
    await writeFile(join(directory, asset), await png('#ff0000'))
    root = (await files.inspectIconRoot(directory, signal))!
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  function setLayers(layers: unknown[], background: unknown = fill) {
    return writeFile(join(directory, manifest), JSON.stringify({ fill: background, groups: [{ layers }] }))
  }

  async function pixels(choice?: string | { recheck: string }) {
    const result = await resolveWorkspaceIcon(root, signal, 0, choice)
    expect(result).toMatchObject({ status: 'found', path: manifest })
    if (result.status !== 'found') throw Error('Missing preview')
    const { data, info } = await sharp(result.thumbnail).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(info).toMatchObject({ width: 64, height: 64, channels: 4 })
    return (x: number, y: number) => {
      const offset = (y * info.width + x) * 4
      return [...data.subarray(offset, offset + 4)]
    }
  }

  it.each([6, 8])('keeps the displayed aspect ratio of JPEG layers with EXIF orientation %i', async (orientation) => {
    const jpeg = await sharp({ create: { width: 120, height: 180, channels: 3, background: '#ff0000' } })
      .withMetadata({ orientation })
      .jpeg()
      .toBuffer()
    await writeFile(join(directory, bundle, 'Assets', 'rotated.jpg'), jpeg)
    await setLayers([{ 'image-name': 'rotated.jpg' }])
    const pixel = await pixels(manifest)
    expect(pixel(3, 32)[0]).toBeGreaterThan(240)
    expect(pixel(32, 3)).toEqual([0, 0, 255, 255])
  })

  it('pins the default appearance, skipping hidden and theme-only alternatives', async () => {
    const dark = { appearance: 'dark', value: 'unavailable.png' }
    await setLayers([
      { hidden: true, 'image-name': 'unavailable.png' },
      { 'image-name-specializations': [dark, { value: 'shape.png' }], position: { 'translation-in-points': [256, 0] } }
    ])
    const pixel = await pixels(manifest)
    expect(pixel(10, 32)).toEqual([0, 0, 255, 255])
    expect(pixel(48, 32)).toEqual([255, 0, 0, 255])
    expect(pixel(48, 10)).toEqual([0, 0, 255, 255])
  })

  it('paints the first SVG layer in front of a bitmap over a gradient', async () => {
    const shape = '<svg viewBox="0 0 320 200"><path style="fill:#00ff00" d="M0 0 h320 v200 H0 Z"/></svg>'
    await writeFile(join(directory, bundle, 'Assets', 'vector.svg'), shape)
    await setLayers([{ 'image-name': 'vector.svg' }, layer], {
      'linear-gradient': ['extended-gray:0,1', 'extended-gray:1,1']
    })
    const pixel = await pixels()
    expect(pixel(32, 32)).toEqual([0, 255, 0, 255])
    expect(pixel(0, 0)[0]).toBe(0)
    expect(pixel(0, 63)[0]).toBeGreaterThan(240)
  })

  it('refreshes a cached bundle in isolation and falls back to the same automatic scan if a layer disappears', async () => {
    const removed = bundle + '/Assets/foreground.png'
    await copyFile(join(directory, asset), join(directory, removed))
    await setLayers([layer, { 'image-name': 'foreground.png' }])
    const actual = files.iconFiles(root, signal)
    const listed = vi.spyOn(actual, 'list')
    vi.spyOn(files, 'iconFiles').mockReturnValue(actual)
    await copyFile(join(directory, asset), join(directory, 'favicon.png'))
    expect(await resolveWorkspaceIcon(root, signal, 1, { recheck: manifest })).toMatchObject({
      status: 'found',
      path: manifest
    })
    expect(listed).not.toHaveBeenCalled()
    await rm(join(directory, removed))
    expect(await resolveWorkspaceIcon(root, signal, 1, { recheck: manifest })).toMatchObject({
      status: 'found',
      path: 'favicon.png'
    })
    expect(await resolveWorkspaceIcon(root, signal, 1, manifest)).toEqual({ status: 'missing' })
  })

  it('rebuilds pixels after a layer changes while the manifest stays the same', async () => {
    await setLayers([layer])
    const initial = await pixels()
    expect(initial(32, 32)).toEqual([255, 0, 0, 255])
    await writeFile(join(directory, asset), await png('#00ff00'))
    const refreshed = await pixels({ recheck: manifest })
    expect(refreshed(32, 32)).toEqual([0, 255, 0, 255])
  })

  it('keeps oversized SVG layer bytes out of the shared job budget', async () => {
    await setLayers([{ 'image-name': 'vector.svg' }])
    await writeFile(join(directory, bundle, 'Assets', 'vector.svg'), Buffer.alloc(512 * 1024 + 1))
    await copyFile(join(directory, asset), join(directory, 'favicon.png'))
    const actual = files.iconFiles(root, signal)
    const read = actual.read
    let vectorBytes = 0
    vi.spyOn(actual, 'read').mockImplementation((name, maxBytes, reserve) =>
      read(name, maxBytes, (size) => {
        if (name.endsWith('.svg')) vectorBytes += size
        reserve(size)
      })
    )
    vi.spyOn(files, 'iconFiles').mockReturnValue(actual)
    expect(await resolveWorkspaceIcon(root, signal)).toMatchObject({ status: 'found', path: 'favicon.png' })
    expect(vectorBytes).toBe(0)
  })

  it('does not open an external, absolute, nested or unsupported layer', async () => {
    const actual = files.iconFiles(root, signal)
    const reads = vi.spyOn(actual, 'read')
    vi.spyOn(files, 'iconFiles').mockReturnValue(actual)
    for (const name of [
      '../shape.png',
      '/shape.png',
      'C:/shape.png',
      'nested/shape.png',
      'https://example.com/logo.svg',
      'image.gif',
      'inner.icon/icon.json',
      '..\\shape.png',
      'CON.png'
    ]) {
      await setLayers([{ 'image-name': name }])
      expect(await resolveWorkspaceIcon(root, signal, 0, manifest), name).toEqual({ status: 'missing' })
    }
    expect(reads.mock.calls.every(([key]) => key === manifest)).toBe(true)
  })

  it('rejects malformed bundles and excessive layers without inventing a default icon', async () => {
    for (const invalid of [
      [],
      [{}],
      [{ hidden: true, ...layer }],
      [{ 'image-name-specializations': [{ appearance: 'dark', value: 'shape.png' }] }],
      [{ ...layer, position: { scale: -2 } }],
      Array.from({ length: 33 }, () => layer)
    ]) {
      await setLayers(invalid)
      expect(await resolveWorkspaceIcon(root, signal, 0, manifest)).toEqual({ status: 'missing' })
    }
    await writeFile(join(directory, manifest), '{')
    expect(await resolveWorkspaceIcon(root, signal, 0, manifest)).toEqual({ status: 'missing' })
  })

  it('does not publish pixels when an asset changed after decode', async () => {
    await setLayers([layer])
    const actual = files.iconFiles(root, signal)
    const fingerprint = actual.fingerprint
    vi.spyOn(actual, 'fingerprint').mockImplementation((p) =>
      p === asset ? Promise.resolve('replacement') : fingerprint(p)
    )
    vi.spyOn(files, 'iconFiles').mockReturnValue(actual)
    expect(await resolveWorkspaceIcon(root, signal, 0, manifest)).toEqual({ status: 'incomplete' })
  })
})

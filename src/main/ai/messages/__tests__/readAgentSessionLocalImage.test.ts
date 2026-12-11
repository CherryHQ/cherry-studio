import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openReadableFileSnapshot, realpath } from '@main/utils/file'

import {
  MAX_IN_FLIGHT_LOCAL_IMAGE_BYTES,
  MAX_LOCAL_IMAGE_BYTES,
  readAgentSessionLocalImage
} from '../readAgentSessionLocalImage'

const { getConversationById } = vi.hoisted(() => ({ getConversationById: vi.fn() }))
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService: { getConversationById } }))
vi.mock('@main/utils/file', { spy: true })

const bytes = Uint8Array.of(0x12, 0x34, 0x56)
const formats = [
  ['chart.png', 'image/png'],
  ['nested/card.jpg', 'image/jpeg'],
  ['my card.png', 'image/png'],
  ['chart.gif', 'image/gif'],
  ['chart.webp', 'image/webp'],
  ['chart.bmp', 'image/bmp'],
  ['chart.avif', 'image/avif'],
  ['icon.svg', 'image/svg+xml'],
  ['favicon.ico', 'image/vnd.microsoft.icon']
] as const

function localhostFileUrl(target: string) {
  return pathToFileURL(target).href.replace('file://', 'file://localhost')
}

function createControlledSnapshot(size: number) {
  const stream = new PassThrough()
  const createReadStream = vi.fn(() => stream)
  const close = vi.fn(async () => {})
  const snapshot = { dev: 0n, ino: 0n, modifiedAt: 0, size, createReadStream, close }
  return { snapshot, stream, createReadStream, close }
}

describe('readAgentSessionLocalImage', () => {
  let fixture: string
  let workspace: string
  let outside: string

  beforeEach(async () => {
    vi.clearAllMocks()
    fixture = await mkdtemp(path.join(tmpdir(), 'cherry-session-image-'))
    workspace = path.join(fixture, 'workspace')
    outside = path.join(fixture, 'workspace-sibling')
    await Promise.all([
      mkdir(path.join(workspace, 'nested'), { recursive: true }),
      mkdir(path.join(workspace, 'folder.png'), { recursive: true }),
      mkdir(outside)
    ])
    await Promise.all([
      ...formats.map(([name]) => writeFile(path.join(workspace, name), bytes)),
      ...['notes.txt', '.env', 'page.html', 'report.pdf'].map((name) => writeFile(path.join(workspace, name), bytes)),
      writeFile(path.join(outside, 'outside.png'), bytes)
    ])
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await Promise.all([
      symlink(outside, path.join(workspace, 'escape'), linkType),
      symlink(path.join(workspace, 'nested'), path.join(workspace, 'inside'), linkType)
    ])
    getConversationById.mockImplementation((id: string) => {
      if (id !== 'session') throw new Error('Unknown session')
      return { workspace: { path: workspace } }
    })
  })

  afterEach(async () => {
    await rm(fixture, { recursive: true, force: true })
  })

  it.each(formats)('returns exact bytes and the MIME type for %s', async (src, mimeType) => {
    await expect(readAgentSessionLocalImage('session', src)).resolves.toEqual({ data: bytes, mimeType })
  })

  it('accepts absolute and local file URLs under the workspace', async () => {
    const chart = path.join(workspace, 'chart.png')
    for (const src of [chart, pathToFileURL(chart).href, localhostFileUrl(chart)]) {
      await expect(readAgentSessionLocalImage('session', src)).resolves.toEqual({ data: bytes, mimeType: 'image/png' })
    }
  })

  it.each([
    ['./chart.png', 'image/png'],
    ['my%20card.png', 'image/png'],
    ['./chart.png?v=1#top', 'image/png'],
    ['./icon.svg#symbol', 'image/svg+xml'],
    ['inside/card.jpg', 'image/jpeg']
  ])('resolves %s within the workspace', async (src, mimeType) => {
    await expect(readAgentSessionLocalImage('session', src)).resolves.toEqual({ data: bytes, mimeType })
  })

  it('refuses outside destinations including a workspace link to a sibling directory', async () => {
    const target = path.join(outside, 'outside.png')
    for (const src of [
      '../workspace-sibling/outside.png',
      target,
      pathToFileURL(target).href,
      localhostFileUrl(target),
      'escape/outside.png'
    ]) {
      await expect(readAgentSessionLocalImage('session', src)).resolves.toBeNull()
    }
  })

  it.each([
    '.',
    'nested',
    'folder.png',
    'missing.png',
    'notes.txt',
    '.env',
    'page.html',
    'report.pdf',
    String.raw`\\server\share\a.png`,
    '//server/share/a.png',
    String.raw`\/server/share/a.png`,
    String.raw`/\server\share\a.png`,
    '%5C%5Cserver%5Cshare%5Ca.png',
    'file://server/share/a.png',
    'file://localhost//server/share/a.png',
    'file:///',
    'http://example.test/a.png',
    'https://example.test/a.png',
    'data:image/png;base64,AAAA',
    'javascript:alert(1)',
    'cherry-media://session-image/s1?path=a.png',
    'file%3A///chart.png',
    'C:foo.png',
    '%ZZ.png',
    ' chart.png',
    'chart%00.png'
  ])('refuses %s', async (src) => {
    await expect(readAgentSessionLocalImage('session', src)).resolves.toBeNull()
  })

  it.each([String.raw`\\server\share`, '//server/share', String.raw`/\server\share`, String.raw`\/server/share`])(
    'rejects network workspace %s before filesystem access',
    async (root) => {
      getConversationById.mockReturnValue({ workspace: { path: root } })
      await expect(readAgentSessionLocalImage('session', 'a.png')).resolves.toBeNull()
      expect(realpath).not.toHaveBeenCalled()
    }
  )

  it('returns null for an unknown session', async () => {
    await expect(readAgentSessionLocalImage('unknown', 'chart.png')).resolves.toBeNull()
  })

  it('rejects background sessions before filesystem access', async () => {
    await expect(readAgentSessionLocalImage('background-session', 'chart.png')).resolves.toBeNull()
    expect(getConversationById).toHaveBeenCalledWith('background-session')
    expect(realpath).not.toHaveBeenCalled()
  })

  it('admits a 20 MiB snapshot and closes an oversized snapshot without reading it', async () => {
    const exact = createControlledSnapshot(MAX_LOCAL_IMAGE_BYTES)
    vi.mocked(openReadableFileSnapshot).mockImplementationOnce(async () => exact.snapshot)
    const read = readAgentSessionLocalImage('session', 'chart.png')
    try {
      exact.stream.end(bytes)
      await expect(read).resolves.toEqual({ data: bytes, mimeType: 'image/png' })
      expect(exact.createReadStream).toHaveBeenCalledOnce()
      expect(exact.close).toHaveBeenCalledOnce()
    } finally {
      exact.stream.destroy()
      await Promise.allSettled([read])
    }

    const oversized = path.join(workspace, 'oversized.png')
    await writeFile(oversized, '')
    await truncate(oversized, MAX_LOCAL_IMAGE_BYTES + 1)
    const actualFileUtils = await vi.importActual<{ openReadableFileSnapshot: typeof openReadableFileSnapshot }>(
      '@main/utils/file'
    )
    const createReadStream = vi.fn()
    const close = vi.fn()
    vi.mocked(openReadableFileSnapshot).mockImplementationOnce(async (target) => {
      const snapshot = await actualFileUtils.openReadableFileSnapshot(target)
      createReadStream.mockImplementation(snapshot.createReadStream)
      close.mockImplementation(snapshot.close)
      return { ...snapshot, createReadStream, close }
    })

    await expect(readAgentSessionLocalImage('session', 'oversized.png')).resolves.toBeNull()
    expect(createReadStream).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('shares a 64 MiB admission budget across sessions and returns all bytes after success and failure', async () => {
    getConversationById.mockImplementation((id: string) => {
      if (id !== 'session' && id !== 'session-b') throw new Error('Unknown session')
      return { workspace: { path: workspace } }
    })

    const first = createControlledSnapshot(MAX_LOCAL_IMAGE_BYTES)
    const second = createControlledSnapshot(MAX_LOCAL_IMAGE_BYTES)
    const third = createControlledSnapshot(MAX_LOCAL_IMAGE_BYTES)
    const fourth = createControlledSnapshot(MAX_LOCAL_IMAGE_BYTES)
    const firstBatch = [first, second, third]
    const remainingBudget = MAX_IN_FLIGHT_LOCAL_IMAGE_BYTES - MAX_LOCAL_IMAGE_BYTES * 3
    const refill = [MAX_LOCAL_IMAGE_BYTES, MAX_LOCAL_IMAGE_BYTES, MAX_LOCAL_IMAGE_BYTES, remainingBudget].map(
      createControlledSnapshot
    )
    const extraByte = createControlledSnapshot(1)
    const reads: ReturnType<typeof readAgentSessionLocalImage>[] = []
    const open = vi.mocked(openReadableFileSnapshot)

    try {
      for (const { snapshot } of [...firstBatch, fourth]) open.mockImplementationOnce(async () => snapshot)
      const p1 = readAgentSessionLocalImage('session', 'chart.png')
      reads.push(p1)
      // Assign the failing stream to p1 before starting the other overlapping reads.
      await vi.waitFor(() => expect(first.createReadStream).toHaveBeenCalledOnce())
      const p2 = readAgentSessionLocalImage('session-b', 'chart.png')
      const p3 = readAgentSessionLocalImage('session', 'chart.png')
      reads.push(p2, p3)
      await vi.waitFor(() => {
        for (const { createReadStream } of firstBatch) expect(createReadStream).toHaveBeenCalledOnce()
      })

      fourth.stream.end(bytes)
      await expect(readAgentSessionLocalImage('session-b', 'chart.png')).resolves.toBeNull()
      expect(fourth.createReadStream).not.toHaveBeenCalled()
      expect(fourth.close).toHaveBeenCalledOnce()

      first.stream.destroy(new Error('stream read failed'))
      second.stream.end(bytes)
      third.stream.end(bytes)
      await expect(p1).resolves.toBeNull()
      await expect(Promise.all([p2, p3])).resolves.toEqual(Array(2).fill({ data: bytes, mimeType: 'image/png' }))
      for (const { close } of firstBatch) expect(close).toHaveBeenCalledOnce()

      for (const { snapshot } of [...refill, extraByte]) open.mockImplementationOnce(async () => snapshot)
      const refills = ['session', 'session-b', 'session', 'session-b'].map((id) =>
        readAgentSessionLocalImage(id, 'chart.png')
      )
      reads.push(...refills)
      await vi.waitFor(() => {
        for (const { createReadStream } of refill) expect(createReadStream).toHaveBeenCalledOnce()
      })

      extraByte.stream.end(bytes)
      await expect(readAgentSessionLocalImage('session', 'chart.png')).resolves.toBeNull()
      expect(extraByte.createReadStream).not.toHaveBeenCalled()
      expect(extraByte.close).toHaveBeenCalledOnce()

      for (const { stream } of refill) stream.end(bytes)
      await expect(Promise.all(refills)).resolves.toEqual(Array(4).fill({ data: bytes, mimeType: 'image/png' }))
      for (const { close } of refill) expect(close).toHaveBeenCalledOnce()
    } finally {
      for (const { stream } of [...firstBatch, fourth, ...refill, extraByte]) stream.end()
      await Promise.allSettled(reads)
      open.mockReset()
    }
  })

  it('handles drive destinations according to the host filesystem', async () => {
    if (process.platform !== 'win32') {
      for (const src of [String.raw`C:\ws\img.png`, 'C:/ws/img.png', 'C:%5Cws%5Cimg.png']) {
        await expect(readAgentSessionLocalImage('session', src)).resolves.toBeNull()
      }
      return
    }

    const target = path.join(workspace, 'chart.png')
    for (const src of [
      target,
      target.replaceAll('\\', '/'),
      target.replaceAll('\\', '%5C'),
      pathToFileURL(target).href,
      localhostFileUrl(target)
    ]) {
      await expect(readAgentSessionLocalImage('session', src)).resolves.toEqual({ data: bytes, mimeType: 'image/png' })
    }
  })
})

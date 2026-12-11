import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { realpath } from '@main/utils/file'

import { readAgentSessionLocalImage } from '../readAgentSessionLocalImage'

const { getById } = vi.hoisted(() => ({ getById: vi.fn() }))
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService: { getById } }))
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
    getById.mockImplementation((id: string) => {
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
      getById.mockReturnValue({ workspace: { path: root } })
      await expect(readAgentSessionLocalImage('session', 'a.png')).resolves.toBeNull()
      expect(realpath).not.toHaveBeenCalled()
    }
  )

  it('returns null for an unknown session', async () => {
    await expect(readAgentSessionLocalImage('unknown', 'chart.png')).resolves.toBeNull()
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

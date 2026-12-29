import { describe, expect, it, vi } from 'vitest'

import { AbsoluteFilePathSchema } from '@shared/types/file'

import { findIconCandidateGroups } from '../candidates'
import { iconFiles } from '../iconFiles'
import { resolveWorkspaceIcon } from '../resolveWorkspaceIcon'
import type { IconCandidate, IconFileSource } from '../types'
import { ICON_LIMITS } from '../types'
import { workspaceIconDecoderService } from '../WorkspaceIconDecoderService'

vi.mock('../candidates', () => ({ findIconCandidateGroups: vi.fn() }))
vi.mock('../iconFiles', () => ({ iconFiles: vi.fn() }))
vi.mock('../WorkspaceIconDecoderService', () => ({ workspaceIconDecoderService: { decodeIcon: vi.fn() } }))

const root = { path: AbsoluteFilePathSchema.parse('/sample'), identity: '123' }
const signal = new AbortController().signal
const icon = (path: string, product = 'app'): IconCandidate => ({ path, product })

function files(groups: IconCandidate[][] = []) {
  const reader: IconFileSource = {
    list: vi.fn(async () => []),
    fingerprint: vi.fn(async () => 'unchanged'),
    read: vi.fn<IconFileSource['read']>(async (path, _max, reserve) => {
      const bytes = Buffer.from(path)
      reserve(bytes.length)
      return { bytes, fingerprint: 'unchanged' }
    })
  }
  vi.mocked(iconFiles).mockReturnValue(reader)
  vi.mocked(findIconCandidateGroups).mockImplementation(async function* () {
    yield* groups
  })
  vi.mocked(workspaceIconDecoderService.decodeIcon).mockImplementation(async (path, thumbnail) => {
    const width = path === 'a-small.png' ? 16 : 512
    return { width, height: width, thumbnail }
  })
  return reader
}

describe('workspace icon resolution', () => {
  it('reads only the locked file and rechecks its fingerprint within the remaining budget', async () => {
    const path = 'custom/mark.png'
    const reader = files([[icon('automatic.png')]])
    expect(await resolveWorkspaceIcon(root, signal, 0, path)).toMatchObject({ status: 'found', path })
    expect(reader.list).not.toHaveBeenCalled()
    expect(reader.read).toHaveBeenCalledExactlyOnceWith(path, ICON_LIMITS.imageBytes, expect.any(Function))
    vi.mocked(reader.fingerprint).mockResolvedValue('replaced')
    expect(await resolveWorkspaceIcon(root, signal, 0, path)).toEqual({ status: 'incomplete' })
    vi.mocked(reader.fingerprint).mockResolvedValue('unchanged')
    expect(await resolveWorkspaceIcon(root, signal, ICON_LIMITS.probes - 1, path)).toEqual({ status: 'incomplete' })
  })

  it('rejects invalid locks without probing any file or falling back to discovery', async () => {
    const reader = files([[icon('automatic.png')]])
    expect(await resolveWorkspaceIcon(root, signal, 0, '../icon.png')).toEqual({ status: 'missing' })
    expect(reader.read).not.toHaveBeenCalled()
    expect(reader.fingerprint).not.toHaveBeenCalled()
    expect(reader.list).not.toHaveBeenCalled()
  })

  it.each([
    [['a-small.png', 'z-big.png'], 'z-big.png', 2],
    [['b.png', 'a.png'], 'a.png', 1],
    [['build/icon.ico', 'resources/build/icon.png', 'resources/icon.png'], 'resources/icon.png', 1]
  ] as const)('selects the best variant of %j without decoding weaker evidence', async (variants, path, reads) => {
    const reader = files([variants.map((name) => icon(name)), [icon('weak.png', 'other')]])
    expect(await resolveWorkspaceIcon(root, signal)).toMatchObject({
      status: 'found',
      path,
      thumbnail: Buffer.from(path)
    })
    expect(reader.read).toHaveBeenCalledTimes(reads)
  })

  it.each(['a-small.png', 'a.png'])('checks rival products regardless of the resolution of %s', async (first) => {
    files([[icon(first), icon('b.ico', 'other')]])
    expect(await resolveWorkspaceIcon(root, signal)).toEqual({ status: 'ambiguous' })
  })

  it('rejects oversized SVG sources before they exhaust the total input budget', async () => {
    const big = Array.from({ length: 5 }, (_, i) => icon('big-' + i + '.svg'))
    const reader = files([big, [icon('fallback.png')]])
    vi.mocked(reader.read).mockImplementation(async (path, max, reserve) => {
      const size = path.endsWith('.svg') ? ICON_LIMITS.imageBytes : 64
      if (size > max) return null
      reserve(size)
      return { fingerprint: 'unchanged', bytes: Buffer.from(path) }
    })
    expect(await resolveWorkspaceIcon(root, signal)).toMatchObject({ status: 'found', path: 'fallback.png' })
  })

  it('discards the automatic winner when its fingerprint changes after decoding', async () => {
    const reader = files([[icon('good.png')]])
    vi.mocked(reader.fingerprint).mockResolvedValue('replaced')
    expect(await resolveWorkspaceIcon(root, signal)).toEqual({ status: 'incomplete' })
  })

  it.each([0, 1])('includes %i earlier probes when bounding a search with failures', async (used) => {
    const reader = files()
    vi.mocked(reader.read).mockResolvedValue(null)
    vi.mocked(reader.fingerprint).mockResolvedValue(null)
    vi.mocked(findIconCandidateGroups).mockImplementation(async function* (fs) {
      await fs.list('')
      await fs.read('bad.json', ICON_LIMITS.declarationBytes)
      for (let i = 0; i < ICON_LIMITS.probes; i++) await fs.fingerprint(String(i))
      yield []
    })
    expect(await resolveWorkspaceIcon(root, signal, used)).toEqual({ status: 'incomplete' })
    expect(reader.fingerprint).toHaveBeenCalledTimes(ICON_LIMITS.probes - used - 2)
  })

  it('reserves the aggregate byte limit before reading, including concurrent requests', async () => {
    const reader = files()
    const read = vi.fn()
    vi.mocked(reader.read).mockImplementation(async (_path, maxBytes, reserve) => {
      reserve(maxBytes)
      read()
      return null
    })
    vi.mocked(findIconCandidateGroups).mockImplementation(async function* (fs) {
      await Promise.all(Array.from({ length: 8 }, (_, i) => fs.read(String(i), ICON_LIMITS.imageBytes)))
      yield []
    })
    expect(await resolveWorkspaceIcon(root, signal)).toEqual({ status: 'incomplete' })
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('stops dispatching on cancellation and drains outstanding probes before releasing the task', async () => {
    const reader = files()
    const first = Promise.withResolvers<null>()
    const gate = Promise.withResolvers<null>()
    const started = Promise.withResolvers<void>()
    let count = 0
    vi.mocked(reader.fingerprint).mockImplementation(() => {
      count++
      started.resolve()
      return count === 1 ? first.promise : gate.promise
    })
    vi.mocked(findIconCandidateGroups).mockImplementation(async function* (fs) {
      await Promise.all(Array.from({ length: 40 }, (_, i) => fs.fingerprint(String(i))))
      yield []
    })
    const controller = new AbortController()
    const work = resolveWorkspaceIcon(root, controller.signal)
    await started.promise
    await new Promise((resolve) => setImmediate(resolve))
    const active = count
    expect(active).toBeLessThanOrEqual(ICON_LIMITS.parallel)
    const finished = vi.fn()
    void work.then(finished)
    controller.abort()
    first.resolve(null)
    await new Promise((resolve) => setImmediate(resolve))
    if (active > 1) expect(finished).not.toHaveBeenCalled()
    expect(count).toBe(active)
    gate.resolve(null)
    expect(await work).toEqual({ status: 'incomplete' })
    expect(count).toBe(active)
  })
})

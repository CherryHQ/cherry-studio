import { describe, expect, it, vi } from 'vitest'

import type { Git } from '../git'
import { createGitRefReader } from '../gitRefReader'

const WORKSPACE_PATH = '/repo'
const PICKER_INPUT = { workspacePath: WORKSPACE_PATH, preloadLimit: 50, readMode: 'prefer-cache' } as const
const LIST_INPUT = { parentPath: WORKSPACE_PATH, limit: PICKER_INPUT.preloadLimit }

function setup() {
  const values = new Map<string, { value: unknown; expiresAt: number }>()
  const cache = {
    get: <T>(key: string) => {
      const entry = values.get(key)
      return entry && entry.expiresAt > Date.now() ? (entry.value as T) : undefined
    },
    set: (key: string, value: unknown, { ttlMs = Infinity } = {}) =>
      values.set(key, { value, expiresAt: Date.now() + ttlMs }),
    delete: (key: string) => values.delete(key),
    clear: () => values.clear()
  }
  const scan = vi.fn(async () => 'refs/heads/main\tmain\t\n')
  const head = vi.fn(async () => 'refs/heads/main\n')
  const git: Git = {
    getEnvironmentStatus: vi.fn<Git['getEnvironmentStatus']>(),
    succeeds: vi.fn(async () => true),
    run: vi.fn(async (args) => {
      if (args[0] === 'for-each-ref') return scan()
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD') return head()
      if (args[0] === 'rev-parse') return WORKSPACE_PATH
      return ''
    })
  }
  const reader = createGitRefReader(git, cache, new AbortController().signal)
  return { reader, cache, git, scan, head }
}

describe('Git picker reads', () => {
  it('returns the branch before a slow preload and shares the scan with first and repeated opens', async () => {
    const { reader, scan, head } = setup()
    const pending = Promise.withResolvers<string>()
    scan.mockReturnValueOnce(pending.promise)
    expect(await reader.getCurrentBranch(PICKER_INPUT)).toEqual({ branch: 'main' })
    expect(scan).toHaveBeenCalledTimes(1)
    expect(reader.getCachedRefs(LIST_INPUT)).toBeNull()
    const first = reader.listRefs(LIST_INPUT)
    pending.resolve('refs/heads/main\tmain\t\n')
    expect(await first).toMatchObject({ currentBranch: 'main', totalCount: 1 })
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual({ ...(await first), shouldRevalidate: true })
    expect(await reader.listRefs(LIST_INPUT)).toEqual(await first)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(head).toHaveBeenCalledTimes(2)
  })

  it('checks HEAD even when reopening a fresh list and promotes a newly current branch from another page', async () => {
    const { reader, scan, head } = setup()
    using clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    scan.mockResolvedValue('refs/heads/main\tmain\t\nrefs/heads/feature/two\tfeature/two\t\n')
    const input = { ...LIST_INPUT, limit: 1 }
    const initial = await reader.listRefs(input)
    clock.mockReturnValue(4_999)
    head.mockResolvedValue('refs/heads/feature/two')
    expect.soft(reader.getCachedRefs(input)).toEqual({ ...initial, shouldRevalidate: true })
    expect(await reader.listRefs(input)).toMatchObject({
      currentBranch: 'feature/two',
      items: [{ name: 'feature/two', local: { isCurrent: true } }]
    })
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('keeps idle rows visible while a shared refresh replaces them', async () => {
    const { reader, scan } = setup()
    using clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    const initial = await reader.listRefs(LIST_INPUT)
    clock.mockReturnValue(4_999)
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual({ ...initial, shouldRevalidate: true })
    clock.mockReturnValue(5_000)
    const stale = { ...initial, shouldRevalidate: true }
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual(stale)

    clock.mockReturnValue(3_600_000)
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual(stale)

    const pending = Promise.withResolvers<string>()
    scan.mockReturnValueOnce(pending.promise)
    await reader.getCurrentBranch({ ...PICKER_INPUT, readMode: 'refresh' })
    const opening = reader.listRefs(LIST_INPUT)
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual(stale)
    clock.mockReturnValue(Date.now() + 6_000)
    pending.resolve('refs/heads/main\tmain\t\nrefs/heads/added\tadded\t\n')
    const updated = await opening
    expect(updated.items.map((item) => item.name)).toEqual(['main', 'added'])
    expect(scan).toHaveBeenCalledTimes(2)
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual({ ...updated, shouldRevalidate: true })
  })

  it('does not scan for a read-only pill or outside a worktree', async () => {
    const { reader, git, scan } = setup()
    const readOnly = { workspacePath: WORKSPACE_PATH, readMode: 'prefer-cache' } as const
    expect(await reader.getCurrentBranch(readOnly)).toEqual({ branch: 'main' })
    expect(await reader.getCurrentBranch(readOnly)).toEqual({ branch: 'main', shouldRevalidate: true })
    expect(await reader.getCurrentBranch({ ...readOnly, readMode: 'refresh' })).toEqual({ branch: 'main' })
    vi.mocked(git.succeeds).mockResolvedValue(false)
    expect(await reader.getCurrentBranch({ ...PICKER_INPUT, workspacePath: '/other' })).toEqual({ branch: null })
    expect(scan).not.toHaveBeenCalled()
  })

  it('evicts the least recently used list when a fifth workspace opens', async () => {
    const { reader } = setup()
    const first = await reader.listRefs(LIST_INPUT)
    for (const parentPath of ['/b', '/c', '/d']) {
      await reader.listRefs({ ...LIST_INPUT, parentPath })
    }
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual({ ...first, shouldRevalidate: true })
    await reader.listRefs({ ...LIST_INPUT, parentPath: '/e' })
    expect(reader.getCachedRefs(LIST_INPUT)).toEqual({ ...first, shouldRevalidate: true })
    expect(reader.getCachedRefs({ ...LIST_INPUT, parentPath: '/b' })).toBeNull()
  })

  it('keeps search results and smaller responses separate from the full list', async () => {
    const { reader, scan } = setup()
    scan.mockResolvedValue('refs/heads/main\tmain\t\nrefs/heads/feat\tfeat\t\n')
    await reader.getCurrentBranch(PICKER_INPUT)
    const initial = await reader.listRefs(LIST_INPUT)
    expect(initial.items).toHaveLength(2)
    expect(reader.getCachedRefs({ ...LIST_INPUT, activeRef: 'refs/heads/feat' })).toBeNull()
    const next = await reader.listRefs({ ...LIST_INPUT, offset: 1 })
    expect(next.items.map((row) => row.name)).toEqual(['feat'])
    const filtered = await reader.listRefs({ ...LIST_INPUT, query: 'feat' })
    expect(filtered.items.map((item) => item.name)).toEqual(['feat'])
    expect(await reader.listRefs(LIST_INPUT)).toEqual(initial)
    expect((await reader.listRefs({ ...LIST_INPUT, limit: 1 })).items).toHaveLength(1)
    expect((await reader.listRefs(LIST_INPUT)).items).toHaveLength(2)
  })

  it('retries failed speculative scans without treating them as authoritative empty results', async () => {
    const { reader, scan } = setup()
    const failed = Promise.withResolvers<string>()
    scan.mockReturnValueOnce(failed.promise)
    await reader.getCurrentBranch(PICKER_INPUT)
    const opening = reader.listRefs(LIST_INPUT)
    failed.reject(new Error('failed scan'))
    await expect(opening).rejects.toThrow(Error)
    expect(reader.getCachedRefs(LIST_INPUT)).toBeNull()
    expect(await reader.listRefs(LIST_INPUT)).toMatchObject({ totalCount: 1 })
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('drops old observations on cache clear and plugin reactivation', async () => {
    const { reader, cache, git, scan, head } = setup()
    const pending = Promise.withResolvers<string>()
    scan.mockReturnValueOnce(pending.promise)
    await reader.getCurrentBranch(PICKER_INPUT)
    const first = reader.listRefs(LIST_INPUT)
    cache.clear()
    head.mockResolvedValue('refs/heads/next')
    scan.mockResolvedValue('refs/heads/next\tnext\t\n')
    await reader.getCurrentBranch(PICKER_INPUT)
    const second = await reader.listRefs(LIST_INPUT)
    pending.resolve('refs/heads/main\tmain\t\n')
    expect(await first).toEqual(second)
    expect(second).toMatchObject({ currentBranch: 'next' })
    expect(await reader.listRefs(LIST_INPUT)).toEqual(second)
    expect(scan).toHaveBeenCalledTimes(2)

    const reactivated = createGitRefReader(git, cache, new AbortController().signal)
    expect(reactivated.getCachedRefs(LIST_INPUT)).toBeNull()
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AgentWorkspaceEnvironmentServiceModule from '@data/services/AgentWorkspaceEnvironmentService'
import type * as CacheCleanupModule from '@main/services/cacheCleanup'

const { getPathMock, appGetMock, refreshHealthMock, cacheInspectWithOverlapMock, listActivePathsMock } = vi.hoisted(
  () => ({
    getPathMock: vi.fn(),
    appGetMock: vi.fn(),
    refreshHealthMock: vi.fn(),
    cacheInspectWithOverlapMock: vi.fn(),
    listActivePathsMock: vi.fn()
  })
)

vi.mock('@application', () => ({
  application: {
    getPath: getPathMock,
    get: appGetMock
  }
}))

vi.mock('@main/services/cacheCleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof CacheCleanupModule>()
  return {
    ...actual,
    cacheCleanupService: {
      inspectWithOverlap: cacheInspectWithOverlapMock
    }
  }
})

vi.mock('@data/services/AgentWorkspaceEnvironmentService', async (importOriginal) => {
  const actual = await importOriginal<typeof AgentWorkspaceEnvironmentServiceModule>()
  return {
    ...actual,
    agentWorkspaceEnvironmentService: {
      listActivePaths: listActivePathsMock
    }
  }
})

import { inspectOverview } from '../storageOverview'

async function writeSizedFile(filePath: string, size: number) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, Buffer.alloc(size, 'a'))
}

describe('inspectOverview', () => {
  let rootDir: string
  let appUserData: string
  let appDataDir: string
  let worktreesRoot: string
  let reposRoot: string
  let ovmsDir: string
  let outsideDir: string
  const environmentRoots: string[] = []
  const repoRoots: string[] = []
  const getRoots = vi.fn(async (root: string) => ({
    defaultEnvironmentsRoot: root,
    activeEnvironmentsRoot: root
  }))

  beforeEach(async () => {
    vi.clearAllMocks()
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-local-storage-'))
    appUserData = path.join(rootDir, 'userData')
    appDataDir = path.join(appUserData, 'Data')
    worktreesRoot = path.join(rootDir, 'cherry-home', 'worktrees')
    reposRoot = path.join(rootDir, 'cherry-home', 'repos')
    ovmsDir = path.join(rootDir, 'cherry-home', 'ovms')
    outsideDir = path.join(rootDir, 'outside')

    await Promise.all([
      fs.mkdir(appDataDir, { recursive: true }),
      fs.mkdir(worktreesRoot, { recursive: true }),
      fs.mkdir(reposRoot, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true })
    ])

    getPathMock.mockImplementation((key: string) => {
      switch (key) {
        case 'app.userdata':
          return appUserData
        case 'app.userdata.data':
          return appDataDir
        case 'app.database.file':
          return path.join(appDataDir, 'db.sqlite')
        case 'feature.files.data':
          return path.join(appDataDir, 'Files')
        case 'app.userdata.runtime':
          return path.join(appUserData, 'Runtime')
        case 'app.userdata.runtime.models':
          return path.join(appUserData, 'Runtime', 'models')
        case 'app.userdata.toolchain':
          return path.join(appUserData, 'Toolchain')
        case 'feature.trace':
          return path.join(appUserData, 'Runtime', 'trace')
        case 'feature.binary.data.cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'cache')
        case 'feature.binary.data.npm_cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'home', '.npm', '_cacache')
        case 'feature.binary.data.aube_metadata_cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'xdg', 'cache', 'aube', 'packuments-full-v1')
        case 'sys.home':
          return rootDir
        case 'feature.plugins.user_assets.worktrees':
          return worktreesRoot
        case 'feature.plugins.user_assets.repos':
          return reposRoot
        case 'feature.ovms':
          return ovmsDir
        case 'feature.ovms.models':
          return path.join(ovmsDir, 'ovms', 'models')
        default:
          return path.join(rootDir, key)
      }
    })
    environmentRoots.length = 0
    repoRoots.length = 0
    const registry = {
      getProviderEntries: ({ id }: { id: string }) => (id === 'agent.workspace.storage' ? environments : repos),
      runPluginOperation: (_id: string, run: (ctx: unknown) => unknown) => run({})
    }
    // Match the registry's stable provider identities across successive reads.
    const environments = [0, 1].map((i) => ({
      pluginId: String(i),
      provider: {
        getRoots: () => getRoots(environmentRoots[i] ?? worktreesRoot)
      }
    }))
    const repos = [0, 1].map((i) => ({
      pluginId: String(i),
      provider: { getRoot: async () => repoRoots[i] ?? reposRoot }
    }))
    appGetMock.mockImplementation((name: string) => {
      if (name === 'StorageMonitorService') return { refreshHealth: refreshHealthMock }
      if (name === 'PluginRegistryService') return registry
      throw new Error('Unexpected service ' + name)
    })
    refreshHealthMock.mockResolvedValue({ level: 'ok', freeBytes: 5000, totalBytes: 10000, checkedAt: Date.now() })
    cacheInspectWithOverlapMock.mockResolvedValue({
      results: [
        { group: 'normal_cache', size: { bytes: 100, accuracy: 'estimated', completeness: 'complete' } },
        { group: 'site_data', size: { bytes: 0, accuracy: 'exact', completeness: 'complete' } },
        { group: 'logs', size: { bytes: 50, accuracy: 'exact', completeness: 'complete' } },
        { group: 'orphaned_data', size: { bytes: 25, accuracy: 'exact', completeness: 'complete' } },
        { group: 'legacy_v1', size: { bytes: 0, accuracy: 'estimated', completeness: 'complete' } }
      ],
      appDataOverlapBytes: 25,
      filesOverlapBytes: 25
    })
    listActivePathsMock.mockReturnValue([])
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true })
  })

  it('computes disjoint categories and excludes worktree targets placed inside reposRoot', async () => {
    const nestedWorktree = path.join(reposRoot, 'nested-wt')
    const normalRepo = path.join(reposRoot, 'github.com', 'org', 'repo')
    await writeSizedFile(path.join(nestedWorktree, 'wt.bin'), 250)
    await writeSizedFile(path.join(normalRepo, 'file.txt'), 300)
    await writeSizedFile(path.join(appDataDir, 'db.sqlite'), 500)
    await writeSizedFile(path.join(appDataDir, 'db.sqlite-wal'), 9)
    await writeSizedFile(path.join(appDataDir, 'db.sqlite-shm'), 11)
    await writeSizedFile(path.join(appDataDir, 'db.sqlite-journal'), 13)
    await writeSizedFile(path.join(appDataDir, 'extra.sqlite'), 17)
    await writeSizedFile(path.join(appDataDir, 'Files', 'photo.jpg'), 19)
    await writeSizedFile(path.join(appDataDir, 'Files', 'orphan.bin'), 25)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'models', 'model.bin'), 600)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'trace', 'run.log'), 120)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'misc', 'helper.bin'), 70)
    await writeSizedFile(path.join(appUserData, 'Toolchain', 'mise', 'bin'), 280)
    await writeSizedFile(path.join(appUserData, 'Toolchain', 'mise', 'cache', 'archive.tar'), 300)
    await writeSizedFile(path.join(ovmsDir, 'ovms', 'ovms.exe'), 90)
    await writeSizedFile(path.join(ovmsDir, 'ovms', 'models', 'm1', 'model.xml'), 110)

    listActivePathsMock.mockReturnValue([nestedWorktree])

    const overview = await inspectOverview()
    const byKey = Object.fromEntries(overview.categories.map((c) => [c.key, c.bytes]))
    expect(byKey.worktrees).toBe(250)
    expect(byKey.repos).toBe(300) // excludes nestedWorktree placed inside reposRoot
    expect(byKey.app_data).toBe(569)
    expect(overview.breakdown).toMatchObject({
      database: { bytes: 533 },
      files: { bytes: 19 },
      other: { bytes: 17 },
      toolchain: { bytes: 280 },
      runtime: { bytes: 70 },
      ovms: { bytes: 90 }
    })
    expect(byKey.local_models).toBe(710) // 600 + 110
    expect(byKey.dependencies).toBe(440) // 280 + 70 + 90
    expect(byKey.cache_logs).toBe(175)
    expect(cacheInspectWithOverlapMock).toHaveBeenCalledWith(
      ['normal_cache', 'site_data', 'orphaned_data', 'logs', 'legacy_v1'],
      expect.objectContaining({ excludedPaths: expect.any(Set) })
    )
  })

  it('excludes custom worktrees placed inside app.userdata.data from app_data sizing', async () => {
    const customInAppData = path.join(appDataDir, 'custom-wt')
    await writeSizedFile(path.join(appDataDir, 'db.sqlite'), 500)
    await writeSizedFile(path.join(customInAppData, 'checkout.bin'), 200)
    cacheInspectWithOverlapMock.mockResolvedValueOnce({ results: [], appDataOverlapBytes: 0, filesOverlapBytes: 0 })
    listActivePathsMock.mockReturnValue([customInAppData])

    const overview = await inspectOverview()
    const byKey = Object.fromEntries(overview.categories.map((c) => [c.key, c.bytes]))
    expect(byKey.worktrees).toBe(200)
    expect(byKey.app_data).toBe(500)
  })

  it('excludes canonical worktree paths when app.userdata.data is symlink-aliased and forwards exclusions to cache inspection', async () => {
    const aliasUserData = path.join(outsideDir, 'alias-user-data')
    await fs.symlink(appUserData, aliasUserData)
    const customInCanonicalData = path.join(appDataDir, 'custom-wt')
    await writeSizedFile(path.join(appDataDir, 'db.sqlite'), 500)
    await writeSizedFile(path.join(customInCanonicalData, 'checkout.bin'), 200)

    const prevImpl = getPathMock.getMockImplementation()!
    getPathMock.mockImplementation((key: string) => {
      if (key === 'app.userdata.data') return path.join(aliasUserData, 'Data')
      return prevImpl(key)
    })

    cacheInspectWithOverlapMock.mockResolvedValueOnce({ results: [], appDataOverlapBytes: 0, filesOverlapBytes: 0 })
    listActivePathsMock.mockReturnValue([customInCanonicalData])

    const overview = await inspectOverview()
    const byKey = Object.fromEntries(overview.categories.map((c) => [c.key, c.bytes]))
    expect(byKey.worktrees).toBe(200)
    expect(byKey.app_data).toBe(500)
    const callArgs = cacheInspectWithOverlapMock.mock.calls.at(-1)
    expect(callArgs?.[1]?.excludedPaths).toBeInstanceOf(Set)
    expect(callArgs?.[1]?.excludedPaths?.has(path.resolve(customInCanonicalData))).toBe(true)
  })

  it.each([true, false])('counts nested provider and custom paths once (parent first %s)', async (parentFirst) => {
    const ordered = (parent: string) => {
      const paths = [parent, path.join(parent, 'child')]
      return parentFirst ? paths : paths.reverse()
    }
    environmentRoots.push(...ordered(path.join(outsideDir, 'env')))
    repoRoots.push(...ordered(path.join(outsideDir, 'repo')))
    listActivePathsMock.mockReturnValue(ordered(path.join(outsideDir, 'custom')))
    await writeSizedFile(path.join(outsideDir, 'env', 'child', 'a'), 11)
    await writeSizedFile(path.join(outsideDir, 'custom', 'child', 'b'), 12)
    await writeSizedFile(path.join(outsideDir, 'repo', 'child', 'c'), 13)
    const result = await inspectOverview()
    expect(result.categories.find((c) => c.key === 'worktrees')).toMatchObject({ bytes: 23, completeness: 'complete' })
    expect(result.categories.find((c) => c.key === 'repos')).toMatchObject({ bytes: 13, completeness: 'complete' })
    expect(getRoots).toHaveBeenCalledTimes(2)
    expect(cacheInspectWithOverlapMock.mock.calls[0]?.[1].roots).toMatchObject({ complete: true })
  })

  it('keeps the readable provider total as a lower bound when another root is unavailable', async () => {
    getRoots.mockRejectedValueOnce(new Error('settings unavailable'))
    await writeSizedFile(path.join(worktreesRoot, 'project', 'file'), 11)
    const result = await inspectOverview()
    expect(result.completeness).toBe('partial')
    expect(result.categories.find((c) => c.key === 'worktrees')).toMatchObject({ bytes: 11, completeness: 'partial' })
    expect(cacheInspectWithOverlapMock.mock.calls[0]?.[1].roots).toMatchObject({ complete: false })
  })
})

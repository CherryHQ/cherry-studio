import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MockMainFileManagerExport } from '@test-mocks/main/FileManager'
import Database from 'better-sqlite3'
import { app, type Session, session } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as EnvironmentModule from '@data/services/AgentWorkspaceEnvironmentService'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { inspectOrphanBaseArtifacts } from '@main/features/knowledge/base/orphanBaseArtifacts'
import { cacheCleanupService } from '@main/services/cacheCleanup'
import { inspectOverview } from '@main/services/localStorage/storageOverview'

const registeredRoots = vi.fn(() => [] as unknown[])
const releasedPaths = vi.hoisted(() => vi.fn<() => string[]>(() => []))
const activePaths = vi.hoisted(() => vi.fn<() => string[]>(() => []))
vi.mock('@data/services/AgentWorkspaceEnvironmentService', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvironmentModule>()),
  agentWorkspaceEnvironmentService: {
    listActivePaths: activePaths,
    listStoragePaths: () => [
      ...activePaths().map((path) => ({ path, releasedAt: null })),
      ...releasedPaths().map((path) => ({ path, releasedAt: 1 }))
    ]
  }
}))
vi.mock('@data/services/AgentWorkspaceService', () => ({ agentWorkspaceService: { listStorageClaims: () => [] } }))
const bootConfigGet = vi.hoisted(() => vi.fn())
const hasPendingRestoreMock = vi.hoisted(() => vi.fn(() => false))
const removeOrphanBaseArtifacts = vi.hoisted(() => vi.fn())
const { defaultSession, webviewSession, htmlArtifactPreviewSession, agentBrowserSession } = vi.hoisted(() => {
  const createSession = () => ({
    clearCodeCaches: vi.fn(),
    clearData: vi.fn(),
    clearStorageData: vi.fn(),
    getCacheSize: vi.fn(),
    getStoragePath: vi.fn()
  })
  return {
    defaultSession: createSession(),
    webviewSession: createSession(),
    htmlArtifactPreviewSession: createSession(),
    agentBrowserSession: createSession()
  }
})

vi.mock('@data/bootConfig', () => ({
  bootConfigService: { get: bootConfigGet }
}))

vi.mock(import('@data/db/restore/restoreJournal'), async (importOriginal) => ({
  ...(await importOriginal()),
  hasPendingRestore: hasPendingRestoreMock
}))

vi.mock('electron', () => ({
  app: {
    getLocale: vi.fn(() => 'en-US'),
    getPath: vi.fn(() => '/mock/path'),
    getPreferredSystemLanguages: vi.fn(() => ['en-US']),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false,
    setAppLogsPath: vi.fn()
  },
  session: {
    defaultSession,
    fromPartition: vi.fn((partition: string) => {
      if (partition === 'persist:webview') return webviewSession
      if (partition === 'persist:agent-browser') return agentBrowserSession
      return htmlArtifactPreviewSession
    })
  }
}))

function createSqlite(targetPath: string, schema: string): void {
  const db = new Database(targetPath)
  db.exec(schema)
  db.close()
}

const KNOWLEDGE_SCHEMA =
  'CREATE TABLE vectors (id TEXT, pageContent TEXT, uniqueLoaderId TEXT, source TEXT, vector BLOB)'
const MEMORY_SCHEMA = 'CREATE TABLE memories (id TEXT PRIMARY KEY, memory TEXT NOT NULL)'

const emptyFileSweepReport = {
  outcome: 'completed' as const,
  entriesInDb: 0,
  direntsScanned: 0,
  filesOnDisk: 0,
  bytesOnDisk: 0,
  plannedDeleteCount: 0,
  plannedDeleteBytes: 0,
  actualDeleteCount: 0,
  actualDeleteBytes: 0,
  statFailedCount: 0,
  scanDurationMs: 0
}

describe('CacheCleanupService', () => {
  let root: string
  let tracePath: string
  let logsPath: string
  let userDataPath: string
  let toolchainBusy: boolean
  let cleanTrace: () => Promise<void>

  const rootPath = (...segments: string[]) => path.join(root, ...segments)

  async function writeTestFile(targetPath: string, data: string | Uint8Array): Promise<void> {
    await fs.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.writeFile(targetPath, data)
  }

  async function expectMissing(...targetPaths: string[]): Promise<void> {
    for (const targetPath of targetPaths) {
      await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }

  async function expectExisting(...targetPaths: string[]): Promise<void> {
    for (const targetPath of targetPaths) {
      await expect(fs.stat(targetPath)).resolves.toBeDefined()
    }
  }

  beforeEach(async () => {
    releasedPaths.mockReset()
    vi.clearAllMocks()
    toolchainBusy = false
    cleanTrace = async () => {}
    bootConfigGet.mockReset()
    bootConfigGet.mockReturnValue(undefined)
    hasPendingRestoreMock.mockReturnValue(false)
    vi.spyOn(knowledgeBaseService, 'listAllIds').mockReturnValue(new Set())
    removeOrphanBaseArtifacts.mockImplementation(async (baseId: string) => {
      if (knowledgeBaseService.listAllIds().has(baseId)) return false
      await fs.rm(rootPath('Data', 'KnowledgeBase', baseId), { recursive: true, force: false })
      return true
    })
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'StorageMonitorService') return { refreshHealth: async () => ({ checkedAt: 1, freeBytes: 0 }) }
      if (name === 'PluginRegistryService')
        return { getProviderEntries: registeredRoots, runPluginOperation: (_id: string, fn: () => unknown) => fn() }
      if (name === 'BinaryManager') {
        return { tryClearDownloadCaches: async (clear: () => Promise<unknown>) => (toolchainBusy ? null : clear()) }
      }
      if (name === 'BrowserSessionService') {
        return {
          clearData: async () => {
            await fs.rm(rootPath('Session', 'Partitions', 'agent-browser', 'Service Worker', 'CacheStorage'), {
              recursive: true,
              force: true
            })
          }
        }
      }
      if (name === 'AgentWorkspaceStorageService') return { reserveRemovalPath: () => () => {} }
      if (name === 'TraceStorageService') return { cleanLocalData: cleanTrace }
      if (name === 'FileManager') return MockMainFileManagerExport.fileManager
      if (name === 'KnowledgeService') return { inspectOrphanBaseArtifacts, removeOrphanBaseArtifacts }
      throw new Error(`[MockApplication] Unknown service: ${name}`)
    }) as typeof application.get)
    MockMainFileManagerExport.fileManager.inspectOrphanFiles.mockResolvedValue(emptyFileSweepReport)
    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockResolvedValue(emptyFileSweepReport)
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-cleanup-test-'))
    userDataPath = root
    tracePath = rootPath('Trace')
    // Mirrors macOS, where the logs directory sits outside userData.
    logsPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-cleanup-logs-'))
    vi.mocked(app.getPath).mockImplementation((name) => (name === 'exe' ? rootPath('CherryStudio') : '/mock/path'))

    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      const paths: Record<string, string> = {
        'feature.plugins.user_assets.worktrees': rootPath('Worktrees'),
        'feature.plugins.user_assets.repos': rootPath('Repos'),
        'app.userdata': userDataPath,
        'app.userdata.data': path.join(userDataPath, 'Data'),
        'app.database.file': rootPath('Data', 'db.sqlite'),
        'app.userdata.runtime': rootPath('Runtime'),
        'app.userdata.runtime.models': rootPath('Runtime', 'models'),
        'app.userdata.toolchain': rootPath('Toolchain'),
        'feature.ovms': rootPath('Ovms'),
        'feature.ovms.models': rootPath('Ovms', 'models'),
        'sys.home': rootPath('Home'),
        'app.session': rootPath('Session'),
        'app.session.partitions': rootPath('Session', 'Partitions'),
        'app.session.webview': rootPath('Session', 'Partitions', 'webview'),
        'app.temp': rootPath('Temp'),
        'feature.binary.data.cache': rootPath('Toolchain', 'mise', 'cache'),
        'feature.binary.data.npm_cache': rootPath('Toolchain', 'mise', 'home', '.npm', '_cacache'),
        'feature.binary.data.aube_metadata_cache': rootPath(
          'Toolchain',
          'mise',
          'xdg',
          'cache',
          'aube',
          'packuments-full-v1'
        ),
        'feature.trace': tracePath,
        'app.logs': logsPath,
        'feature.mini_app.logs': path.join(logsPath, 'mini-apps'),
        'v1.trace': rootPath('Home', 'trace'),
        'v1.cli.install': rootPath('Home', 'install'),
        'v1.database.file': path.join(userDataPath, 'cherrystudio.sqlite'),
        'v1.agents.claude': path.join(userDataPath, '.claude'),
        'feature.backup.restore.file': path.join(userDataPath, 'restore-journal.json'),
        'feature.files.data': path.join(userDataPath, 'Data', 'Files'),
        'feature.knowledgebase.data': path.join(userDataPath, 'Data', 'KnowledgeBase'),
        'cherry.home': rootPath('Home'),
        'cherry.config': rootPath('HomeConfig')
      }
      const base = paths[key]
      if (!base) throw new Error(`Unexpected path key: ${key}`)
      return filename ? path.join(base, filename) : base
    })

    agentBrowserSession.getStoragePath.mockReturnValue(rootPath('Session', 'Partitions', 'agent-browser'))
    for (const mockedSession of [defaultSession, webviewSession, htmlArtifactPreviewSession, agentBrowserSession]) {
      mockedSession.getCacheSize.mockResolvedValue(0)
      mockedSession.clearData.mockResolvedValue(undefined)
      mockedSession.clearCodeCaches.mockResolvedValue(undefined)
      mockedSession.clearStorageData.mockResolvedValue(undefined)
    }

    await fs.mkdir(rootPath('Data'), { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(logsPath, { recursive: true, force: true })
  })

  it('sums all Electron sessions, disk caches, and traces without counting shared temp data', async () => {
    defaultSession.getCacheSize.mockResolvedValue(100)
    webviewSession.getCacheSize.mockResolvedValue(200)
    htmlArtifactPreviewSession.getCacheSize.mockResolvedValue(300)

    const files = [
      [rootPath('Session', 'Code Cache', 'default.bin'), 5],
      [rootPath('Session', 'Partitions', 'webview', 'Code Cache', 'webview.bin'), 7],
      [rootPath('Temp', 'temp.bin'), 11],
      [rootPath('Trace', 'trace.bin'), 13],
      [rootPath('Home', 'trace', 'legacy-trace.bin'), 17]
    ] as const
    for (const [filePath, size] of files) {
      await writeTestFile(filePath, Buffer.alloc(size))
    }

    const result = await cacheCleanupService.inspect(['normal_cache'])

    expect(result.results[0]).toMatchObject({
      group: 'normal_cache',
      size: {
        bytes: 642,
        accuracy: 'estimated',
        completeness: 'complete'
      }
    })
  })

  it('counts and clears browser and toolchain caches while preserving site data and installed dependencies', async () => {
    const browserRoot = rootPath('Session', 'Partitions', 'agent-browser')
    const miseRoot = rootPath('Toolchain', 'mise')
    const caches = [
      path.join(browserRoot, 'Service Worker', 'CacheStorage', 'asset'),
      path.join(miseRoot, 'cache', 'versions'),
      path.join(miseRoot, 'home', '.npm', '_cacache', 'tarball'),
      path.join(miseRoot, 'xdg', 'cache', 'aube', 'packuments-full-v1', 'metadata')
    ]
    const retained = [
      path.join(browserRoot, 'Cookies'),
      path.join(browserRoot, 'IndexedDB', 'data'),
      path.join(browserRoot, 'Local Storage', 'data'),
      path.join(miseRoot, 'installs', 'node', 'node'),
      path.join(miseRoot, 'xdg', 'cache', 'aube', 'virtual-store', 'dependency'),
      path.join(miseRoot, 'xdg', 'cache', 'uv', 'archive-v0', 'package')
    ]
    for (const file of caches) await writeTestFile(file, Buffer.alloc(5))
    for (const file of retained) await writeTestFile(file, 'keep')

    expect((await cacheCleanupService.inspect(['normal_cache'])).results[0]?.size.bytes).toBe(20)
    expect((await cacheCleanupService.run(['normal_cache'])).results[0]?.status).toBe('cleared')
    await expectMissing(...caches)
    await expectExisting(...retained)
  })

  it('cleans only cache data from existing legacy and mini-app partitions', async () => {
    const known = [
      { name: 'persist:default', root: rootPath('Session', 'Partitions', 'default') },
      { name: 'persist:miniapp:com.example.app', root: rootPath('Session', 'Partitions', 'miniapp%3Acom.example.app') }
    ]
    for (const { root } of known) {
      await writeTestFile(path.join(root, 'Service Worker', 'CacheStorage', 'cache'), Buffer.alloc(10))
      await writeTestFile(path.join(root, 'Cookies'), 'keep')
      await writeTestFile(path.join(root, 'IndexedDB', 'data'), 'keep')
    }
    const unexpected = rootPath('Session', 'Partitions', 'miniapp%3Acom%2Funsafe', 'Code Cache', 'resource')
    await writeTestFile(unexpected, 'keep')
    const partitionLookup = vi.mocked(session.fromPartition)
    const lookup = partitionLookup.getMockImplementation()!
    partitionLookup.mockImplementation((name) => {
      const partition = known.find((entry) => entry.name === name)
      if (!partition) return lookup(name)
      return Object.assign({}, lookup(name), {
        getCacheSize: async () => 0,
        clearData: async (options) => {
          expect(options?.dataTypes).toEqual(['cache'])
        },
        clearCodeCaches: async () => {},
        clearStorageData: async (options) => {
          expect(options?.storages).toEqual(['shadercache', 'cachestorage'])
          await fs.rm(path.join(partition.root, 'Service Worker', 'CacheStorage'), { recursive: true })
        }
      } satisfies Partial<Session>)
    })

    try {
      expect((await cacheCleanupService.inspect(['normal_cache'])).results[0]?.size.bytes).toBe(20)
      expect((await cacheCleanupService.run(['normal_cache'])).results[0]?.status).toBe('cleared')
      for (const { root } of known) {
        await expectMissing(path.join(root, 'Service Worker', 'CacheStorage'))
        await expectExisting(path.join(root, 'Cookies'), path.join(root, 'IndexedDB', 'data'))
      }
      await expectExisting(unexpected)
      expect(partitionLookup.mock.calls.map(([name]) => name)).not.toContain('persist:miniapp:com/unsafe')
    } finally {
      partitionLookup.mockImplementation(lookup)
    }
  })

  it('leaves download caches untouched when an ancestor redirects outside the toolchain', async () => {
    const external = rootPath('External')
    const externalCache = path.join(external, '.npm', '_cacache', 'archive')
    await writeTestFile(externalCache, 'keep')
    await fs.mkdir(rootPath('Toolchain', 'mise'), { recursive: true })
    await fs.symlink(external, rootPath('Toolchain', 'mise', 'home'), 'junction')

    expect((await cacheCleanupService.inspect(['normal_cache'])).results[0]?.size.completeness).toBe('partial')
    expect((await cacheCleanupService.run(['normal_cache'])).results[0]?.status).toBe('partial')
    expect(await fs.readFile(externalCache, 'utf8')).toBe('keep')
  })

  it('reports partial cleanup and preserves download caches during tool installation', async () => {
    toolchainBusy = true
    const cache = rootPath('Toolchain', 'mise', 'cache', 'versions')
    await writeTestFile(cache, 'keep')
    expect((await cacheCleanupService.run(['normal_cache'])).results[0]?.status).toBe('partial')
    await expectExisting(cache)
  })

  it('measures and clears independent mini-app site data without counting or clearing its cache', async () => {
    const miniApp = 'persist:miniapp:com.example.app'
    const root = rootPath('Session', 'Partitions', 'miniapp%3Acom.example.app')
    const storage = path.join(root, 'Local Storage', 'data.bin')
    const cache = path.join(root, 'Service Worker', 'CacheStorage', 'data.bin')
    await writeTestFile(rootPath('Session', 'Partitions', 'webview', 'Local Storage', 'data.bin'), Buffer.alloc(17))
    await writeTestFile(storage, Buffer.alloc(23))
    await writeTestFile(cache, Buffer.alloc(31))

    const partitionLookup = vi.mocked(session.fromPartition)
    const lookup = partitionLookup.getMockImplementation()!
    partitionLookup.mockImplementation((name) => {
      if (name !== miniApp) return lookup(name)
      return Object.assign({}, lookup(name), {
        clearData: async (options) => {
          if (options?.dataTypes?.includes('localStorage')) await fs.rm(storage)
          if (options?.dataTypes?.includes('cache')) await fs.rm(cache)
        }
      } satisfies Partial<Session>)
    })
    try {
      const result = await cacheCleanupService.inspect(['site_data'])
      expect(result.results[0]).toEqual({
        group: 'site_data',
        size: { bytes: 40, accuracy: 'estimated', completeness: 'complete' }
      })
      expect((await cacheCleanupService.run(['site_data'])).results[0]?.status).toBe('cleared')
      await expectMissing(storage)
      await expectExisting(cache)
    } finally {
      partitionLookup.mockImplementation(lookup)
    }
  })

  it('protects a newly registered custom storage root even before the first environment exists', async () => {
    const checkout = path.join(tracePath, 'custom')
    const file = path.join(checkout, '.env')
    await writeTestFile(file, 'keep')
    cleanTrace = () => fs.rm(tracePath, { recursive: true, force: true })
    await cacheCleanupService.inspect(['normal_cache'])
    const provider = {
      id: 'custom',
      getRoots: async () => ({ activeEnvironmentsRoot: checkout, defaultEnvironmentsRoot: checkout })
    }
    registeredRoots.mockImplementation((token?: { id: string }) =>
      token?.id === 'agent.workspace.storage' ? [{ pluginId: 'workspace-only', provider }] : []
    )
    try {
      const { results } = await cacheCleanupService.run(['normal_cache'])
      expect(await fs.readFile(file, 'utf8')).toBe('keep')
      expect(results[0]?.status).toBe('partial')
    } finally {
      registeredRoots.mockReset()
    }
  })

  it('preserves a newly active checkout under an aliased trace root when clearing cache', async () => {
    const checkout = path.join(tracePath, 'checkout')
    const file = path.join(checkout, '.env')
    await writeTestFile(file, 'keep')
    await fs.symlink(tracePath, rootPath('alias'), 'junction')
    cleanTrace = () => fs.rm(tracePath, { recursive: true, force: true })
    await cacheCleanupService.inspect(['normal_cache'])
    activePaths.mockReturnValue([rootPath('alias', 'checkout')])
    try {
      const { results } = await cacheCleanupService.run(['normal_cache'])
      expect(await fs.readFile(file, 'utf8')).toBe('keep')
      expect(results[0]?.status).toBe('partial')
    } finally {
      activePaths.mockReturnValue([])
    }
  })

  it('clears both the active and legacy trace directories', async () => {
    const legacyTracePath = rootPath('Home', 'trace')
    const activeTempPath = rootPath('Temp', 'active-operation.tmp')
    await writeTestFile(path.join(tracePath, 'active-trace'), 'active')
    await writeTestFile(path.join(legacyTracePath, 'legacy-trace'), 'legacy')
    await writeTestFile(activeTempPath, 'keep')
    cleanTrace = () => fs.rm(tracePath, { recursive: true, force: true })

    const cleanup = await cacheCleanupService.run(['normal_cache'])

    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(tracePath, legacyTracePath)
    await expectExisting(activeTempPath)
    for (const mockedSession of [defaultSession, webviewSession, htmlArtifactPreviewSession]) {
      expect(mockedSession.clearData).toHaveBeenCalledWith({
        dataTypes: ['cache'],
        avoidClosingConnections: true
      })
    }
  })

  it('keeps default-session connections open while clearing site cookies', async () => {
    const cleanup = await cacheCleanupService.run(['site_data'])

    expect(cleanup.results[0]?.status).toBe('cleared')
    expect(defaultSession.clearData).toHaveBeenCalledWith({
      dataTypes: ['cookies'],
      avoidClosingConnections: true
    })
  })

  it('counts a shared disk path only once', async () => {
    tracePath = rootPath('Temp')
    await writeTestFile(path.join(tracePath, 'shared.bin'), Buffer.alloc(17))

    const result = await cacheCleanupService.inspect(['normal_cache'])

    expect(result.results[0]?.size.bytes).toBe(17)
  })

  it('reports a symlink as partially unknown without following it', async () => {
    const external = rootPath('External')
    await writeTestFile(path.join(external, 'secret.bin'), Buffer.alloc(23))
    await fs.mkdir(rootPath('Home'), { recursive: true })
    await fs.symlink(external, rootPath('Home', 'trace'))

    const result = await cacheCleanupService.inspect(['normal_cache'])

    expect(result.results[0]?.size).toMatchObject({
      bytes: null,
      completeness: 'partial'
    })
    expect(result.results[0]?.size).not.toHaveProperty('issues')
  })

  it('counts and removes old orphan files and UUID knowledge base directories only', async () => {
    const knownBaseId = '11111111-1111-4111-8111-111111111111'
    const orphanBaseId = '22222222-2222-4222-8222-222222222222'
    const knownBasePath = rootPath('Data', 'KnowledgeBase', knownBaseId)
    const orphanBasePath = rootPath('Data', 'KnowledgeBase', orphanBaseId)
    const unknownDirectory = rootPath('Data', 'KnowledgeBase', 'custom-data')
    await writeTestFile(path.join(knownBasePath, 'raw', 'keep.md'), 'keep')
    await writeTestFile(path.join(orphanBasePath, '.cherry', 'index.sqlite'), Buffer.alloc(11))
    await writeTestFile(path.join(unknownDirectory, 'keep.bin'), 'keep')
    const oldMtime = new Date(Date.now() - 10 * 60 * 1000)
    await fs.utimes(orphanBasePath, oldMtime, oldMtime)
    vi.mocked(knowledgeBaseService.listAllIds).mockReturnValue(new Set([knownBaseId]))
    MockMainFileManagerExport.fileManager.inspectOrphanFiles.mockResolvedValue({
      ...emptyFileSweepReport,
      plannedDeleteCount: 1,
      plannedDeleteBytes: 7
    })
    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockResolvedValue({
      ...emptyFileSweepReport,
      plannedDeleteCount: 1,
      plannedDeleteBytes: 7,
      actualDeleteCount: 1,
      actualDeleteBytes: 7
    })

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])
    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(inspection.results[0]).toMatchObject({
      group: 'orphaned_data',
      size: { bytes: 18, accuracy: 'exact', completeness: 'complete' }
    })
    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(orphanBasePath)
    await expectExisting(knownBasePath, unknownDirectory)
  })

  it('counts and clears historical failed restore databases as orphaned data', async () => {
    const failed = rootPath('work-failed-62f9b5ce-9f03-425e-8448-3a4cd55e971f.sqlite')
    const live = rootPath('Data', 'cherrystudio.sqlite')
    await writeTestFile(failed, Buffer.alloc(127))
    await writeTestFile(live, 'keep')

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])
    expect(inspection.results[0]?.size).toEqual({ bytes: 127, accuracy: 'exact', completeness: 'complete' })
    const cleanup = await cacheCleanupService.run(['orphaned_data'])
    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(failed)
    expect(await fs.readFile(live, 'utf8')).toBe('keep')
  })

  it('reports the full reclaimable size of a large orphan-file plan', async () => {
    const plan = { ...emptyFileSweepReport, plannedDeleteCount: 25, plannedDeleteBytes: 12 * 1024 * 1024 }
    MockMainFileManagerExport.fileManager.inspectOrphanFiles.mockImplementation(async (options) =>
      options?.bypassSafetyThreshold ? plan : { ...plan, outcome: 'aborted', abortReason: 'count-fraction' }
    )
    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockImplementation(async (options) =>
      options?.bypassSafetyThreshold
        ? { ...plan, actualDeleteCount: 25, actualDeleteBytes: 12 * 1024 * 1024 }
        : { ...plan, outcome: 'aborted', abortReason: 'count-fraction' }
    )

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])

    expect(inspection.results[0]?.size).toEqual({
      bytes: 12 * 1024 * 1024,
      accuracy: 'exact',
      completeness: 'complete'
    })
    const cleanup = await cacheCleanupService.run(['orphaned_data'])
    expect(cleanup.results[0]?.status).toBe('cleared')
  })

  it('does not advertise orphan-file bytes while a restore is pending', async () => {
    hasPendingRestoreMock.mockReturnValue(true)
    MockMainFileManagerExport.fileManager.inspectOrphanFiles.mockResolvedValue({
      ...emptyFileSweepReport,
      outcome: 'aborted',
      abortReason: 'pending-restore'
    })

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])

    expect(inspection.results[0]?.size).toEqual({
      bytes: null,
      accuracy: 'unavailable',
      completeness: 'partial'
    })
  })

  it('preserves a fresh UUID knowledge base directory without a database row', async () => {
    const freshBaseId = '22222222-2222-4222-8222-222222222223'
    const freshBasePath = rootPath('Data', 'KnowledgeBase', freshBaseId)
    await writeTestFile(path.join(freshBasePath, '.cherry', 'index.sqlite'), 'new')

    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(cleanup.results[0]?.status).toBe('not_found')
    await expectExisting(freshBasePath)
  })

  it('reports orphan-file stat failures instead of successful cleanup', async () => {
    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockResolvedValue({
      ...emptyFileSweepReport,
      statFailedCount: 1
    })

    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(cleanup.results[0]?.status).toBe('failed')

    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockResolvedValue({
      ...emptyFileSweepReport,
      actualDeleteCount: 1,
      statFailedCount: 1
    })

    const partialCleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(partialCleanup.results[0]?.status).toBe('partial')
  })

  it('rechecks knowledge base ownership immediately before deleting an old orphan directory', async () => {
    const baseId = '22222222-2222-4222-8222-222222222224'
    const basePath = rootPath('Data', 'KnowledgeBase', baseId)
    await writeTestFile(path.join(basePath, '.cherry', 'index.sqlite'), 'keep')
    const oldMtime = new Date(Date.now() - 10 * 60 * 1000)
    await fs.utimes(basePath, oldMtime, oldMtime)
    vi.mocked(knowledgeBaseService.listAllIds)
      .mockReturnValueOnce(new Set())
      .mockReturnValueOnce(new Set([baseId]))

    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(cleanup.results[0]?.status).toBe('not_found')
    expect(removeOrphanBaseArtifacts).toHaveBeenCalledWith(baseId)
    await expectExisting(basePath)
  })

  it('stands aside when a restore becomes pending after orphan knowledge planning', async () => {
    const baseId = '22222222-2222-4222-8222-222222222225'
    const basePath = rootPath('Data', 'KnowledgeBase', baseId)
    await writeTestFile(path.join(basePath, '.cherry', 'index.sqlite'), 'keep')
    const oldMtime = new Date(Date.now() - 10 * 60 * 1000)
    await fs.utimes(basePath, oldMtime, oldMtime)
    let finishFileSweep!: () => void
    MockMainFileManagerExport.fileManager.cleanupOrphanFiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFileSweep = () => resolve(emptyFileSweepReport)
        })
    )

    const cleanup = cacheCleanupService.run(['orphaned_data'])
    await vi.waitFor(() => expect(knowledgeBaseService.listAllIds).toHaveBeenCalled())
    hasPendingRestoreMock.mockReturnValue(true)
    finishFileSweep()

    await expect(cleanup).resolves.toMatchObject({ results: [{ status: 'partial' }] })
    expect(removeOrphanBaseArtifacts).not.toHaveBeenCalled()
    await expectExisting(basePath)
  })

  it('does not follow a UUID-named knowledge base symlink', async () => {
    const orphanBaseId = '33333333-3333-4333-8333-333333333333'
    const externalBase = rootPath('ExternalKnowledge')
    const orphanLink = rootPath('Data', 'KnowledgeBase', orphanBaseId)
    await writeTestFile(path.join(externalBase, 'keep.bin'), 'keep')
    await fs.mkdir(path.dirname(orphanLink), { recursive: true })
    await fs.symlink(externalBase, orphanLink)

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])
    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(inspection.results[0]?.size).toMatchObject({ bytes: null, completeness: 'partial' })
    expect(cleanup.results[0]?.status).toBe('partial')
    await expectExisting(externalBase)
    await expect(fs.lstat(orphanLink)).resolves.toBeDefined()
  })

  it('does not inspect a knowledge base root through a symbolic-link parent', async () => {
    const orphanBaseId = '33333333-3333-4333-8333-333333333334'
    const externalData = rootPath('ExternalData')
    const externalBase = path.join(externalData, 'KnowledgeBase', orphanBaseId)
    await fs.rm(rootPath('Data'), { recursive: true })
    await writeTestFile(path.join(externalBase, '.cherry', 'index.sqlite'), 'keep')
    const oldMtime = new Date(Date.now() - 10 * 60 * 1000)
    await fs.utimes(externalBase, oldMtime, oldMtime)
    await fs.symlink(externalData, rootPath('Data'))

    const inspection = await cacheCleanupService.inspect(['orphaned_data'])
    const cleanup = await cacheCleanupService.run(['orphaned_data'])

    expect(inspection.results[0]?.size).toMatchObject({ bytes: null, completeness: 'partial' })
    expect(cleanup.results[0]?.status).toBe('partial')
    await expectExisting(externalBase)
  })

  it('removes rotated log files while keeping the log files still being written to', async () => {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const activeLog = path.join(logsPath, `app.${today}.log`)
    const activeMiniAppLog = path.join(logsPath, 'mini-apps', 'app-1', `activity.${today}.log`)
    const activeShard = path.join(logsPath, `app.${today}.log.2`)
    const oldLog = path.join(logsPath, 'app.2020-01-01.log')
    const oldShard = path.join(logsPath, 'app.2020-01-01.log.1')
    const oldMiniAppLog = path.join(logsPath, 'mini-apps', 'app-1', 'activity.2020-01-01.log')
    const auditFile = path.join(logsPath, '.1234-audit.json')
    const sizes = [
      [activeLog, 3],
      [activeShard, 2],
      [activeMiniAppLog, 5],
      [oldLog, 7],
      [oldShard, 1],
      [oldMiniAppLog, 11],
      [auditFile, 13]
    ] as const
    for (const [filePath, size] of sizes) {
      await writeTestFile(filePath, Buffer.alloc(size))
    }

    const inspection = await cacheCleanupService.inspect(['logs'])
    const cleanup = await cacheCleanupService.run(['logs'])

    expect(inspection.results[0]?.size).toMatchObject({ bytes: 19, accuracy: 'exact', completeness: 'complete' })
    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(oldLog, oldShard, oldMiniAppLog)
    await expectExisting(activeLog, activeShard, activeMiniAppLog, auditFile)
  })

  it('sweeps only logs past the retention window, keeping undated files', async () => {
    const stamp = (daysAgo: number) => {
      const day = new Date()
      day.setDate(day.getDate() - daysAgo)
      return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    }
    const kept = [
      path.join(logsPath, `app.${stamp(0)}.log`),
      path.join(logsPath, `app.${stamp(7)}.log`),
      path.join(logsPath, 'app.log'),
      // Mini apps keep their newest activity days however old they are.
      path.join(logsPath, 'mini-apps', 'app-1', `activity.${stamp(40)}.log`)
    ]
    const expired = [
      path.join(logsPath, `app.${stamp(8)}.log`),
      path.join(logsPath, `app.${stamp(8)}.log.1`),
      path.join(logsPath, `app-error.${stamp(40)}.log`)
    ]
    for (const filePath of [...kept, ...expired]) {
      await writeTestFile(filePath, 'entry')
    }

    await expect(cacheCleanupService.sweepLogs(7)).resolves.toBe(3)

    await expectMissing(...expired)
    await expectExisting(...kept)
  })

  it('removes exact owned files and directory trees without inspecting their contents', async () => {
    const legacyFiles = [
      rootPath('config.json'),
      rootPath('window-state.json'),
      rootPath('miniWindow-state.json'),
      rootPath('quickAssistant-state.json'),
      rootPath('Data', 'Files', 'custom-minapps.json')
    ]
    const legacyDirectories = [rootPath('migration_temp'), rootPath('Home', 'install')]
    const restoreDirectories = [
      rootPath('Data.restore'),
      rootPath('IndexedDB.restore'),
      rootPath('Local Storage.restore')
    ]
    const externalPath = rootPath('external-data')

    for (const targetPath of legacyFiles) {
      await writeTestFile(targetPath, 'not-json')
    }
    for (const targetPath of [...legacyDirectories, ...restoreDirectories]) {
      await writeTestFile(path.join(targetPath, 'custom', 'unknown.bin'), 'remove')
    }
    await fs.mkdir(externalPath)
    await fs.symlink(externalPath, path.join(legacyDirectories[0], 'custom', 'external-link'))
    await fs.symlink(externalPath, path.join(restoreDirectories[0], 'custom', 'external-link'))

    const groups = ['legacy_v1', 'orphaned_data'] as const
    const inspection = await cacheCleanupService.inspect([...groups])
    const cleanup = await cacheCleanupService.run([...groups])

    expect(inspection.results.every(({ size }) => size.bytes !== null && size.completeness === 'complete')).toBe(true)
    expect(cleanup.results.every(({ status }) => status === 'cleared')).toBe(true)
    await expectMissing(...legacyFiles, ...legacyDirectories, ...restoreDirectories)
    await expectExisting(externalPath)
  })

  it('does not remove a legacy directory that contains the active userData directory', async () => {
    const legacyInstallPath = rootPath('Home', 'install')
    userDataPath = path.join(legacyInstallPath, 'active-profile')
    const activeDatabase = path.join(userDataPath, 'Data', 'cherrystudio.sqlite')
    await writeTestFile(activeDatabase, 'active')

    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(cleanup.results[0]?.status).toBe('skipped')
    await expectExisting(activeDatabase)
  })

  it('counts and removes the root legacy database and Claude config without touching v2 data', async () => {
    const legacyDatabase = rootPath('cherrystudio.sqlite')
    const legacyClaude = rootPath('.claude')
    const legacyFiles = [
      [legacyDatabase, 3],
      [`${legacyDatabase}-wal`, 5],
      [`${legacyDatabase}-shm`, 7],
      [`${legacyDatabase}-journal`, 11],
      [path.join(legacyClaude, 'settings.json'), 13]
    ] as const
    const v2Database = rootPath('Data', 'cherrystudio.sqlite')
    const v2ClaudeSettings = rootPath('Data', 'Agents', '.claude', 'settings.json')

    for (const [targetPath, size] of legacyFiles) {
      await writeTestFile(targetPath, Buffer.alloc(size))
    }
    await writeTestFile(v2Database, 'keep-v2-database')
    await writeTestFile(v2ClaudeSettings, 'keep-v2-claude')

    const inspection = await cacheCleanupService.inspect(['legacy_v1'])
    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(inspection.results[0]?.size.bytes).toBe(39)
    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(...legacyFiles.map(([targetPath]) => targetPath), legacyClaude)
    await expectExisting(v2Database, v2ClaudeSettings)
  })

  it('removes only schema-validated legacy knowledge databases and preserves Memory data', async () => {
    const knowledgeRoot = rootPath('Data', 'KnowledgeBase')
    const legacyKnowledge = path.join(knowledgeRoot, 'legacy-base')
    const unrelatedKnowledge = path.join(knowledgeRoot, 'unrelated.db')
    const v2Knowledge = path.join(knowledgeRoot, 'v2-base', '.cherry', 'index.sqlite')
    const legacyMemory = rootPath('Data', 'Memory', 'memories.db')
    const unrelatedMemory = rootPath('Data', 'Memory', 'notes.db')

    await fs.mkdir(path.dirname(v2Knowledge), { recursive: true })
    await fs.mkdir(path.dirname(legacyMemory), { recursive: true })
    createSqlite(legacyKnowledge, KNOWLEDGE_SCHEMA)
    createSqlite(unrelatedKnowledge, 'CREATE TABLE vectors (id TEXT)')
    createSqlite(v2Knowledge, KNOWLEDGE_SCHEMA)
    createSqlite(legacyMemory, MEMORY_SCHEMA)
    createSqlite(unrelatedMemory, MEMORY_SCHEMA)

    const inspection = await cacheCleanupService.inspect(['legacy_v1'])
    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(inspection.results[0]?.size.bytes).toBeGreaterThan(0)
    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(legacyKnowledge)
    await expectExisting(unrelatedKnowledge, v2Knowledge, legacyMemory, unrelatedMemory)
  })

  it('does not create SQLite sidecars beside a WAL-mode database during inspection', async () => {
    const legacyMemory = rootPath('memories.db')
    const db = new Database(legacyMemory)
    db.pragma('journal_mode = WAL')
    db.exec(MEMORY_SCHEMA)
    db.close()
    await fs.rm(`${legacyMemory}-wal`, { force: true })
    await fs.rm(`${legacyMemory}-shm`, { force: true })

    const inspection = await cacheCleanupService.inspect(['legacy_v1'])

    expect(inspection.results[0]?.size.completeness).toBe('complete')
    await expectMissing(`${legacyMemory}-wal`, `${legacyMemory}-shm`)
  })

  it('does not follow a symbolic link at the legacy database path', async () => {
    const externalMemoryDirectory = rootPath('ExternalMemory')
    const externalMemory = path.join(externalMemoryDirectory, 'memories.db')
    await fs.mkdir(externalMemoryDirectory)
    createSqlite(externalMemory, MEMORY_SCHEMA)
    await fs.symlink(externalMemory, rootPath('memories.db'))

    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(cleanup.results[0]?.status).toBe('skipped')
    await expectExisting(externalMemory)
    await expect(fs.lstat(rootPath('memories.db'))).resolves.toBeDefined()
  })

  it('preserves a root agents.db copy when any SQLite sidecar differs', async () => {
    const dataAgents = rootPath('Data', 'agents.db')
    const rootAgents = rootPath('agents.db')
    createSqlite(dataAgents, 'CREATE TABLE agents (id TEXT PRIMARY KEY)')
    await fs.copyFile(dataAgents, rootAgents)
    await fs.writeFile(`${dataAgents}-wal`, 'data-sidecar')
    await fs.writeFile(`${rootAgents}-wal`, 'root-sidecar')

    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(cleanup.results[0]?.status).toBe('partial')
    await expectMissing(dataAgents, `${dataAgents}-wal`)
    await expectExisting(rootAgents)
    await expect(fs.readFile(`${rootAgents}-wal`, 'utf8')).resolves.toBe('root-sidecar')
  })

  it('removes only the current installation mapping from the shared legacy config', async () => {
    const executablePath = rootPath('CherryStudio')
    const homeConfigPath = rootPath('HomeConfig', 'config.json')
    bootConfigGet.mockReturnValue({ [executablePath]: root })
    await writeTestFile(
      homeConfigPath,
      JSON.stringify({
        appDataPath: [
          { executablePath, dataPath: root },
          { executablePath: '/other/CherryStudio', dataPath: '/other/data' }
        ],
        retainedField: true
      })
    )

    const cleanup = await cacheCleanupService.run(['legacy_v1'])
    const updated = JSON.parse(await fs.readFile(homeConfigPath, 'utf8'))

    expect(cleanup.results[0]?.status).toBe('cleared')
    expect(updated).toEqual({
      appDataPath: [{ executablePath: '/other/CherryStudio', dataPath: '/other/data' }],
      retainedField: true
    })
  })

  it('recomputes the shared legacy config update after acquiring its cross-process lock', async () => {
    const executablePath = rootPath('CherryStudio')
    const homeConfigPath = rootPath('HomeConfig', 'config.json')
    const lockPath = `${homeConfigPath}.cleanup.lock`
    const otherEntry = { executablePath: '/other/CherryStudio', dataPath: '/other/data' }
    const concurrentEntry = { executablePath: '/concurrent/CherryStudio', dataPath: '/concurrent/data' }
    bootConfigGet.mockReturnValue({ [executablePath]: root })
    await writeTestFile(
      homeConfigPath,
      JSON.stringify({ appDataPath: [{ executablePath, dataPath: root }, otherEntry], retainedField: true })
    )
    await writeTestFile(lockPath, 'held by another process')

    let resolveLockAttempt!: () => void
    const lockAttempted = new Promise<void>((resolve) => {
      resolveLockAttempt = resolve
    })
    const originalOpen = fs.open.bind(fs)
    vi.spyOn(fs, 'open').mockImplementation(async (targetPath, flags, mode) => {
      try {
        return await originalOpen(targetPath, flags, mode)
      } finally {
        if (targetPath === lockPath && flags === 'wx') resolveLockAttempt()
      }
    })

    const cleanup = cacheCleanupService.run(['legacy_v1'])
    await lockAttempted
    await fs.writeFile(
      homeConfigPath,
      JSON.stringify({
        appDataPath: [{ executablePath, dataPath: root }, otherEntry, concurrentEntry],
        retainedField: true,
        concurrentField: 'keep'
      })
    )
    await fs.unlink(lockPath)

    await expect(cleanup).resolves.toMatchObject({ results: [{ status: 'cleared' }] })
    await expect(fs.readFile(homeConfigPath, 'utf8').then(JSON.parse)).resolves.toEqual({
      appDataPath: [otherEntry, concurrentEntry],
      retainedField: true,
      concurrentField: 'keep'
    })
  })

  it('takes over an expired shared-config lock before applying cleanup', async () => {
    const executablePath = rootPath('CherryStudio')
    const homeConfigPath = rootPath('HomeConfig', 'config.json')
    const lockPath = `${homeConfigPath}.cleanup.lock`
    bootConfigGet.mockReturnValue({ [executablePath]: root })
    await writeTestFile(
      homeConfigPath,
      JSON.stringify({ appDataPath: [{ executablePath, dataPath: root }], retainedField: true })
    )
    await writeTestFile(lockPath, 'abandoned')
    const expired = new Date(Date.now() - 31_000)
    await fs.utimes(lockPath, expired, expired)

    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(cleanup.results[0]?.status).toBe('cleared')
    await expectMissing(lockPath, `${lockPath}.takeover`)
    await expect(fs.readFile(homeConfigPath, 'utf8').then(JSON.parse)).resolves.toEqual({
      appDataPath: [],
      retainedField: true
    })
  })

  it('does not follow the old predictable cleanup temp-file symlink', async () => {
    const executablePath = rootPath('CherryStudio')
    const homeConfigPath = rootPath('HomeConfig', 'config.json')
    const predictableTempPath = `${homeConfigPath}.cleanup.tmp`
    const externalPath = rootPath('external-config.json')
    bootConfigGet.mockReturnValue({ [executablePath]: root })
    await writeTestFile(
      homeConfigPath,
      JSON.stringify({ appDataPath: [{ executablePath, dataPath: root }], retainedField: true })
    )
    await writeTestFile(externalPath, 'external-data')
    await fs.symlink(externalPath, predictableTempPath)

    const cleanup = await cacheCleanupService.run(['legacy_v1'])

    expect(cleanup.results[0]?.status).toBe('cleared')
    await expect(fs.readFile(externalPath, 'utf8')).resolves.toBe('external-data')
    await expect(fs.lstat(predictableTempPath)).resolves.toMatchObject({})
    await expect(fs.readFile(homeConfigPath, 'utf8').then(JSON.parse)).resolves.toEqual({
      appDataPath: [],
      retainedField: true
    })
  })

  it('serializes concurrent cleanup requests', async () => {
    let finishFirstCleanup: (() => void) | undefined
    const firstCleanup = new Promise<void>((resolve) => {
      finishFirstCleanup = resolve
    })
    defaultSession.clearData.mockImplementation(() => firstCleanup)

    const first = cacheCleanupService.run(['site_data'])
    await vi.waitFor(() => expect(defaultSession.clearData).toHaveBeenCalledTimes(1))

    const second = cacheCleanupService.run(['site_data'])
    await Promise.resolve()
    expect(defaultSession.clearData).toHaveBeenCalledTimes(1)

    finishFirstCleanup?.()
    await Promise.all([first, second])

    expect(defaultSession.clearData).toHaveBeenCalledTimes(2)
  })

  it('reports appDataOverlapBytes only for orphaned_data and legacy_v1 targets inside app.userdata.data', async () => {
    const orphanBaseId = '55555555-5555-4555-8555-555555555555'
    const orphanBasePath = rootPath('Data', 'KnowledgeBase', orphanBaseId)
    await writeTestFile(path.join(orphanBasePath, 'index.bin'), '1234567890') // 10 bytes inside Data
    const oldMtime = new Date(Date.now() - 10 * 60 * 1000)
    await fs.utimes(orphanBasePath, oldMtime, oldMtime)
    vi.mocked(knowledgeBaseService.listAllIds).mockReturnValue(new Set())

    const restoreDataPath = rootPath('Data.restore', 'leftover.bin')
    await writeTestFile(restoreDataPath, '123456') // 6 bytes outside Data

    MockMainFileManagerExport.fileManager.inspectOrphanFiles.mockResolvedValueOnce({
      ...emptyFileSweepReport,
      plannedDeleteBytes: 25 // inside Data/Files
    })

    const { results, appDataOverlapBytes } = await cacheCleanupService.inspectWithOverlap([
      'orphaned_data',
      'legacy_v1'
    ])
    const orphanResult = results.find((r) => r.group === 'orphaned_data')
    expect(orphanResult?.size.bytes).toBe(41) // 25 + 10 + 6
    expect(appDataOverlapBytes).toBe(35) // 25 (Data/Files) + 10 (Data/KnowledgeBase), excludes Data.restore (6)
  })

  it('excludes canonical worktree paths inside feature.trace during inspectWithOverlap', async () => {
    const customWt = path.join(tracePath, 'custom-wt')
    await writeTestFile(path.join(tracePath, 'trace.log'), '1234567890') // 10 bytes
    await writeTestFile(path.join(customWt, 'checkout.bin'), '12345678901234567890') // 20 bytes
    const canonicalCustomWt = await fs.realpath(customWt)

    const { results } = await cacheCleanupService.inspectWithOverlap(['normal_cache'], {
      excludedPaths: new Set([canonicalCustomWt])
    })
    const normalCache = results.find((r) => r.group === 'normal_cache')
    expect(normalCache?.size.bytes).toBe(10)
  })

  it('excludes pre-enumerated historical log files nested under an excluded worktree ancestor', async () => {
    const keptLog = path.join(logsPath, 'old-main.log')
    const excludedWorktreeRoot = logsPath
    await writeTestFile(keptLog, '123456789012345') // 15 bytes

    const withoutExclusions = await cacheCleanupService.inspectWithOverlap(['logs'])
    expect(withoutExclusions.results.find((r) => r.group === 'logs')?.size.bytes).toBe(15)

    const withExclusions = await cacheCleanupService.inspectWithOverlap(['logs'], {
      excludedPaths: new Set([excludedWorktreeRoot])
    })
    expect(withExclusions.results.find((r) => r.group === 'logs')?.size.bytes).toBe(0)
  })

  it('protects kept files after a root change, then allows cache cleanup after the directory is gone', async () => {
    const kept = path.join(tracePath, 'old-root', 'checkout')
    const secret = path.join(kept, '.env')
    await writeTestFile(secret, 'retained')
    releasedPaths.mockReturnValue([kept])
    cleanTrace = () => fs.rm(tracePath, { recursive: true, force: true })
    await cacheCleanupService.run(['normal_cache'])
    expect(await fs.readFile(secret, 'utf8')).toBe('retained')
    await fs.rm(kept, { recursive: true })
    const normal = path.join(tracePath, 'ordinary')
    await writeTestFile(normal, 'cache')
    await cacheCleanupService.run(['normal_cache'])
    await expectMissing(normal)
  })

  it('excludes the whole Files sweep from preview if a nested checkout prevents clearing it', async () => {
    const protectedFile = rootPath('Data', 'Files', 'checkout', '.env')
    await writeTestFile(rootPath('Data', 'Files', 'ordinary'), '123456789')
    await writeTestFile(protectedFile, 'keep')
    activePaths.mockReturnValue([path.dirname(protectedFile)])
    try {
      const manager = MockMainFileManagerExport.fileManager
      manager.inspectOrphanFiles.mockResolvedValue({ ...emptyFileSweepReport, plannedDeleteBytes: 99 })
      const preview = await cacheCleanupService.inspect(['orphaned_data'])
      expect(preview.results[0]?.size.bytes ?? 0).toBe(0)
      expect((await cacheCleanupService.run(['orphaned_data'])).results[0]?.status).toBe('skipped')
      const overview = await inspectOverview()
      expect(overview.breakdown.files.bytes).toBe(9)
      expect(overview.categories.find((c) => c.key === 'worktrees')?.bytes).toBe(4)
      expect(overview.totalBytes).toBe(13)
      expect(manager.cleanupOrphanFiles).not.toHaveBeenCalled()
      expect(await fs.readFile(protectedFile, 'utf8')).toBe('keep')
    } finally {
      activePaths.mockReturnValue([])
    }
  })

  it('attributes an old mini-app file to the Files overlap without changing the legacy IPC response', async () => {
    await writeTestFile(rootPath('Data', 'Files', 'custom-minapps.json'), '1234567890')
    const preview = await cacheCleanupService.inspectWithOverlap(['legacy_v1'])
    expect(preview).toMatchObject({ filesOverlapBytes: 10, appDataOverlapBytes: 10 })
    expect(preview.results[0]?.size.bytes).toBe(10)
    expect(await cacheCleanupService.inspect(['legacy_v1'])).toEqual({ results: preview.results })
    const overview = await inspectOverview()
    expect(overview.breakdown.files.bytes).toBe(0)
    expect(overview.categories.find((c) => c.key === 'cache_logs')?.bytes).toBe(10)
    expect(overview.totalBytes).toBe(10)
  })
})

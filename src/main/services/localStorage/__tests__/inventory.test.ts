import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as EnvironmentModule from '@data/services/AgentWorkspaceEnvironmentService'

import { listEnvironments } from '../workspaceInventory'

const {
  appGetMock,
  getPathMock,
  listAllActiveWithDetailsMock,
  inspectReleaseMock,
  describeEnvironmentLabelMock,
  hasOverlappingReservationMock,
  listStoragePaths,
  listStorageClaims
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  getPathMock: vi.fn(),
  listAllActiveWithDetailsMock: vi.fn(),
  inspectReleaseMock: vi.fn(),
  describeEnvironmentLabelMock: vi.fn(),
  hasOverlappingReservationMock: vi.fn(),
  listStoragePaths: vi.fn(),
  listStorageClaims: vi.fn()
}))

vi.mock('@application', () => ({ application: { getPath: getPathMock, get: appGetMock } }))
vi.mock('@data/services/AgentWorkspaceEnvironmentService', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvironmentModule>()),
  agentWorkspaceEnvironmentService: {
    listAllActiveWithDetails: listAllActiveWithDetailsMock,
    listStoragePaths,
    isReleasing: () => false
  }
}))
vi.mock('@data/services/AgentWorkspaceService', () => ({ agentWorkspaceService: { listStorageClaims } }))
vi.mock('@main/ai/agents/WorkspaceEnvironmentService', () => ({
  workspaceEnvironmentService: {
    inspectRelease: inspectReleaseMock,
    describeEnvironmentLabel: describeEnvironmentLabelMock
  }
}))

describe('managed directory inventory', () => {
  let worktreesRoot: string
  let reposRoot: string
  let root: string
  const providerScanOrphansMock = vi.fn()
  const provider = { id: 'test-storage', getRoots: vi.fn(), scanOrphanDirectories: providerScanOrphansMock }
  const providers = [{ pluginId: 'test.storage', provider }]
  const repositories: { pluginId: string; provider: unknown }[] = []
  const registry = {
    getProviderEntries: ({ id }: { id: string }) => (id === 'agent.workspace.storage' ? providers : repositories),
    runPluginOperation: async (_id: string, run: (ctx: unknown) => unknown) =>
      run({ signal: new AbortController().signal })
  }
  beforeEach(async () => {
    vi.clearAllMocks()
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'storage-inventory-')))
    worktreesRoot = path.join(root, 'worktrees')
    reposRoot = path.join(root, 'repos')
    await fs.mkdir(worktreesRoot)
    await fs.mkdir(reposRoot)
    getPathMock.mockImplementation((key: string) => (key.endsWith('.repos') ? reposRoot : worktreesRoot))
    appGetMock.mockImplementation((name: string) => {
      if (name === 'PluginRegistryService') return registry
      if (name === 'AgentWorkspaceStorageService') return { hasOverlappingReservation: hasOverlappingReservationMock }
      throw new Error(name)
    })
    providers.length = 1
    repositories.length = 0
    provider.getRoots.mockResolvedValue({
      defaultEnvironmentsRoot: worktreesRoot,
      activeEnvironmentsRoot: worktreesRoot
    })
    providerScanOrphansMock.mockResolvedValue([])
    hasOverlappingReservationMock.mockReturnValue(false)
    listStoragePaths.mockReturnValue([])
    listStorageClaims.mockReturnValue([])
    listAllActiveWithDetailsMock.mockReturnValue([])
    describeEnvironmentLabelMock.mockResolvedValue(null)
    inspectReleaseMock.mockResolvedValue({ available: true, inUse: false, risks: [] })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  it('omits reserved paths from orphan discovery and obtains environment labels via provisioner describeState', async () => {
    const envPath = path.join(worktreesRoot, 'env-wt')
    const orphanFree = path.join(worktreesRoot, 'orphan-free')
    const orphanReserved = path.join(worktreesRoot, 'orphan-reserved')
    await Promise.all([
      fs.mkdir(envPath, { recursive: true }),
      fs.mkdir(orphanFree, { recursive: true }),
      fs.mkdir(orphanReserved, { recursive: true })
    ])
    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-1',
        name: 'env',
        path: envPath,
        pluginId: 'test.storage',
        provisionerId: 'wt',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: reposRoot,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: []
      }
    ])
    describeEnvironmentLabelMock.mockResolvedValue('feat/from-plugin')
    providerScanOrphansMock.mockResolvedValue([orphanFree, orphanReserved])
    hasOverlappingReservationMock.mockImplementation((p: string) => p === orphanReserved)

    const snapshot = await listEnvironments()
    expect(snapshot.environments[0].label).toBe('feat/from-plugin')
    expect(snapshot.orphanDirectories.map((d) => d.path)).toEqual([orphanFree])
  })

  it('never labels a newly claimed environment as safe during a slow inspection', async () => {
    listAllActiveWithDetailsMock.mockReturnValue([{ id: 'one', path: worktreesRoot, boundSessions: [] }])
    inspectReleaseMock.mockResolvedValue({ available: true, inUse: true, risks: [] })
    expect((await listEnvironments()).environments[0].status).toBe('in_use')
  })

  it.each(['getRoots', 'scanOrphanDirectories'] as const)(
    'preserves readable orphans and marks a failed %s as partial',
    async (failed) => {
      const orphan = path.join(worktreesRoot, 'leftover')
      await fs.mkdir(orphan)
      providerScanOrphansMock.mockResolvedValue([orphan])
      const other = path.join(root, 'other')
      const second = {
        id: 'other',
        getRoots: vi.fn().mockResolvedValue({ defaultEnvironmentsRoot: other, activeEnvironmentsRoot: other }),
        scanOrphanDirectories: vi.fn().mockResolvedValue([])
      }
      second[failed].mockRejectedValueOnce(new Error('offline'))
      providers.push({ pluginId: 'second', provider: second })
      const snapshot = await listEnvironments()
      expect(snapshot.orphanDirectories.map((d) => d.path)).toEqual([orphan])
      expect(snapshot.completeness).toBe('partial')
      expect((await listEnvironments()).completeness).toBe('complete')
    }
  )
})

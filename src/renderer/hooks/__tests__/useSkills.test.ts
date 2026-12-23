import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { SWRConfig } from 'swr'
import type * as SWR from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const useQueryMock = vi.hoisted(() => vi.fn())
const useDataChangeMock = vi.hoisted(() => vi.fn())
const invalidateMock = vi.hoisted(() => vi.fn())
const refetchMock = vi.hoisted(() => vi.fn())
const installSkillMock = vi.hoisted(() => vi.fn())
const installSkillFromZipMock = vi.hoisted(() => vi.fn())
const installSkillFromDirectoryMock = vi.hoisted(() => vi.fn())
const listAgentSkillsMock = vi.hoisted(() => vi.fn())
const listLocalSkillsMock = vi.hoisted(() => vi.fn())
const discoverSystemSkillsMock = vi.hoisted(() => vi.fn())
const importSystemSkillMock = vi.hoisted(() => vi.fn())
const catalogMutateMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('swr', async (importOriginal) => ({
  ...(await importOriginal<typeof SWR>()),
  useSWRConfig: () => ({ mutate: catalogMutateMock })
}))

const skillMocks = vi.hoisted(() => ({ request: vi.fn() }))

function swrWrapper({ children }: { children: ReactNode }) {
  return createElement(SWRConfig, { value: { provider: () => new Map() } }, children)
}

vi.mock('@data/hooks/useDataApi', () => ({
  useQuery: useQueryMock,
  useDataChange: useDataChangeMock,
  useInvalidateCache: () => invalidateMock
}))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: skillMocks.request } }))

function stubSkillRoutes() {
  skillMocks.request.mockImplementation((route: string, input: unknown) => {
    switch (route) {
      case 'skill.list_for_agent':
        return listAgentSkillsMock(input)
      case 'skill.list_local':
        return listLocalSkillsMock(input)
      case 'skill.install':
        return installSkillMock(input)
      case 'skill.install_from_zip':
        return installSkillFromZipMock(input)
      case 'skill.install_from_directory':
        return installSkillFromDirectoryMock(input)
      case 'skill.discover_system':
        return discoverSystemSkillsMock(input)
      case 'skill.import_system':
        return importSystemSkillMock(input)
      case 'skill.reconcile':
        // Fired by useReconcileSkillsOnOpen when a skill view mounts; irrelevant to these assertions.
        return Promise.resolve(undefined)
      default:
        throw new Error(`Unexpected skill route: ${route}`)
    }
  })
}

import { toast } from '@renderer/services/toast'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { InstalledSkill, SkillImportOutcome, SystemSkillCandidate } from '@shared/types/skill'

import { SKILL_SEARCH_FAILED_ERROR } from '../../utils/skillSearch'
import {
  useAvailableSkills,
  useInstalledSkills,
  useReconcileSkillsOnOpen,
  useSkillInstall,
  useSkillSearch,
  useSystemSkills
} from '../useSkills'

function createSkill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id: 'skill-1',
    name: 'Skill One',
    description: 'First skill',
    folderName: 'skill-one',
    source: 'builtin',
    sourceUrl: null,
    namespace: null,
    author: null,
    version: null,
    sourceTags: [],
    contentHash: 'hash-1',
    isGlobalEnabled: true,
    isEnabled: false,
    mirrorEnabled: true,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('useInstalledSkills', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    const skills = [
      createSkill(),
      createSkill({ id: 'skill-2', name: 'Skill Two', folderName: 'skill-two', contentHash: 'hash-2' })
    ]

    useQueryMock.mockReturnValue({
      data: skills,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: refetchMock,
      mutate: vi.fn()
    })

    invalidateMock.mockResolvedValue(undefined)
    refetchMock.mockResolvedValue(undefined)
    listAgentSkillsMock.mockResolvedValue(skills)
    listLocalSkillsMock.mockResolvedValue({ success: true, data: [] })

    stubSkillRoutes()
  })

  it('reads agent-scoped skills through skill.list_for_agent and keeps global DataApi disabled', async () => {
    const { result } = renderHook(() => useInstalledSkills('agent-1'), { wrapper: swrWrapper })

    await waitFor(() => expect(result.current.skills).toHaveLength(2))
    expect(skillMocks.request).toHaveBeenCalledWith('skill.list_for_agent', { agentId: 'agent-1' })
    expect(useQueryMock).toHaveBeenCalledWith('/skills', { enabled: false })
  })

  it('reads global library skills through DataApi without calling skill.list_for_agent', () => {
    const { result } = renderHook(() => useInstalledSkills(), { wrapper: swrWrapper })

    expect(result.current.skills).toHaveLength(2)
    expect(useQueryMock).toHaveBeenCalledWith('/skills', { enabled: true })
    expect(skillMocks.request).not.toHaveBeenCalledWith('skill.list_for_agent', expect.anything())
  })

  it('keeps the installed-skills query free of filesystem reconciliation side effects', async () => {
    renderHook(() => useInstalledSkills('agent-1'), { wrapper: swrWrapper })

    await waitFor(() => expect(skillMocks.request).toHaveBeenCalledWith('skill.list_for_agent', { agentId: 'agent-1' }))
    expect(skillMocks.request).not.toHaveBeenCalledWith('skill.reconcile', {})
  })

  it('refetches agent skills after a cross-window data change', async () => {
    renderHook(() => useInstalledSkills('agent-1'), { wrapper: swrWrapper })

    await waitFor(() => expect(listAgentSkillsMock).toHaveBeenCalledTimes(1))
    const listener = useDataChangeMock.mock.calls.at(-1)?.[1]
    listener?.([])

    await waitFor(() => expect(listAgentSkillsMock).toHaveBeenCalledTimes(2))
  })

  it('reconciles the on-disk library when an explicit Skills view opens, then refreshes', async () => {
    renderHook(() => useReconcileSkillsOnOpen(true))

    await waitFor(() => expect(skillMocks.request).toHaveBeenCalledWith('skill.reconcile', {}))
    await waitFor(() => expect(invalidateMock).toHaveBeenCalledWith('/skills'))
  })

  it('reconciles before an explicit Composer skills refresh', async () => {
    const { result } = renderHook(() => useAvailableSkills('agent-1', '/repo'), { wrapper: swrWrapper })
    await waitFor(() => expect(skillMocks.request).toHaveBeenCalledWith('skill.list_for_agent', { agentId: 'agent-1' }))
    expect(skillMocks.request).not.toHaveBeenCalledWith('skill.reconcile', {})
    skillMocks.request.mockClear()

    await act(async () => {
      await result.current.refresh()
    })

    expect(skillMocks.request).toHaveBeenCalledWith('skill.reconcile', {})
    expect(skillMocks.request).toHaveBeenCalledWith('skill.list_for_agent', { agentId: 'agent-1' })
    const reconcileOrder = skillMocks.request.mock.calls.findIndex(([route]) => route === 'skill.reconcile')
    const listOrder = skillMocks.request.mock.calls.findIndex(([route]) => route === 'skill.list_for_agent')
    expect(reconcileOrder).toBeLessThan(listOrder)
  })

  it('keeps installed and workspace skill reads inactive until the Composer tool surface opens', () => {
    renderHook(() => useAvailableSkills('agent-1', '/repo', { enabled: false }), { wrapper: swrWrapper })
    expect(skillMocks.request).not.toHaveBeenCalledWith('skill.list_for_agent', expect.anything())
    expect(skillMocks.request).not.toHaveBeenCalledWith('skill.list_local', { workdir: '/repo' })
  })

  it('keeps cached skills visible during background refresh', () => {
    useQueryMock.mockReturnValue({
      data: [createSkill()],
      isLoading: false,
      isRefreshing: true,
      error: undefined,
      refetch: vi.fn(),
      mutate: vi.fn()
    })

    const { result } = renderHook(() => useInstalledSkills(), { wrapper: swrWrapper })

    expect(result.current.loading).toBe(false)
    expect(result.current.refreshing).toBe(true)
    expect(result.current.skills).toHaveLength(1)
  })

  it('combines enabled installed skills with local workspace skills', async () => {
    listAgentSkillsMock.mockResolvedValue([
      createSkill({ id: 'global-on', name: 'PDF', folderName: 'pdf', isEnabled: true }),
      createSkill({ id: 'global-off', name: 'Docx', folderName: 'docx', isEnabled: false })
    ])
    listLocalSkillsMock.mockResolvedValue({
      success: true,
      data: [{ name: 'repo-skill', filename: 'repo-skill', description: 'Repo skill' }]
    })

    const { result } = renderHook(() => useAvailableSkills('agent-1', '/repo'), { wrapper: swrWrapper })

    await waitFor(() => expect(skillMocks.request).toHaveBeenCalledWith('skill.list_local', { workdir: '/repo' }))
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.skills).toEqual([
      expect.objectContaining({ name: 'PDF', filename: 'pdf' }),
      expect.objectContaining({ name: 'repo-skill', filename: 'repo-skill' })
    ])
  })

  it('reports loading before the first local skill request resolves for a workspace', async () => {
    let resolveLocalSkills!: (value: { success: true; data: [] }) => void
    listLocalSkillsMock.mockReturnValue(
      new Promise((resolve) => {
        resolveLocalSkills = resolve
      })
    )

    const { result } = renderHook(() => useAvailableSkills('agent-1', '/repo'), { wrapper: swrWrapper })

    expect(result.current.loading).toBe(true)
    await act(async () => resolveLocalSkills({ success: true, data: [] }))
    await waitFor(() => expect(result.current.loading).toBe(false))
  })

  it('dedupes local skills already represented by enabled global skills', async () => {
    listAgentSkillsMock.mockResolvedValue([
      createSkill({ id: 'global-pdf', name: 'PDF', folderName: 'pdf', isEnabled: true })
    ])
    listLocalSkillsMock.mockResolvedValue({
      success: true,
      data: [
        { name: 'Local PDF', filename: 'pdf', description: 'Same directory' },
        { name: 'repo-skill', filename: 'repo-skill', description: 'Repo skill' }
      ]
    })

    const { result } = renderHook(() => useAvailableSkills('agent-1', '/repo'), { wrapper: swrWrapper })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.skills.map((skill) => skill.filename)).toEqual(['pdf', 'repo-skill'])
  })
})

describe('useSkillInstall', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    useQueryMock.mockReturnValue({
      data: [],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn(),
      mutate: vi.fn()
    })
    invalidateMock.mockResolvedValue(undefined)
    installSkillMock.mockResolvedValue({ success: true, data: createSkill({ id: 'skill-installed' }) })
    installSkillFromZipMock.mockResolvedValue({ success: true, data: createSkill({ id: 'skill-zip' }) })
    installSkillFromDirectoryMock.mockResolvedValue({ success: true, data: createSkill({ id: 'skill-directory' }) })

    stubSkillRoutes()
  })

  it('installs remote skills through IPC with installSource', async () => {
    const { result } = renderHook(() => useSkillInstall())

    await act(async () => {
      const { skill } = await result.current.install('skills.sh:owner/repo/my-skill')
      expect(skill?.id).toBe('skill-installed')
    })

    expect(skillMocks.request).toHaveBeenCalledWith('skill.install', { installSource: 'skills.sh:owner/repo/my-skill' })
    expect(invalidateMock).toHaveBeenCalledWith('/skills')
  })

  it('tracks multiple remote skill installs independently', async () => {
    const pendingInstalls = new Map<string, (value: { success: true; data: InstalledSkill }) => void>()
    installSkillMock.mockImplementation(
      ({ installSource }: { installSource: string }) =>
        new Promise((resolve) => {
          pendingInstalls.set(installSource, resolve)
        })
    )
    const { result } = renderHook(() => useSkillInstall())

    let firstInstall!: ReturnType<typeof result.current.install>
    let secondInstall!: ReturnType<typeof result.current.install>
    act(() => {
      firstInstall = result.current.install('skills.sh:owner/repo/first')
      secondInstall = result.current.install('skills.sh:owner/repo/second')
    })

    await waitFor(() => {
      expect(result.current.isInstalling('skills.sh:owner/repo/first')).toBe(true)
      expect(result.current.isInstalling('skills.sh:owner/repo/second')).toBe(true)
      expect(result.current.isInstalling()).toBe(true)
    })

    await act(async () => {
      pendingInstalls.get('skills.sh:owner/repo/first')?.({
        success: true,
        data: createSkill({ id: 'skill-first' })
      })
      await firstInstall
    })

    expect(result.current.isInstalling('skills.sh:owner/repo/first')).toBe(false)
    expect(result.current.isInstalling('skills.sh:owner/repo/second')).toBe(true)
    expect(result.current.isInstalling()).toBe(true)

    await act(async () => {
      pendingInstalls.get('skills.sh:owner/repo/second')?.({
        success: true,
        data: createSkill({ id: 'skill-second' })
      })
      await secondInstall
    })

    expect(result.current.isInstalling()).toBe(false)
  })

  it('returns installed skill when DataApi cache invalidation fails after IPC success', async () => {
    invalidateMock.mockRejectedValueOnce(new Error('refresh failed'))
    const { result } = renderHook(() => useSkillInstall())

    let installResult: Awaited<ReturnType<typeof result.current.install>> | undefined
    await act(async () => {
      installResult = await result.current.install('skills.sh:owner/repo/my-skill')
    })

    expect(installResult?.skill?.id).toBe('skill-installed')
    expect(installResult?.error).toBeUndefined()
    expect(skillMocks.request).toHaveBeenCalledWith('skill.install', { installSource: 'skills.sh:owner/repo/my-skill' })
    expect(invalidateMock).toHaveBeenCalledWith('/skills')
  })

  it('installs local ZIP and directory skills through IPC', async () => {
    const { result } = renderHook(() => useSkillInstall())

    await act(async () => {
      await result.current.installFromZip('/tmp/my-skill.zip')
      await result.current.installFromDirectory('/tmp/my-skill')
    })

    expect(skillMocks.request).toHaveBeenCalledWith('skill.install_from_zip', { zipFilePath: '/tmp/my-skill.zip' })
    expect(skillMocks.request).toHaveBeenCalledWith('skill.install_from_directory', { directoryPath: '/tmp/my-skill' })
    expect(invalidateMock).toHaveBeenCalledTimes(2)
    expect(invalidateMock).toHaveBeenCalledWith('/skills')
  })

  it('logs and rethrows local ZIP and directory install failures without duplicate toasts', async () => {
    const { result } = renderHook(() => useSkillInstall())

    installSkillFromZipMock.mockRejectedValueOnce(new Error('zip failed'))
    await act(async () => {
      await expect(result.current.installFromZip('/tmp/bad.zip')).rejects.toThrow('zip failed')
    })
    expect(toast.error).not.toHaveBeenCalled()

    installSkillFromDirectoryMock.mockResolvedValueOnce({ success: false, error: 'directory failed' })
    await act(async () => {
      await expect(result.current.installFromDirectory('/tmp/bad-dir')).rejects.toThrow('directory failed')
    })
    expect(toast.error).not.toHaveBeenCalled()
  })
})

describe('useSystemSkills', () => {
  const candidate: SystemSkillCandidate = {
    id: 'candidate-1',
    name: 'System Skill',
    description: 'Installed by Codex',
    filename: 'system-skill',
    directoryPath: '/home/test/.codex/skills/system-skill',
    placements: [
      {
        sourceId: 'codex',
        sourceName: 'Codex',
        directoryPath: '/home/test/.codex/skills/system-skill'
      }
    ],
    status: 'available'
  }

  beforeEach(() => {
    vi.clearAllMocks()
    invalidateMock.mockResolvedValue(undefined)
    discoverSystemSkillsMock.mockResolvedValue([candidate])
    importSystemSkillMock.mockResolvedValue(
      createSkill({
        id: 'system-skill-id',
        name: candidate.name,
        folderName: candidate.filename,
        source: 'system',
        sourceUrl: 'file:///home/test/.codex/skills/system-skill',
        namespace: 'codex',
        isEnabled: true
      })
    )
    stubSkillRoutes()
  })

  it('discovers system skills without an agent scope', async () => {
    const { result } = renderHook(() => useSystemSkills())

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.skills).toEqual([candidate])
    expect(skillMocks.request).toHaveBeenCalledWith('skill.discover_system', {})
  })

  it('imports a system skill without enabling it for an agent', async () => {
    const { result } = renderHook(() => useSystemSkills())
    await waitFor(() => expect(result.current.skills).toEqual([candidate]))

    await act(async () => {
      const installed = await result.current.importSkill(candidate)
      expect(installed?.id).toBe('system-skill-id')
    })

    expect(skillMocks.request).toHaveBeenCalledWith('skill.import_system', {
      directoryPath: candidate.directoryPath
    })
    expect(invalidateMock).toHaveBeenCalledWith('/skills')
  })

  it('does not re-import an already imported system skill', async () => {
    const registered = { ...candidate, status: 'registered' as const, registeredSkillId: 'system-skill-id' }
    discoverSystemSkillsMock.mockResolvedValue([registered])
    const { result } = renderHook(() => useSystemSkills())
    await waitFor(() => expect(result.current.skills).toEqual([registered]))

    await act(async () => {
      await expect(result.current.importSkill(registered)).resolves.toBeNull()
    })

    expect(importSystemSkillMock).not.toHaveBeenCalled()
  })
})

describe('useSkillSearch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('surfaces an error when every marketplace registry fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'))
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useSkillSearch())

    await act(async () => {
      await result.current.search('react')
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.current.results).toEqual([])
    expect(result.current.searching).toBe(false)
    expect(result.current.error).toBe(SKILL_SEARCH_FAILED_ERROR)
  })
})

// These contracts catch accidental preview writes, stale UI after writes, and swallowed native IPC errors.
describe('useSkillInstall batch import', () => {
  const items = [{ id: 'input-1', kind: 'zip' as const, path: AbsoluteFilePathSchema.parse('/tmp/skill.zip') }]
  beforeEach(() => {
    vi.clearAllMocks()
    invalidateMock.mockResolvedValue(undefined)
  })

  it('previews the exact batch without invalidating either cache', async () => {
    const preview = { revision: 'revision-1', items: [] }
    skillMocks.request.mockResolvedValueOnce(preview)
    const { result } = renderHook(() => useSkillInstall())
    await expect(result.current.previewImport(items, 'skip')).resolves.toEqual(preview)
    expect(skillMocks.request.mock.calls).toEqual([['skill.import.preview', { items, policy: 'skip' }]])
    expect(invalidateMock).not.toHaveBeenCalled()
    expect(catalogMutateMock).not.toHaveBeenCalled()
  })

  it.each(['installed', 'updated'] as const)('refreshes both caches after %s outcomes', async (status) => {
    const outcomes = [{ id: 'input-1', status, skillId: 'skill-1', folderName: 'skill' }]
    skillMocks.request.mockResolvedValueOnce(outcomes)
    const { result } = renderHook(() => useSkillInstall())
    await expect(result.current.applyImport(items, 'update', 'revision-1')).resolves.toEqual(outcomes)
    expect(skillMocks.request.mock.calls).toEqual([
      ['skill.import.apply', { items, policy: 'update', revision: 'revision-1' }]
    ])
    expect(invalidateMock).toHaveBeenCalledWith('/skills')
    const matchesCatalog = catalogMutateMock.mock.calls[0][0]
    expect(matchesCatalog(['skill.list_catalog', {}])).toBe(true)
    expect(matchesCatalog(['other', {}])).toBe(false)
  })

  it.each<SkillImportOutcome[]>([
    [{ id: 'input-1', status: 'skipped' }],
    [{ id: 'input-1', status: 'blocked', code: 'builtin_target', retryable: false }]
  ])('resolves without refreshing when no item was written (%j)', async (outcome) => {
    skillMocks.request.mockResolvedValueOnce([outcome])
    const { result } = renderHook(() => useSkillInstall())
    await expect(result.current.applyImport(items, 'skip', 'revision-1')).resolves.toEqual([outcome])
    expect(invalidateMock).not.toHaveBeenCalled()
    expect(catalogMutateMock).not.toHaveBeenCalled()
  })

  it.each(['previewImport', 'applyImport'] as const)('propagates the underlying error from %s', async (method) => {
    const error = new Error('native IPC error')
    skillMocks.request.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useSkillInstall())
    await expect(
      method === 'previewImport'
        ? result.current.previewImport(items, 'skip')
        : result.current.applyImport(items, 'skip', 'revision-1')
    ).rejects.toBe(error)
    expect(invalidateMock).not.toHaveBeenCalled()
    expect(catalogMutateMock).not.toHaveBeenCalled()
  })
})

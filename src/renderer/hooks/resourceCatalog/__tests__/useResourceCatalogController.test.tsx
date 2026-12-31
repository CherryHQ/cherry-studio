import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RecycleBinFeedback from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type { ResourceItem } from '@renderer/types/resourceCatalog'
import type { UniqueModelId } from '@shared/data/types/model'

import { useResourceCatalogController } from '../useResourceCatalogController'

const archiveSessionsPopupMocks = vi.hoisted(() => ({ show: vi.fn() }))

const controllerMocks = vi.hoisted(() => ({
  createAgent: vi.fn(),
  closeConversationTabs: vi.fn(),
  invalidate: vi.fn(),
  ipcRequest: vi.fn(),
  refetch: vi.fn(),
  resourceLibraryOptions: [] as unknown[],
  resourceLibraryState: {
    allResources: [] as ResourceItem[],
    error: undefined as Error | undefined,
    isLoading: false,
    resources: [] as ResourceItem[]
  },
  showRecycleBinBatchUndo: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useWriteCache: () => vi.fn(),
  useInvalidateCache: () => controllerMocks.invalidate
}))

vi.mock('@renderer/hooks/tab', () => ({
  useCloseConversationTabs: () => controllerMocks.closeConversationTabs
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: controllerMocks.ipcRequest }
}))

vi.mock('@renderer/services/recycleBinFeedback', async (importOriginal) => ({
  ...(await importOriginal<typeof RecycleBinFeedback>()),
  showRecycleBinBatchUndo: controllerMocks.showRecycleBinBatchUndo
}))

vi.mock('../useResourceLibrary', () => ({
  useResourceLibrary: (options: unknown) => {
    controllerMocks.resourceLibraryOptions.push(options)
    return {
      allResources: controllerMocks.resourceLibraryState.allResources,
      error: controllerMocks.resourceLibraryState.error,
      isLoading: controllerMocks.resourceLibraryState.isLoading,
      isRefreshing: false,
      refetch: controllerMocks.refetch,
      resources: controllerMocks.resourceLibraryState.resources
    }
  }
}))

vi.mock('../agentAdapter', () => ({
  useAgentMutations: () => ({
    createAgent: controllerMocks.createAgent
  })
}))

const createValues = {
  agentType: 'claude-code' as const,
  permissionMode: 'auto' as const,
  avatar: 'A',
  description: 'A focused helper',
  knowledgeBaseIds: ['kb-1'],
  modelId: 'provider:model' as UniqueModelId,
  name: 'New resource',
  prompt: 'Stay focused',
  skillIds: ['skill-1']
}

function createSkillResource(id: string, folderName: string, source: string): Extract<ResourceItem, { type: 'skill' }> {
  return {
    id,
    type: 'skill',
    name: folderName,
    description: '',
    avatar: 'S',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    raw: {
      id,
      name: folderName,
      description: null,
      folderName,
      source,
      sourceUrl: null,
      namespace: null,
      author: null,
      version: null,
      sourceTags: [],
      contentHash: 'hash',
      isGlobalEnabled: true,
      mirrorEnabled: true,
      isEnabled: false,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z'
    }
  }
}

describe('useResourceCatalogController', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    archiveSessionsPopupMocks.show.mockImplementation(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    controllerMocks.createAgent.mockResolvedValue({ id: 'agent-created' })
    controllerMocks.invalidate.mockResolvedValue(undefined)
    controllerMocks.ipcRequest.mockImplementation((route: string) => {
      if (route === 'ai.agent.sessions.delete') return Promise.resolve({ deletedIds: ['session-1', 'session-2'] })
      if (route === 'ai.agent.session.restore') return Promise.resolve(undefined)
      return Promise.reject(new Error(`Unexpected IPC route: ${route}`))
    })
    controllerMocks.refetch.mockResolvedValue(undefined)
    controllerMocks.resourceLibraryOptions.length = 0
    controllerMocks.resourceLibraryState.allResources = []
    controllerMocks.resourceLibraryState.error = undefined
    controllerMocks.resourceLibraryState.isLoading = false
    controllerMocks.resourceLibraryState.resources = []
  })

  it('creates an agent, refetches the resource list, and resolves its id for the result page', async () => {
    const { result } = renderHook(() => useResourceCatalogController('agent'))

    act(() => {
      result.current.gridProps.onCreate('agent')
    })

    let createdId: string | undefined
    await act(async () => {
      createdId = await result.current.dialogs.handleSubmitCreateResource(createValues)
    })

    expect(createdId).toBe('agent-created')

    expect(controllerMocks.createAgent).toHaveBeenCalledWith({
      configuration: {
        avatar: createValues.avatar,
        permission_mode: 'auto'
      },
      description: createValues.description,
      instructions: createValues.prompt,
      knowledgeBaseIds: createValues.knowledgeBaseIds,
      model: createValues.modelId,
      name: createValues.name,
      planModel: createValues.modelId,
      skillIds: createValues.skillIds,
      smallModel: createValues.modelId,
      type: 'claude-code'
    })
    expect(controllerMocks.refetch).toHaveBeenCalledOnce()
    // The wizard stays open to show its result page.
    expect(result.current.dialogs.createDialogOpen).toBe(true)
  })

  it('opens and launches a Skill through the shared callbacks', async () => {
    const skill = createSkillResource('skill-1', 'writer', 'local')
    const onOpenSkill = vi.fn()
    const onLaunchSkill = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useResourceCatalogController('skill', { onOpenSkill, onLaunchSkill }))

    act(() => result.current.gridProps.onEdit(skill))
    act(() => result.current.gridProps.onLaunchSkill?.(skill))

    expect(onOpenSkill).toHaveBeenCalledExactlyOnceWith(skill.raw)
    expect(onLaunchSkill).toHaveBeenCalledExactlyOnceWith(skill.raw)
  })

  it('launches only the exact builtin skill-creator from the unfiltered catalog', () => {
    const localImpostor = createSkillResource('local-creator', 'skill-creator', 'local')
    const builtinCreator = createSkillResource('builtin-creator', 'skill-creator', 'builtin')
    controllerMocks.resourceLibraryState.allResources = [localImpostor, builtinCreator]
    controllerMocks.resourceLibraryState.resources = []
    const onLaunchSkill = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useResourceCatalogController('skill', { onLaunchSkill }))

    act(() => result.current.gridProps.onCreateSkillWithAgent?.())

    expect(onLaunchSkill).toHaveBeenCalledExactlyOnceWith(builtinCreator.raw)
  })

  it('does not create a session when the builtin skill-creator is unavailable', () => {
    controllerMocks.resourceLibraryState.allResources = [createSkillResource('local-creator', 'skill-creator', 'local')]
    const onLaunchSkill = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useResourceCatalogController('skill', { onLaunchSkill }))

    act(() => result.current.gridProps.onCreateSkillWithAgent?.())

    expect(onLaunchSkill).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('settings.skills.creatorUnavailable')
  })

  it('confirms before archiving protected Agent sessions without opening the owner confirmation', async () => {
    const protectedAgent = {
      id: 'agent-protected',
      type: 'agent',
      name: 'Cherry Assistant',
      description: '',
      avatar: 'C',
      createdAt: '2026-09-16T00:00:00.000Z',
      updatedAt: '2026-09-16T00:00:00.000Z',
      raw: {
        id: 'agent-protected',
        name: 'Cherry Assistant',
        configuration: { builtin_role: 'assistant' }
      }
    } as unknown as ResourceItem
    const { result } = renderHook(() =>
      useResourceCatalogController('agent', {
        onConfirmArchiveAgentSessions: (agentName, action) => archiveSessionsPopupMocks.show({ agentName, action })
      })
    )

    act(() => {
      result.current.gridProps.onDelete(protectedAgent)
    })

    expect(result.current.dialogs.deleteConfirm).toBeNull()
    expect(archiveSessionsPopupMocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'Cherry Assistant' })
    )
    await waitFor(() =>
      expect(controllerMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.sessions.delete', {
        agentId: 'agent-protected'
      })
    )
    expect(controllerMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-1', 'session-2'])
    expect(controllerMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
      itemCount: 2,
      onUndo: expect.any(Function)
    })

    await expect(controllerMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toEqual({
      restored: ['session-1', 'session-2'],
      failed: []
    })
    expect(controllerMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.session.restore', {
      sessionId: 'session-1'
    })
    expect(controllerMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.session.restore', {
      sessionId: 'session-2'
    })
  })
})

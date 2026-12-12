import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { useCloseConversationTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { restoreRecycleBinItems, showRecycleBinBatchUndo } from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type {
  ResourceCreateValues,
  ResourceEditDialogTarget,
  ResourceItem,
  ResourceType
} from '@renderer/types/resourceCatalog'
import { buildCreateAgentCommand } from '@shared/ai/agentCreateCommand'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { InstalledSkill } from '@shared/data/types/agent'
import { isAgentSessionNotFoundError } from '@shared/ipc/errors/ai'

import { useAgentMutations } from './agentAdapter'
import { useResourceLibrary } from './useResourceLibrary'

type ResourceCatalogControllerType = Extract<ResourceType, 'agent' | 'skill'>

const logger = loggerService.withContext('useResourceCatalogController')

interface ResourceCatalogControllerOptions {
  onConfirmArchiveAgentSessions?: (agentName: string, action: () => Promise<void>) => Promise<boolean>
  onOpenSkill?: (skill: InstalledSkill) => void
  onLaunchSkill?: (skill: InstalledSkill) => Promise<void>
}

export function useResourceCatalogController(
  resourceType: ResourceCatalogControllerType,
  options: ResourceCatalogControllerOptions = {}
) {
  const { t } = useTranslation()
  const { onConfirmArchiveAgentSessions, onLaunchSkill, onOpenSkill } = options
  const [search, setSearch] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState<ResourceItem | null>(null)
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const [creatingResource, setCreatingResource] = useState(false)
  const [skillImportOpen, setSkillImportOpen] = useState(false)
  const [skillMarketplaceOpen, setSkillMarketplaceOpen] = useState(false)
  const [systemSkillOpen, setSystemSkillOpen] = useState(false)
  const deletingProtectedAgentRef = useRef<string | null>(null)

  const invalidate = useInvalidateCache()
  const closeConversationTabs = useCloseConversationTabs()

  const {
    resources,
    allResources,
    isLoading,
    error: resourceError,
    refetch
  } = useResourceLibrary({
    resourceType,
    search,
    sort: 'name'
  })

  const { createAgent } = useAgentMutations()

  const handleOpenResource = useCallback(
    (resource: ResourceItem) => {
      if (resource.type === 'agent') {
        setEditDialogTarget({ kind: 'agent', id: resource.id })
      } else if (resource.type === 'skill') {
        onOpenSkill?.(resource.raw)
      }
    },
    [onOpenSkill]
  )

  const handleLaunchSkill = useCallback(
    (resource: ResourceItem) => {
      if (resource.type === 'skill') void onLaunchSkill?.(resource.raw)
    },
    [onLaunchSkill]
  )

  const handleCreateSkillWithAgent = useCallback(() => {
    const creator = allResources.find(
      (resource) =>
        resource.type === 'skill' && resource.raw.source === 'builtin' && resource.raw.folderName === 'skill-creator'
    )
    if (!creator || creator.type !== 'skill') {
      toast.error(t('settings.skills.creatorUnavailable'))
      return
    }
    void onLaunchSkill?.(creator.raw)
  }, [allResources, onLaunchSkill, t])

  const handleCreate = useCallback((type: ResourceType) => {
    if (type === 'agent') {
      setCreateDialogOpen(true)
    } else if (type === 'skill') {
      setSkillImportOpen(true)
    }
  }, [])

  const handleCreateDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open && creatingResource) return
      setCreateDialogOpen(open)
    },
    [creatingResource]
  )

  const handleSubmitCreateResource = useCallback(
    async (values: ResourceCreateValues): Promise<string> => {
      if (creatingResource) throw new Error(t('library.config.dialogs.create.submit_failed'))

      setCreatingResource(true)
      try {
        const created = await createAgent(buildCreateAgentCommand(values))
        refetch()
        return created.id
      } finally {
        setCreatingResource(false)
      }
    },
    [createAgent, creatingResource, refetch, t]
  )

  const refreshProtectedAgentResources = useCallback(async () => {
    const outcomes = await Promise.allSettled(
      ['/agents', '/agents/*', '/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels'].map((key) =>
        invalidate(key)
      )
    )
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        logger.warn('Failed to refresh protected Agent resources after deleting Sessions', { err: outcome.reason })
      }
    }
  }, [invalidate])

  const restoreSession = useCallback(
    (sessionId: string) => ipcApi.request('ai.agent.session.restore', { sessionId }),
    []
  )

  const handleDeleteProtectedAgentSessions = useCallback(
    async (resource: Extract<ResourceItem, { type: 'agent' }>) => {
      if (deletingProtectedAgentRef.current) return
      deletingProtectedAgentRef.current = resource.id

      try {
        const result = await ipcApi.request('ai.agent.sessions.delete', { agentId: resource.id })
        const deletedSessionIds = [...result.deletedIds]
        await refreshProtectedAgentResources()
        if (deletedSessionIds.length === 0) {
          toast.info(t('recycle_bin.already_moved'))
          return
        }

        closeConversationTabs('agents', deletedSessionIds)
        showRecycleBinBatchUndo({
          itemCount: deletedSessionIds.length,
          onUndo: () =>
            restoreRecycleBinItems({
              ids: deletedSessionIds,
              restore: restoreSession,
              getActive: (sessionId) => dataApiService.get(`/agent-sessions/${sessionId}`),
              isNotFound: isAgentSessionNotFoundError,
              refresh: refreshProtectedAgentResources
            })
        })
      } catch (error) {
        logger.error('Failed to delete protected Agent Sessions from resource catalog', {
          resourceId: resource.id,
          error
        })
        throw error
      } finally {
        deletingProtectedAgentRef.current = null
      }
    },
    [closeConversationTabs, refreshProtectedAgentResources, restoreSession, t]
  )

  const handleDelete = useCallback(
    (resource: ResourceItem) => {
      if (resource.type === 'agent' && isProtectedBuiltinAgentRole(resource.raw.configuration?.builtin_role)) {
        void onConfirmArchiveAgentSessions?.(resource.name, () => handleDeleteProtectedAgentSessions(resource))
        return
      }
      setDeleteConfirm(resource)
    },
    [handleDeleteProtectedAgentSessions, onConfirmArchiveAgentSessions]
  )

  return {
    resourceError,
    refetch,
    gridProps: {
      resources,
      isLoading,
      activeResourceType: resourceType,
      search,
      onSearchChange: setSearch,
      onEdit: handleOpenResource,
      onDelete: handleDelete,
      onCreate: handleCreate,
      onOpenSkillMarketplace: () => setSkillMarketplaceOpen(true),
      onOpenSystemSkills: () => setSystemSkillOpen(true),
      onCreateSkillWithAgent: onLaunchSkill ? handleCreateSkillWithAgent : undefined,
      onLaunchSkill: onLaunchSkill ? handleLaunchSkill : undefined
    },
    dialogs: {
      createDialogOpen,
      creatingResource,
      deleteConfirm,
      editDialogTarget,
      skillImportOpen,
      skillMarketplaceOpen,
      systemSkillOpen,
      setDeleteConfirm,
      setEditDialogTarget,
      setSkillImportOpen,
      setSkillMarketplaceOpen,
      setSystemSkillOpen,
      handleCreateDialogOpenChange,
      handleSubmitCreateResource
    }
  }
}

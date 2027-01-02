import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import type { ResourceListGroup } from '@renderer/components/chat/resourceList/base'
import { useMutation } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { SessionListItem, SessionWorkdirDisplayMaps } from '@renderer/utils/chat/sessionListHelpers'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { findLatestActive } from '@renderer/utils/resourceEntity'
import type { AgentWorkspaceEntity, UpdateAgentWorkspaceDto } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('AgentSessions')

interface UseWorkdirGroupHandlersOptions {
  activeSessionId: string | null
  refetchWorkspaces: () => Promise<unknown>
  reload: () => Promise<unknown>
  sessionItems: readonly SessionListItem[]
  setActiveSessionId: (id: string | null) => void
  workdirDisplay: SessionWorkdirDisplayMaps
  workspaces: readonly AgentWorkspaceEntity[]
}

export function useWorkdirGroupHandlers({
  activeSessionId,
  refetchWorkspaces,
  reload,
  sessionItems,
  setActiveSessionId,
  workdirDisplay,
  workspaces
}: UseWorkdirGroupHandlersOptions) {
  const { t } = useTranslation()
  const [deletingWorkspace, setDeletingWorkspace] = useState<AgentWorkspaceEntity | null>(null)
  const [editingWorkspaceGroup, setEditingWorkspaceGroup] = useState<{
    workspaceId: string
    name: string
    icon: string | null
    path: string
  } | null>(null)
  const { trigger: updateWorkspace, isLoading: isUpdatingWorkspace } = useMutation(
    'PATCH',
    '/agent-workspaces/:workspaceId',
    {
      refresh: ['/agent-workspaces', '/agent-sessions']
    }
  )

  const handleDeleteWorkdirGroup = useCallback(
    (group: ResourceListGroup) => {
      const workspaceId = workdirDisplay.workspaceIdByGroupId.get(group.id)
      const workspace = workspaces.find((row) => row.id === workspaceId)
      if (workspace && !deletingWorkspace) setDeletingWorkspace(workspace)
    },
    [deletingWorkspace, workdirDisplay, workspaces]
  )

  const handleWorkspaceDeleted = useCallback(
    async (_workspaceId: string, deletedIds: readonly string[]) => {
      const affected = new Set(deletedIds)
      if (activeSessionId && affected.has(activeSessionId)) {
        const remaining = findLatestActive(sessionItems.filter((session) => !affected.has(session.id)))
        setActiveSessionId(remaining?.id ?? null)
      }
      await Promise.all([reload(), refetchWorkspaces()])
    },
    [activeSessionId, refetchWorkspaces, reload, sessionItems, setActiveSessionId]
  )

  const handleStartEditWorkdirGroup = useCallback(
    (group: ResourceListGroup) => {
      const workspaceId = workdirDisplay.workspaceIdByGroupId.get(group.id)
      if (!workspaceId) return

      setEditingWorkspaceGroup({
        workspaceId,
        name: workdirDisplay.labelByGroupId.get(group.id) ?? group.label,
        icon: workdirDisplay.iconByGroupId.get(group.id) ?? null,
        path: workdirDisplay.pathByGroupId.get(group.id) ?? ''
      })
    },
    [workdirDisplay]
  )

  const handleUpdateWorkdirGroup = useCallback(
    async (patch: UpdateAgentWorkspaceDto): Promise<boolean> => {
      const target = editingWorkspaceGroup
      if (!target) return false

      const body: UpdateAgentWorkspaceDto = {}
      if (patch.name !== undefined) {
        const trimmedName = patch.name.trim()
        if (!trimmedName) return false
        if (trimmedName !== target.name.trim()) body.name = trimmedName
      }
      if (patch.icon !== undefined && patch.icon !== target.icon) {
        body.icon = patch.icon
      }

      if (body.name === undefined && body.icon === undefined) return true

      try {
        await updateWorkspace({
          body,
          params: { workspaceId: target.workspaceId }
        })
        toast.success(t('common.saved'))
        return true
      } catch (err) {
        logger.error('Failed to update workspace group settings', { err, workspaceId: target.workspaceId })
        toast.error(formatErrorMessageWithPrefix(err, t('agent.session.workdir.rename.error.failed')))
        return false
      }
    },
    [editingWorkspaceGroup, t, updateWorkspace]
  )

  const handleOpenWorkdirGroup = useCallback(
    async (workdirPath: string) => {
      try {
        await ipcApi.request('system.shell.open_path', workdirPath)
      } catch (err) {
        toast.error(formatErrorMessageWithPrefix(err, t('files.error.open_path', { path: workdirPath })))
      }
    },
    [t]
  )

  return {
    deletingWorkspace,
    handleWorkspaceDeleted,
    setDeletingWorkspace,
    editingWorkspaceGroup,
    handleDeleteWorkdirGroup,
    handleOpenWorkdirGroup,
    handleStartEditWorkdirGroup,
    handleUpdateWorkdirGroup,
    isUpdatingWorkspace,
    setEditingWorkspaceGroup
  }
}

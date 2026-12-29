import type { TFunction } from 'i18next'

import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

export async function ensureSessionSystemWorkspaceBeforeOpen({
  sessionId,
  workspaceType,
  t
}: {
  sessionId?: string
  workspaceType?: AgentWorkspaceType
  t: TFunction
}): Promise<boolean> {
  if (workspaceType !== 'system' || !sessionId) return true
  try {
    await ipcApi.request('ai.agent.session.workspace.ensure', { sessionId })
    return true
  } catch {
    toast.error(t('agent.session.workspace_open.prepare_failed'))
    return false
  }
}

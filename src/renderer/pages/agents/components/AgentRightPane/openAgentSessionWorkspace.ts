import type { TFunction } from 'i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { externalOpenTargetService } from '@renderer/services/externalOpenTargetService'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix, getErrorMessage } from '@renderer/utils/error'
import { isAgentSessionNotFoundError, isAgentSessionWorkspaceUnavailableError } from '@shared/ipc/errors/ai'
import type { ExternalOpenTarget } from '@shared/types/externalApp'

const logger = loggerService.withContext('AgentSessionWorkspaceOpen')

export async function openAgentSessionWorkspace({
  sessionId,
  target,
  fallbackPath,
  t
}: {
  sessionId: string
  target: ExternalOpenTarget
  fallbackPath?: string
  t: TFunction
}): Promise<void> {
  try {
    await ipcApi.request('ai.agent.session.workspace.open', { sessionId, targetId: target.id })
    externalOpenTargetService.rememberPreference(fallbackPath ?? '', 'directory', target.id)
  } catch (error) {
    logger.warn('Failed to open agent session workspace', { sessionId, targetId: target.id, error })
    if (isAgentSessionWorkspaceUnavailableError(error)) {
      toast.error(t('agent.session.workspace_open.prepare_failed'))
      return
    }
    if (isAgentSessionNotFoundError(error)) {
      toast.error(t('agent.session.workspace_open.session_not_found'))
      return
    }
    if (fallbackPath) {
      const prefix = t('files.error.open_path', { path: fallbackPath })
      toast.error(formatErrorMessageWithPrefix(error, prefix, { preservePrefix: true }))
      return
    }
    toast.error(getErrorMessage(error))
  }
}

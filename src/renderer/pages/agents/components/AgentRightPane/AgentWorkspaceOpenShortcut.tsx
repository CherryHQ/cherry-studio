import { useTranslation } from 'react-i18next'

import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { usePreferredExternalOpenTarget } from '@renderer/hooks/useExternalOpenTargets'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

import { ensureSessionSystemWorkspaceBeforeOpen } from './ensureSessionWorkspaceBeforeOpen'

export function AgentWorkspaceOpenShortcut({
  workspacePath,
  sessionId,
  workspaceType
}: {
  workspacePath: string
  sessionId?: string
  workspaceType?: AgentWorkspaceType
}) {
  const { t } = useTranslation()
  const isActiveTab = useIsActiveTab()
  const { selectedTarget, openTarget } = usePreferredExternalOpenTarget(workspacePath, 'directory')

  useCommandHandler(
    'agent.workspace.open',
    async () => {
      if (!selectedTarget) return
      if (!(await ensureSessionSystemWorkspaceBeforeOpen({ sessionId, workspaceType, t }))) return
      try {
        await openTarget(selectedTarget)
      } catch (error) {
        const prefix = t('files.error.open_path', { path: workspacePath })
        toast.error(formatErrorMessageWithPrefix(error, prefix, { preservePrefix: true }))
      }
    },
    { enabled: isActiveTab && !!selectedTarget }
  )

  return null
}

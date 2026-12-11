import { useTranslation } from 'react-i18next'

import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { usePreferredExternalOpenTarget } from '@renderer/hooks/useExternalOpenTargets'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'

import { WorkspaceFilePicker } from './WorkspaceFilePicker'

export function AgentWorkspaceOpenShortcut({
  workspacePath,
  onOpenFile
}: {
  workspacePath: string
  onOpenFile?: (relativePath: string) => void
}) {
  const { t } = useTranslation()
  const isActiveTab = useIsActiveTab()
  const { selectedTarget, openTarget } = usePreferredExternalOpenTarget(workspacePath, 'directory')

  useCommandHandler(
    'agent.workspace.open',
    async () => {
      if (!selectedTarget) return
      try {
        await openTarget(selectedTarget)
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('files.error.open_path', { path: workspacePath })))
      }
    },
    { enabled: isActiveTab && !!selectedTarget }
  )

  return isActiveTab && onOpenFile ? (
    <WorkspaceFilePicker key={workspacePath} workspacePath={workspacePath} onOpenFile={onOpenFile} />
  ) : null
}

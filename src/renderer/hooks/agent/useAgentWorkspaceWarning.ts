import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

const logger = loggerService.withContext('useAgentWorkspaceWarning')

/**
 * Returns a blocking workspace error when the selected directory is missing or
 * inaccessible. Advisory notices (such as broad roots like `/` or `$HOME`) are
 * handled separately so they never block sending messages.
 */
export function useAgentWorkspaceWarning(workspacePath: string | undefined, enabled = true) {
  const { t } = useTranslation()
  const [warning, setWarning] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!enabled) return
    if (!workspacePath) {
      setWarning(undefined)
      return
    }

    let cancelled = false
    void (async () => {
      try {
        const meta = await ipcApi.request(
          'file.get_metadata',
          createFilePathHandle(AbsoluteFilePathSchema.parse(workspacePath))
        )
        if (!cancelled) {
          setWarning(
            meta?.kind !== 'directory'
              ? t('agent.session.workspace_status.inaccessible', { path: workspacePath })
              : undefined
          )
        }
      } catch (error) {
        logger.warn('Failed to check agent workspace path status', error as Error)
        if (!cancelled) setWarning(undefined)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [enabled, t, workspacePath])

  return warning
}

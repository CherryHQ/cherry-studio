import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { getInlineFilePathHomePath } from '@renderer/utils/filePath'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle, isBroadWorkspaceRootPath } from '@shared/utils/file'

const logger = loggerService.withContext('useAgentWorkspaceWarning')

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
        if (cancelled) return
        if (meta?.kind !== 'directory') {
          setWarning(t('agent.session.workspace_status.inaccessible', { path: workspacePath }))
          return
        }
        setWarning(
          isBroadWorkspaceRootPath(workspacePath, getInlineFilePathHomePath())
            ? t('agent.session.workspace_status.broad_root', { path: workspacePath })
            : undefined
        )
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

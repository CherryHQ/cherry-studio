import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { isMac, isWin } from '@renderer/utils/platform'
import type { TerminalConfig } from '@shared/types/codeCli'

const logger = loggerService.withContext('useAvailableTerminals')

/**
 * Available terminal apps (macOS/Windows only). Loaded once on mount; returns
 * an empty list on Linux or on fetch failure.
 */
export function useAvailableTerminals(enabled = true): TerminalConfig[] {
  const [terminals, setTerminals] = useState<TerminalConfig[]>([])

  useEffect(() => {
    if (!enabled || (!isMac && !isWin)) return
    let cancelled = false
    ipcApi
      .request('code_cli.get_available_terminals')
      .then((result) => {
        if (!cancelled) setTerminals(result)
      })
      .catch((error) => {
        logger.error('Failed to load available terminals:', error as Error)

        if (!cancelled) setTerminals([])
      })

    return () => {
      cancelled = true
    }
  }, [enabled])

  return terminals
}

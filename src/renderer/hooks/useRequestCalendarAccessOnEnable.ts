import { useCallback } from 'react'
import { useSWRConfig } from 'swr'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isAppleCalendarMcpServer } from '@shared/utils/mcp'

const logger = loggerService.withContext('useRequestCalendarAccessOnEnable')

/** SWR key the calendar access row reads; also the route it calls. */
export const CALENDAR_ACCESS_KEY = 'system.mac.calendar_access_status'

/**
 * Before Apple Calendar is enabled, prompts for calendar access while it is undetermined.
 * The server is enabled whatever the answer, so callers await this and then carry on.
 */
export function useRequestCalendarAccessOnEnable() {
  const { mutate } = useSWRConfig()

  return useCallback(
    async (server: Pick<McpServer, 'installSource' | 'name'>) => {
      if (!isAppleCalendarMcpServer(server)) return
      try {
        if ((await ipcApi.request(CALENDAR_ACCESS_KEY)) !== 'not-determined') return
        await mutate(CALENDAR_ACCESS_KEY, ipcApi.request('system.mac.request_calendar_access'), { revalidate: false })
      } catch (error) {
        logger.warn('Calendar access request before enabling failed', error as Error)
      }
    },
    [mutate]
  )
}

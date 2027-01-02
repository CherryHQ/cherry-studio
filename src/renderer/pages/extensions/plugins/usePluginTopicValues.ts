import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { useSWRConfig } from 'swr'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import type { OutputFor } from '@shared/ipc/types'

const ROUTE = 'plugin.surface.topics'
const EVENT_DELAY_MS = 250
const NO_VALUES: OutputFor<typeof ROUTE> = {}

/** Current values by topic ID. Without a running plugin or a successful read, a topic shows only its name. */
export function usePluginTopicValues(pluginId: string, generation: number) {
  const { i18n } = useTranslation()
  const locale = i18n.language || 'en-us'
  const account = useSyncExternalStore(uiPluginRegistry.subscribe, () => uiPluginRegistry.getAccountEpoch(pluginId))
  const { data, error } = useSWR(
    generation > 0 ? [ROUTE, pluginId, generation, locale, account] : null,
    () => ipcApi.request(ROUTE, { pluginId, generation, locale }),
    { shouldRetryOnError: false, revalidateOnFocus: false, revalidateOnReconnect: false }
  )
  return error || !data ? NO_VALUES : data
}

/** Reads the shown values again after a saved setting or an event from the plugin. */
export function usePluginTopicUpdates(pluginId: string, settingsRevision: number) {
  const { mutate } = useSWRConfig()
  const timer = useRef<number | undefined>(undefined)
  const matches = useCallback(
    (key: unknown) => Array.isArray(key) && key[0] === ROUTE && key[1] === pluginId,
    [pluginId]
  )

  const previous = useRef(settingsRevision)
  useEffect(() => {
    if (previous.current !== settingsRevision) void mutate(matches)
    previous.current = settingsRevision
  }, [settingsRevision, mutate, matches])

  // A plugin can send many events in a row, so one read covers a burst.
  useIpcOn('plugin.event', (event) => {
    if (event.pluginId !== pluginId || timer.current !== undefined) return
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      void mutate(matches)
    }, EVENT_DELAY_MS)
  })
  useEffect(
    () => () => {
      window.clearTimeout(timer.current)
      timer.current = undefined
    },
    []
  )
}

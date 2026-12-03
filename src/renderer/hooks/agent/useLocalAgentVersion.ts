import { useEffect, useState } from 'react'

import { useCache, useSharedCacheValue } from '@data/hooks/useCache'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { loggerService } from '@renderer/services/LoggerService'

const logger = loggerService.withContext('useLocalAgentVersion')

export function useLocalAgentVersion(presetId: string | undefined, path: string | undefined) {
  const [revision, setRevision] = useState(0)
  const [versions, setVersions] = useCache('local_agent.versions')
  const online = useSharedCacheValue('network.online') ?? true
  useIpcOn('binary.availability_changed', () => setRevision((value) => value + 1))
  useEffect(() => {
    if (!presetId || !path) return
    let active = true
    const refresh = async () => {
      try {
        const current = await ipcApi.request('ai.local_agents.version', { presetId, latest: false })
        if (!active) return
        setVersions((previous) => ({
          ...previous,
          [presetId]:
            previous[presetId]?.path === path && previous[presetId]?.current === current.current
              ? previous[presetId]
              : { path, ...current }
        }))
        if (!online) return
        const latest = await ipcApi.request('ai.local_agents.version', { presetId, latest: true })
        if (active) setVersions((previous) => ({ ...previous, [presetId]: { path, ...latest } }))
      } catch (error) {
        logger.debug('Agent version lookup unavailable', { presetId, error })
        if (active)
          setVersions((previous) => {
            const existing = previous[presetId]
            if (existing?.path !== path || existing.canUpgrade || existing.latest === undefined) return previous
            const current = { ...existing }
            delete current.latest
            return { ...previous, [presetId]: current }
          })
      }
    }
    void refresh()
    return () => {
      active = false
    }
  }, [presetId, path, revision, setVersions, online])
  const result = presetId ? versions[presetId] : undefined
  if (!path || result?.path !== path) return undefined
  return !online && !result.canUpgrade ? { ...result, latest: undefined } : result
}

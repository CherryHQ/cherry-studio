import { useCallback } from 'react'
import useSWR, { useSWRConfig } from 'swr'

import { useSharedCacheValue } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY } from '@shared/data/presets/localModel'

const logger = loggerService.withContext('useLocalModelCatalog')
const runtimeKey = 'local_model.get_runtime_info'

export function useLocalModelCatalog() {
  const revision = useSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0
  const { mutate } = useSWRConfig()
  const {
    data,
    error,
    isLoading,
    mutate: reload
  } = useSWR(['local_model.list', revision], () => ipcApi.request('local_model.list'), {
    keepPreviousData: true,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false
  })
  const refreshInstallation = useCallback(() => {
    void reload()
    void mutate(runtimeKey)
  }, [reload, mutate])
  return { data, error, isLoading, reload, refreshInstallation }
}

export function useLocalRuntimeInfo() {
  return useSWR(runtimeKey, () => ipcApi.request(runtimeKey), {
    refreshInterval: 2500,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    onError: (error) => logger.warn('Failed to read local runtimes', error)
  })
}

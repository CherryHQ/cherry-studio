import { useCallback, useEffect } from 'react'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { LOCAL_MODEL_STATUS_CACHE_KEY, type LocalModelBundleId } from '@shared/data/presets/localModel'

export function removeLocalModel(id: LocalModelBundleId) {
  return ipcApi.request('local_model.remove', { id })
}

export function useLocalModel(id: LocalModelBundleId) {
  useEffect(() => {
    void ipcApi.request('local_model.get_status', { id }).catch(() => {})
  }, [id])

  return useLocalModelSnapshot(id)
}

/** The catalog refreshes every bundle, including rows hidden by filters. */
export function useLocalModelSnapshot(id: LocalModelBundleId) {
  const snapshot = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) => snapshots?.[id])
  const download = useCallback(async () => {
    const result = await ipcApi.request('local_model.download', { id })
    return result.result === 'ready'
  }, [id])

  const cancel = useCallback(() => ipcApi.request('local_model.cancel', { id }), [id])

  const remove = useCallback(() => removeLocalModel(id), [id])

  const importRuntime = useCallback(
    (sourcePath: string) => ipcApi.request('local_model.import_runtime', { id, sourcePath }),
    [id]
  )

  return {
    status: snapshot?.status ?? 'not_downloaded',
    errorCode: snapshot?.errorCode ?? null,
    errorDetail: snapshot?.errorDetail ?? null,
    hintCode: snapshot?.hintCode ?? null,
    isStatusResolved: snapshot !== undefined,
    percent: snapshot?.percent ?? 0,
    remainingDownloadBytes: snapshot?.remainingDownloadBytes,
    downloadPlan: snapshot?.downloadPlan,
    missingAccelerator: snapshot?.missingAccelerator,
    runtimePercent: snapshot?.runtimePercent,
    keptBytes: snapshot?.keptBytes,
    stage: snapshot?.stage,
    source: snapshot?.source,
    bytesPerSecond: snapshot?.bytesPerSecond,
    etaSeconds: snapshot?.etaSeconds,
    download,
    cancel,
    remove,
    importRuntime
  }
}

import { sumBy } from 'es-toolkit'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { useLocalModelCatalog } from '@renderer/hooks/useLocalModelCatalog'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'
import { LOCAL_MODEL_STATUS_CACHE_KEY, type LocalModelBundleId } from '@shared/data/presets/localModel'

const logger = loggerService.withContext('LiveInterpreterSettings')

/** Installs whatever the chosen models still lack. The downloads belong to the main process and outlive the page. */
export function useModelInstallation(models: readonly InterpretationModelChoice[]) {
  const ids = models.filter(({ selected }) => selected).map(({ bundleId }) => bundleId)
  const { data: catalog, reload } = useLocalModelCatalog()
  const statuses = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([all]) => ids.map((id) => all?.[id]))

  const installs = ids.map((id, index) => ({ id, snapshot: statuses[index] }))
  const missing = installs.filter(({ snapshot }) => snapshot && ['not_downloaded', 'error'].includes(snapshot.status))
  const downloading = installs.filter(({ snapshot }) => snapshot?.status === 'downloading')
  const bytesIn = (list: typeof catalog) =>
    sumBy(missing, ({ id, snapshot }) => {
      // A model that runs in Cherry's chat runtime counts what is missing of that too.
      if (snapshot?.remainingDownloadBytes !== undefined) return snapshot.remainingDownloadBytes
      const size = list?.models.find((model) => model.id === id)?.weightBytes ?? 0
      return Math.max(0, size - (snapshot?.keptBytes ?? 0))
    })
  const lacksSpace = (list: typeof catalog) => {
    const free = list?.host.diskFreeBytes
    return free !== undefined && bytesIn(list) > free
  }

  return {
    missing: missing.length > 0,
    /** One of the missing models was tried and did not arrive. */
    failed: missing.some(({ snapshot }) => snapshot?.status === 'error'),
    downloading: downloading.length > 0,
    /** Still to load. Zero while the sizes are unknown. */
    bytes: bytesIn(catalog),
    /** Present when the models do not fit on the disk. */
    freeBytes: lacksSpace(catalog) ? catalog?.host.diskFreeBytes : undefined,
    install: async () => {
      // Someone may have made room since the page was opened.
      const latest = await reload().catch(() => undefined)
      if (lacksSpace(latest ?? catalog)) return
      for (const { id } of missing) request('local_model.download', id)
    },
    cancel: () => {
      for (const { id } of downloading) request('local_model.cancel', id)
    }
  }
}

/** What went wrong is in the status of the model, which the page shows. */
function request(route: 'local_model.download' | 'local_model.cancel', id: LocalModelBundleId) {
  ipcApi.request(route, { id }).catch((error: unknown) => logger.warn(`${route} failed`, { id, error }))
}

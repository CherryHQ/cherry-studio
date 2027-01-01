import useSWR from 'swr'

import { ipcApi } from '@renderer/ipc'

export function useLocalModelResidency() {
  return useSWR('local_model.get_loaded_models', () => ipcApi.request('local_model.get_loaded_models'), {
    refreshInterval: 1500,
    dedupingInterval: 1000,
    refreshWhenOffline: true,
    revalidateOnReconnect: false
  })
}

import { useSyncExternalStore } from 'react'

import { appEditionService } from '@renderer/services/AppEditionService'
import type { AppEdition } from '@shared/types/appEdition'

export function useAppEdition(): AppEdition {
  return useSyncExternalStore(appEditionService.subscribe, appEditionService.getEdition)
}

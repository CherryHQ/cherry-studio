import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isGatewayRoutableModel } from '@shared/utils/model'
import { isExternalCliProvider } from '@shared/utils/provider'

/** Shared by the Pi and Durable model pickers, child catalog and gateway binding. */
export function isPiCompatibleModel(provider: Provider, model: Model): boolean {
  return !isExternalCliProvider(provider) && isGatewayRoutableModel(model)
}

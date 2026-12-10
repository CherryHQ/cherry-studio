import type { ImageGenerationTransport } from '@cherrystudio/model-runtime/image'
import {
  buildDashScopeTransport as buildPortableDashScopeTransport,
  createDashScopeProvider as createPortableDashScopeProvider,
  DASHSCOPE_PROVIDER_NAME,
  type DashScopeProvider,
  type DashScopeProviderSettings
} from '@cherrystudio/model-runtime/providers'

import { createDashScopeTransport } from './dashscopeTransport'

export { DASHSCOPE_PROVIDER_NAME, type DashScopeProvider, type DashScopeProviderSettings }

export function buildDashScopeTransport(settings: DashScopeProviderSettings): ImageGenerationTransport {
  return buildPortableDashScopeTransport({
    ...settings,
    createTransport: settings.createTransport ?? createDashScopeTransport
  })
}

export function createDashScopeProvider(settings: DashScopeProviderSettings = {}): DashScopeProvider {
  return createPortableDashScopeProvider({
    ...settings,
    createTransport: settings.createTransport ?? createDashScopeTransport
  })
}

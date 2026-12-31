import {
  type AihubmixFluxTransport,
  type AihubmixFluxTransportSettings,
  createAihubmixFluxTransport as createPortableAihubmixFluxTransport
} from '@cherrystudio/model-runtime/providers'
import { t } from '@main/i18n'

export type { AihubmixFluxTransport, AihubmixFluxTransportSettings }

export function createAihubmixFluxTransport(settings: AihubmixFluxTransportSettings): AihubmixFluxTransport {
  return createPortableAihubmixFluxTransport({
    ...settings,
    fallbackErrorMessage: settings.fallbackErrorMessage ?? t('paintings.generate_failed')
  })
}

import type { TFunction } from 'i18next'

import { getProviderDisplayName } from '@renderer/utils/naming'
import type { InterpretationEngineIdentity } from '@shared/ai/interpretation'

export type CloudEngine = Extract<InterpretationEngineIdentity, { kind: 'cloud' }>

/** Who receives the text, unless it stays here or goes to the same service as the audio. */
function textReceiver({ providerId, translator }: CloudEngine): string | undefined {
  if (!translator || translator.local || translator.providerId === providerId) return undefined
  return getProviderDisplayName({ id: translator.providerId, name: translator.provider })
}

/** Everyone who receives something. The receiver of the audio comes first. */
export function receiverNames(engine: CloudEngine): readonly string[] {
  const text = textReceiver(engine)
  return text === undefined ? [engine.service] : [engine.service, text]
}

/** Says who receives the audio, and the text if another model translates it. */
export function receiversText(engine: CloudEngine, t: TFunction): string {
  const { service, translator } = engine
  const text = textReceiver(engine)
  if (!translator) return t('interpretation.caption.audio.cloud', { service })
  if (translator.local) return t('interpretation.caption.audio.cloud_text_local', { service })
  if (text === undefined) return t('interpretation.caption.audio.cloud_both', { service })
  return t('interpretation.caption.audio.cloud_text', { service, translator: text })
}

import { application } from '@application'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import type { MinutesReceiver } from '@shared/ai/interpretationMinutes'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { type Model, parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isNonChatModel } from '@shared/utils/model'
import { isOllamaProvider } from '@shared/utils/provider'

import { MinutesRefusedError } from './MinutesRefusedError'

export interface ResolvedReceiver {
  readonly receiver: MinutesReceiver
  readonly provider: Provider
  readonly model: Model
  /** What a person agrees to: this service at this address, with any of its models. Absent for `local`. */
  readonly consent?: string
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/
/** Ollama runs these on its own servers, although the request goes to this computer. */
const OLLAMA_CLOUD_MODEL = /[:-]cloud$/i

export const isLmStudioProvider = ({ id, presetProviderId }: Provider) =>
  id === 'lmstudio' || presetProviderId === 'lmstudio'

const parseAddress = (baseUrl: string | undefined) => (baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : undefined)

/** Any other program on a loopback address may pass the text on, so it counts as a service. */
function staysHere(provider: Provider, model: Model, address: URL | undefined): boolean {
  if (provider.id === LOCAL_LLM_PROVIDER_ID) return true
  if (!address || !LOOPBACK.test(address.hostname)) return false
  if (isOllamaProvider(provider))
    return !OLLAMA_CLOUD_MODEL.test(model.apiModelId ?? parseUniqueModelId(model.id).modelId)
  return isLmStudioProvider(provider)
}

function chosenModel(): { provider: Provider; model: Model } {
  const preferences = application.get('PreferenceService')
  const chosen = UniqueModelIdSchema.safeParse(
    preferences.get('feature.interpretation.minutes.model_id') ?? preferences.get('chat.default_model_id')
  )
  if (!chosen.success) throw new MinutesRefusedError('model_required')
  const { providerId, modelId } = parseUniqueModelId(chosen.data)
  try {
    return { provider: providerService.getByProviderId(providerId), model: modelService.getByKey(providerId, modelId) }
  } catch {
    // The model or its service was removed after it had been chosen.
    throw new MinutesRefusedError('model_required')
  }
}

/** Who would get the text now. Throws a `MinutesRefusedError` if no model can write minutes. */
export function resolveReceiver(): ResolvedReceiver {
  const { provider, model } = chosenModel()
  if (!provider.isEnabled || !model.isEnabled) throw new MinutesRefusedError('model_disabled')
  if (isNonChatModel(model)) throw new MinutesRefusedError('model_cannot_chat')

  const address = parseAddress(resolveEffectiveEndpoint(provider, model).baseUrl)
  // Without a user name, a password or a query, which can hold a key.
  const target = address ? `${address.origin}${address.pathname.replace(/\/$/, '')}` : ''
  const local = staysHere(provider, model, address)
  const consent = local ? undefined : `${provider.id}@${target}`
  const confirmed = application.get('PreferenceService').get('feature.interpretation.minutes.confirmed_receivers')
  return {
    provider,
    model,
    consent,
    receiver: {
      id: JSON.stringify([model.id, target]),
      modelName: model.name,
      serviceName: provider.name,
      ...(address && { address: address.host }),
      place: local ? 'local' : 'service',
      confirmed: consent === undefined || confirmed.includes(consent)
    }
  }
}

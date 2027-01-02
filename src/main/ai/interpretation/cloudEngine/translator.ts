import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { modelRouterRegistry } from '@main/ai/routing'
import { classifyStreamFailure } from '@main/ai/runtime/classifyStreamFailure'
import { translateService } from '@main/services/translate/translateService'
import type { InterpretationTranslator } from '@shared/ai/interpretation'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isQwenMTModel } from '@shared/utils/model'

const logger = loggerService.withContext('InterpretationTranslator')

const TIMEOUT_MS = 15_000
/** A longer answer is an explanation or a loop, not a translation. */
const LONGEST = { factor: 12, extra: 200 }

/**
 * `refused` needs somebody to change something, `passing` may work in a moment, and `unsuitable` concerns this text
 * alone.
 */
export type TranslationFailure = 'refused' | 'passing' | 'unsuitable'

/** Carries the kind only: what a provider writes in an error may repeat the text. */
export class TranslationFailedError extends Error {
  constructor(readonly failure: TranslationFailure) {
    super(failure)
    this.name = 'TranslationFailedError'
  }
}

export interface Translator {
  readonly info: InterpretationTranslator
  /** One request, without another attempt. `target` is a BCP 47 tag. Rejects with a `TranslationFailedError`. */
  translate(text: string, target: string, signal: AbortSignal): Promise<string>
}

/** The model that translates in Cherry right now. It stays the same for as long as somebody keeps it. */
export function findTranslator({ preview = false }: { preview?: boolean } = {}): Translator | undefined {
  const translator = translateService.resolveTranslator()
  if (!translator) return undefined
  const { uniqueModelId, model, provider, reasoningEffort, callOverrides, promptFor } = translator
  // A router would pass the text on to a model that nobody named. Qwen-MT is not told the language to translate into.
  if (modelRouterRegistry.get(uniqueModelId) || isQwenMTModel(model)) return undefined
  const usesApiKeys =
    provider.id !== LOCAL_LLM_PROVIDER_ID && (provider.authType === 'api-key' || provider.authType === 'api-key-aws')
  // An empty override keeps an anonymous request anonymous after keys are added.
  const apiKeyOverride = !preview && usesApiKeys ? providerService.resolveApiKey(provider.id).value : undefined
  return {
    info: { model: model.name, provider: provider.name, providerId: provider.id, local: staysHere(provider, model) },
    async translate(text, target, signal) {
      try {
        const answer = await application.get('AiService').generateText({
          uniqueModelId,
          resolvedModel: { provider, model },
          ...(apiKeyOverride !== undefined && { apiKeyOverride }),
          utilityTask: true,
          conversation: { id: `interpretation:${randomUUID()}`, singleShot: true },
          prompt: promptFor(text, languageName(target)),
          reasoningEffort,
          callOverrides,
          disableTools: true,
          // Chat retry and fallback policies do not apply to interpretation.
          requestOptions: { maxRetries: 0, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) }
        })
        const translation = answer.text.trim()
        if (translation && translation.length <= text.length * LONGEST.factor + LONGEST.extra) return translation
      } catch (error) {
        const failure = kindOf(error)
        logger.warn('Translation failed', { uniqueModelId, failure, reason: classifyStreamFailure(error).reason })
        throw new TranslationFailedError(failure)
      }
      throw new TranslationFailedError('unsuitable')
    }
  }
}

const KINDS: Readonly<Record<string, TranslationFailure>> = {
  auth: 'refused',
  permission: 'refused',
  region: 'refused',
  model: 'refused',
  quota: 'refused',
  deprecated: 'refused',
  content: 'unsuitable',
  bad_request: 'unsuitable',
  context_length: 'unsuitable'
}

const kindOf = (error: unknown): TranslationFailure => KINDS[classifyStreamFailure(error).reason] ?? 'passing'

const names = new Intl.DisplayNames(['en'], { type: 'language' })
/** Prompts name languages in English. Without its script, Chinese could be either. */
const languageName = (tag: string) => names.of(tag === 'zh' ? 'zh-Hans' : tag) ?? tag

/** Any program on this computer may pass text on, so only those count that are known to run the model themselves. */
function staysHere(provider: Provider, model: Model): boolean {
  if (!['ollama', 'lmstudio', 'ovms'].includes(provider.presetProviderId ?? provider.id)) return false
  // Ollama runs these on its own servers.
  if (/[:-]cloud$/i.test(model.id)) return false
  const addresses = Object.values(provider.endpointConfigs ?? {}).flatMap((config) => config?.baseUrl ?? [])
  return addresses.length > 0 && addresses.every(isThisComputer)
}

function isThisComputer(address: string): boolean {
  const host = URL.parse(address)?.hostname ?? ''
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host)
}

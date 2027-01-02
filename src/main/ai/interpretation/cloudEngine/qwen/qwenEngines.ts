import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'
import { providerService } from '@data/services/ProviderService'
import { getBaseUrl } from '@main/ai/utils/provider'
import type { InterpretationDirection, InterpretationTranslator } from '@shared/ai/interpretation'
import type { Provider } from '@shared/data/types/provider'

import type {
  InterpretationEngine,
  InterpretationEngineRequest,
  InterpretationEngineRun,
  InterpretationSessionEngine
} from '../../engineTypes'
import { InterpretationRuntimeError } from '../../InterpretationRuntimeError'
import { CloudEngineRun } from '../CloudEngineRun'
import { CloudLinkError, type OpenLink } from '../cloudLink'
import { cloudTranslator } from '../cloudTranslator'
import { findTranslator, type Translator } from '../translator'
import { QWEN_ASR_LANGUAGES } from './qwenAsrLanguages'
import { openQwenAsrLink, QWEN_ASR_MODEL } from './qwenAsrLink'
import { openQwenLink } from './qwenLink'
import type { QwenService } from './qwenSocket'

const COMPANY = 'Alibaba Cloud'
const LIVE_TRANSLATE_MODEL = 'qwen3.8-livetranslate-flash-realtime'

/** Every address of the service and the region that receives the sound. The models exist in these two only. */
const REGIONS: readonly (readonly [RegExp, string])[] = [
  [/^(?:cn-beijing\.)?maas\.qianwenaiapi\.com$/, 'Beijing'],
  [/^cn-beijing\.maas\.qwencloudapi\.com$/, 'Beijing'],
  [/^[a-z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com$/, 'Beijing'],
  [/^dashscope\.aliyuncs\.com$/, 'Beijing'],
  [/^(?:ap-southeast-1\.)?maas\.qwencloudapi\.com$/, 'Singapore'],
  [/^ap-southeast-1\.maas\.qianwenaiapi\.com$/, 'Singapore'],
  [/^[a-z0-9-]+\.ap-southeast-1\.maas\.aliyuncs\.com$/, 'Singapore'],
  [/^dashscope-intl\.aliyuncs\.com$/, 'Singapore']
]

const eachIntoEach = (languages: readonly string[]): readonly InterpretationDirection[] =>
  languages.flatMap((source) => languages.filter((target) => target !== source).map((target) => ({ source, target })))

interface QwenProduct {
  readonly id: string
  readonly name: string
  readonly model: string
  readonly path: string
  readonly directions: readonly InterpretationDirection[]
  readonly speakers: boolean
  /** It only recognises, and Cherry's translation model does the rest. */
  readonly needsTranslator: boolean
  readonly connect: (service: QwenService) => OpenLink
}

const LIVE_TRANSLATE: QwenProduct = {
  id: 'qwen-live-translate',
  name: 'Qwen LiveTranslate',
  model: LIVE_TRANSLATE_MODEL,
  path: `/api-ws/v1/realtime?model=${LIVE_TRANSLATE_MODEL}`,
  /** Spoken languages and targets are the same. https://help.aliyun.com/zh/model-studio/live-translate */
  directions: eachIntoEach(
    (
      'zh en yue ja ko ar de fr es pt it ru id ms th vi tr hi ur nl nb sv da fi pl cs is he fa fil ' +
      'af ast az be bg bn bs ca ceb el et gl gu hr hu jv kk kn ky lv mk ml mr pa ro sk sl sw tg uk'
    ).split(' ')
  ),
  speakers: true,
  needsTranslator: false,
  connect:
    (service) =>
    ([{ target }], ...rest) =>
      openQwenLink(service, target, ...rest)
}

const AUDIO_ASR: QwenProduct = {
  id: 'qwen-audio-asr',
  name: 'Qwen Audio ASR',
  model: QWEN_ASR_MODEL,
  path: '/api-ws/v1/inference',
  directions: eachIntoEach(QWEN_ASR_LANGUAGES),
  speakers: false,
  needsTranslator: true,
  // Both languages, also for one direction: people may answer in the other one.
  connect:
    (service) =>
    ([{ source, target }], ...rest) =>
      openQwenAsrLink(service, [source, target], ...rest)
}

interface QwenPlatform {
  readonly idSuffix: string
  readonly providerId: string
  readonly pricingUrl: string
}

/** An engine for each, so that a removed key never moves the sound to another region by itself. */
const PLATFORMS: readonly QwenPlatform[] = [
  {
    idSuffix: '',
    providerId: 'dashscope',
    pricingUrl: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/model-prices'
  },
  {
    idSuffix: '-intl',
    providerId: 'qwencloud',
    pricingUrl: 'https://docs.qwencloud.com/developer-guides/getting-started/model-prices'
  }
]

function createEngine(product: QwenProduct, platform: QwenPlatform): InterpretationEngine {
  const { providerId, pricingUrl } = platform
  const id = product.id + platform.idSuffix
  const describe = (
    { status, region }: ReturnType<typeof readSetup>,
    translator?: InterpretationTranslator
  ): Awaited<ReturnType<InterpretationEngine['getInfo']>> => ({
    kind: 'cloud',
    name: translator ? `${product.name} + ${translator.model}` : product.name,
    service: region ? `${COMPANY} (${region})` : COMPANY,
    providerId,
    realtimeModel: { id: product.model, role: product.needsTranslator ? 'recognition' : 'combined' },
    ...(translator && { translator }),
    pricingUrl,
    languages: product.directions,
    status: status === 'ready' && product.needsTranslator && !translator ? 'needs-translation-model' : status,
    offline: false,
    speech: false,
    hotwords: false,
    speakers: product.speakers
  })
  const forSession = (): InterpretationSessionEngine => {
    const setup = readSetup(providerId)
    const translator = product.needsTranslator ? findTranslator() : undefined
    const info = describe(setup, translator?.info)
    const key = info.status === 'ready' ? providerService.resolveApiKey(providerId).value : undefined
    return {
      id,
      getInfo: async () => info,
      start: (request) => start(product, setup.host, key, translator, request)
    }
  }

  return {
    id,
    async getInfo() {
      const translator = product.needsTranslator ? findTranslator({ preview: true })?.info : undefined
      return describe(readSetup(providerId), translator)
    },
    forSession,
    start: (request) => forSession().start(request)
  }
}

async function start(
  product: QwenProduct,
  host: string | undefined,
  key: string | undefined,
  translator: Translator | undefined,
  request: InterpretationEngineRequest
): Promise<InterpretationEngineRun> {
  if (!host) throw new InterpretationRuntimeError('provider_unsupported')
  if (!key) throw new InterpretationRuntimeError('key_required')
  if (product.needsTranslator && !translator) throw new InterpretationRuntimeError('translation_model_required')
  const run = new CloudEngineRun(request, {
    open: product.connect({ url: `wss://${host}${product.path}`, key }),
    ...(translator && { translator: cloudTranslator(translator, request.signal) })
  })
  try {
    await run.start()
    return run
  } catch (error) {
    throw new InterpretationRuntimeError(error instanceof CloudLinkError ? error.failure : 'engine_failed')
  }
}

function readSetup(providerId: string): {
  readonly status: 'ready' | 'needs-key' | 'unsupported-provider'
  readonly host?: string
  readonly region?: string
} {
  const provider = findProvider(providerId)
  const address = provider && findAddress(getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS))
  const hasKey = provider?.isEnabled && provider.apiKeys.some(({ isEnabled }) => isEnabled)
  if (!hasKey) return { status: 'needs-key', ...address }
  return address ? { status: 'ready', ...address } : { status: 'unsupported-provider' }
}

function findAddress(baseUrl: string): { readonly host: string; readonly region: string } | undefined {
  const url = URL.parse(baseUrl)
  const region = url && !url.port && REGIONS.find(([pattern]) => pattern.test(url.hostname))?.[1]
  return region ? { host: url.hostname, region } : undefined
}

/** A provider that was never stored has no settings yet. */
function findProvider(providerId: string): Provider | undefined {
  try {
    return providerService.getByProviderId(providerId)
  } catch {
    return undefined
  }
}

export const qwenEngines: readonly InterpretationEngine[] = [LIVE_TRANSLATE, AUDIO_ASR].flatMap((product) =>
  PLATFORMS.map((platform) => createEngine(product, platform))
)

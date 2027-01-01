import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'
import { providerService } from '@data/services/ProviderService'
import { getBaseUrl } from '@main/ai/utils/provider'
import type { InterpretationDirection } from '@shared/ai/interpretation'
import type { Provider } from '@shared/data/types/provider'

import type { InterpretationEngine, InterpretationEngineRequest, InterpretationEngineRun } from '../../engineTypes'
import { InterpretationRuntimeError } from '../../InterpretationRuntimeError'
import { CloudEngineRun } from '../CloudEngineRun'
import { CloudLinkError } from '../cloudLink'
import { openQwenLink } from './qwenLink'
import type { QwenService } from './qwenSocket'

const MODEL = 'qwen3.8-livetranslate-flash-realtime'
const NAME = 'Qwen LiveTranslate'
const COMPANY = 'Alibaba Cloud'

/** Every address of the service and the region that receives the sound. The model exists in these two only. */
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

/** Spoken languages and targets are the same. https://help.aliyun.com/zh/model-studio/live-translate */
const LANGUAGES = (
  'zh en yue ja ko ar de fr es pt it ru id ms th vi tr hi ur nl nb sv da fi pl cs is he fa fil ' +
  'af ast az be bg bn bs ca ceb el et gl gu hr hu jv kk kn ky lv mk ml mr pa ro sk sl sw tg uk'
).split(' ')

const DIRECTIONS: readonly InterpretationDirection[] = LANGUAGES.flatMap((source) =>
  LANGUAGES.filter((target) => target !== source).map((target) => ({ source, target }))
)

interface QwenPlatform {
  readonly id: string
  readonly providerId: string
  readonly pricingUrl: string
}

/** Two engines, so that a removed key never moves the sound to another region by itself. */
const PLATFORMS: readonly QwenPlatform[] = [
  {
    id: 'qwen-live-translate',
    providerId: 'dashscope',
    pricingUrl: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/model-prices'
  },
  {
    id: 'qwen-live-translate-intl',
    providerId: 'qwencloud',
    pricingUrl: 'https://docs.qwencloud.com/developer-guides/getting-started/model-prices'
  }
]

function createEngine({ id, providerId, pricingUrl }: QwenPlatform): InterpretationEngine {
  return {
    id,
    async getInfo() {
      const { status, region } = readSetup(providerId)
      return {
        kind: 'cloud',
        name: NAME,
        service: region ? `${COMPANY} (${region})` : COMPANY,
        providerId,
        pricingUrl,
        languages: DIRECTIONS,
        status,
        offline: false,
        speech: false,
        hotwords: false,
        speakers: true
      }
    },
    start: (request) => start(providerId, request)
  }
}

async function start(providerId: string, request: InterpretationEngineRequest): Promise<InterpretationEngineRun> {
  const { host } = readSetup(providerId)
  const key = providerService.resolveApiKey(providerId).value
  if (!host) throw new InterpretationRuntimeError('provider_unsupported')
  if (!key) throw new InterpretationRuntimeError('key_required')
  // Read once: the session keeps its address and key, whatever happens to the settings.
  const service: QwenService = { url: `wss://${host}/api-ws/v1/realtime?model=${MODEL}`, key }
  const run = new CloudEngineRun(request, {
    translates: true,
    open: ([{ target }], ...rest) => openQwenLink(service, target, ...rest)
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

export const qwenEngines: readonly InterpretationEngine[] = PLATFORMS.map(createEngine)

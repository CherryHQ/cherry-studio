import { type IconRef, providerIconRef } from '@cherrystudio/ui/icons'
import type {
  WebSearchCapability,
  WebSearchProvider,
  WebSearchProviderId
} from '@shared/data/preference/preferenceTypes'

export type WebSearchProviderCapability = WebSearchProvider['capabilities'][number]

export type WebSearchProviderMenuEntry = {
  key: string
  capability: WebSearchCapability
  provider: WebSearchProvider
  providerCapability: WebSearchProviderCapability
}

export type WebSearchProviderFeatureSection = {
  capability: WebSearchCapability
  entries: WebSearchProviderMenuEntry[]
}

const WEB_SEARCH_CAPABILITY_ORDER: readonly WebSearchCapability[] = [
  'searchKeywords',
  'fetchUrls',
  'searchImages'
] as const

type WebSearchProviderDisplayMeta = {
  descriptionKey: string
  iconRef?: IconRef
  officialWebsite?: string
  apiKeyWebsite?: string
}

const WEB_SEARCH_PROVIDER_DISPLAY_META: Record<WebSearchProviderId, WebSearchProviderDisplayMeta> = {
  crawl4ai: {
    descriptionKey: 'settings.tool.websearch.provider_description.crawl4ai',
    officialWebsite: 'https://crawl4ai.com'
  },
  desearch: {
    descriptionKey: 'settings.tool.websearch.provider_description.desearch',
    iconRef: providerIconRef('desearch'),
    officialWebsite: 'https://desearch.ai',
    apiKeyWebsite: 'https://console.desearch.ai/api-keys'
  },
  stepfun: {
    descriptionKey: 'settings.tool.websearch.provider_description.stepfun',
    iconRef: providerIconRef('step'),
    officialWebsite: 'https://platform.stepfun.com/docs/zh/api-reference/search/search'
  },
  bocha: {
    descriptionKey: 'settings.tool.websearch.provider_description.bocha',
    iconRef: providerIconRef('bocha'),
    officialWebsite: 'https://bochaai.com',
    apiKeyWebsite: 'https://open.bochaai.com/overview'
  },
  deepseek: {
    descriptionKey: 'settings.tool.websearch.provider_description.deepseek',
    iconRef: providerIconRef('deepseek'),
    officialWebsite: 'https://api-docs.deepseek.com/guides/search',
    apiKeyWebsite: 'https://platform.deepseek.com/api_keys'
  },
  exa: {
    descriptionKey: 'settings.tool.websearch.provider_description.exa',
    iconRef: providerIconRef('exa'),
    officialWebsite: 'https://exa.ai',
    apiKeyWebsite: 'https://dashboard.exa.ai/api-keys'
  },
  'exa-mcp': {
    descriptionKey: 'settings.tool.websearch.provider_description.exa_mcp',
    iconRef: providerIconRef('exa'),
    officialWebsite: 'https://exa.ai'
  },
  fetch: {
    descriptionKey: 'settings.tool.websearch.provider_description.fetch',
    iconRef: providerIconRef('cherryin')
  },
  jina: {
    descriptionKey: 'settings.tool.websearch.provider_description.jina',
    iconRef: providerIconRef('jina'),
    officialWebsite: 'https://jina.ai/reader',
    apiKeyWebsite: 'https://jina.ai'
  },
  olostep: {
    descriptionKey: 'settings.tool.websearch.provider_description.olostep',
    iconRef: providerIconRef('olostep'),
    officialWebsite: 'https://www.olostep.com',
    apiKeyWebsite: 'https://www.olostep.com/dashboard/api-keys'
  },
  parallel: {
    descriptionKey: 'settings.tool.websearch.provider_description.parallel',
    iconRef: providerIconRef('parallel'),
    officialWebsite: 'https://parallel.ai',
    apiKeyWebsite: 'https://platform.parallel.ai'
  },
  querit: {
    descriptionKey: 'settings.tool.websearch.provider_description.querit',
    iconRef: providerIconRef('querit'),
    officialWebsite: 'https://querit.ai',
    apiKeyWebsite: 'https://www.querit.ai/en/dashboard/api-keys'
  },
  searchapi: {
    descriptionKey: 'settings.tool.websearch.provider_description.searchapi',
    officialWebsite: 'https://www.searchapi.io',
    apiKeyWebsite: 'https://www.searchapi.io/api_tokens'
  },
  searxng: {
    descriptionKey: 'settings.tool.websearch.provider_description.searxng',
    iconRef: providerIconRef('searxng'),
    officialWebsite: 'https://docs.searxng.org'
  },
  serpapi: {
    descriptionKey: 'settings.tool.websearch.provider_description.serpapi',
    officialWebsite: 'https://serpapi.com',
    apiKeyWebsite: 'https://serpapi.com/manage-api-key'
  },
  serpkite: {
    descriptionKey: 'settings.tool.websearch.provider_description.serpkite',
    iconRef: providerIconRef('serpkite'),
    officialWebsite: 'https://serpkite.com',
    apiKeyWebsite: 'https://app.serpkite.com/keys'
  },
  serply: {
    descriptionKey: 'settings.tool.websearch.provider_description.serply',
    iconRef: providerIconRef('serply'),
    officialWebsite: 'https://serply.io',
    apiKeyWebsite: 'https://serply.io'
  },
  tavily: {
    descriptionKey: 'settings.tool.websearch.provider_description.tavily',
    iconRef: providerIconRef('tavily'),
    officialWebsite: 'https://tavily.com',
    apiKeyWebsite: 'https://app.tavily.com/home'
  },
  yuanbao: {
    descriptionKey: 'settings.tool.websearch.provider_description.yuanbao',
    iconRef: providerIconRef('yuanbao'),
    officialWebsite: 'https://cloud.tencent.com/document/product/1806/130615',
    apiKeyWebsite: 'https://console.cloud.tencent.com/wsapi/index?tab=apikey'
  },
  zhipu: {
    descriptionKey: 'settings.tool.websearch.provider_description.zhipu',
    iconRef: providerIconRef('zhipu'),
    officialWebsite: 'https://docs.bigmodel.cn/cn/guide/tools/web-search',
    apiKeyWebsite: 'https://zhipuaishengchan.datasink.sensorsdata.cn/t/yv'
  },
  firecrawl: {
    descriptionKey: 'settings.tool.websearch.provider_description.firecrawl',
    iconRef: providerIconRef('firecrawl'),
    officialWebsite: 'https://firecrawl.dev',
    apiKeyWebsite: 'https://firecrawl.dev/app/api-keys'
  },
  duckduckgo: {
    descriptionKey: 'settings.tool.websearch.provider_description.duckduckgo',
    iconRef: providerIconRef('duck'),
    officialWebsite: 'https://duckduckgo.com'
  }
}

export function getWebSearchProviderDescriptionKey(providerId: WebSearchProviderId): string {
  return WEB_SEARCH_PROVIDER_DISPLAY_META[providerId].descriptionKey
}

export function getWebSearchProviderIconRef(providerId: string): IconRef | undefined {
  if (!Object.hasOwn(WEB_SEARCH_PROVIDER_DISPLAY_META, providerId)) return undefined
  return WEB_SEARCH_PROVIDER_DISPLAY_META[providerId as WebSearchProviderId].iconRef
}

export function getWebSearchProviderOfficialWebsite(providerId: WebSearchProviderId): string | undefined {
  return WEB_SEARCH_PROVIDER_DISPLAY_META[providerId].officialWebsite
}

export function getWebSearchProviderApiKeyWebsite(providerId: WebSearchProviderId): string | undefined {
  return WEB_SEARCH_PROVIDER_DISPLAY_META[providerId].apiKeyWebsite
}

export function getWebSearchCapabilityTitleKey(capability: WebSearchCapability): string {
  if (capability === 'fetchUrls') return 'settings.tool.websearch.fetch_urls_provider'
  if (capability === 'searchImages') return 'settings.tool.websearch.search_images_provider'
  return 'settings.tool.websearch.keyword_search'
}

export function createWebSearchMenuEntry(
  provider: WebSearchProvider,
  capability: WebSearchCapability
): WebSearchProviderMenuEntry | null {
  const providerCapability = provider.capabilities.find((item) => item.feature === capability)

  if (!providerCapability) {
    return null
  }

  return {
    key: `${capability}:${provider.id}`,
    capability,
    provider,
    providerCapability
  }
}

export function getWebSearchFeatureSections(
  providers: readonly WebSearchProvider[]
): WebSearchProviderFeatureSection[] {
  return WEB_SEARCH_CAPABILITY_ORDER.map((capability) => {
    const entries = providers
      .map((provider) => createWebSearchMenuEntry(provider, capability))
      .filter((entry): entry is WebSearchProviderMenuEntry => Boolean(entry))

    return { capability, entries }
  }).filter((section) => section.entries.length > 0)
}

import { OpenAICompatibleChatLanguageModel, OpenAICompatibleEmbeddingModel } from '@ai-sdk/openai-compatible'
import { type EmbeddingModelV3, type LanguageModelV3, NoSuchModelError, type ProviderV3 } from '@ai-sdk/provider'
import type { FetchFunction } from '@ai-sdk/provider-utils'
import { loadApiKey, withoutTrailingSlash } from '@ai-sdk/provider-utils'
import { jsonSchema, tool } from 'ai'

export const MOONSHOT_PROVIDER_NAME = 'moonshot' as const
export const KIMI_WEB_SEARCH_FORMULA_URI = 'moonshot/web-search:latest'
export const KIMI_WEB_SEARCH_TOOL_NAME = 'web_search'

interface FormulaFiber {
  status?: string
  error?: unknown
  context?: { output?: string; encrypted_output?: string; error?: unknown }
}

/**
 * Execute one Kimi formula fiber and return its raw payload string.
 */
export async function runFormulaFiber(
  settings: { baseURL: string; apiKey: string; fetch?: FetchFunction },
  formulaUri: string,
  name: string,
  args: unknown
): Promise<string> {
  const url = `${withoutTrailingSlash(settings.baseURL)}/formulas/${formulaUri}/fibers`
  const init: RequestInit = {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, arguments: JSON.stringify(args ?? {}) })
  }
  const response = settings.fetch ? await settings.fetch(url, init) : await fetch(url, init)

  const fiber = (await response.json().catch(() => ({}))) as FormulaFiber
  if (fiber.status === 'succeeded') {
    const output = fiber.context?.output || fiber.context?.encrypted_output
    if (output) return output
  }
  const failure = fiber.error ?? fiber.context?.error ?? fiber.context?.output
  throw new Error(typeof failure === 'string' ? failure : JSON.stringify(failure ?? 'unknown error'))
}

export interface KimiFormulaCredentials {
  apiKey?: string
  baseURL?: string
  fetch?: FetchFunction
}

/** Build the Kimi web_search tool from this request's serving credential. */
export function createKimiWebSearchToolFor(credentials: KimiFormulaCredentials) {
  return createKimiWebSearchTool((args) =>
    runFormulaFiber(
      {
        baseURL: credentials.baseURL || 'https://api.moonshot.cn/v1',
        apiKey: credentials.apiKey ?? '',
        fetch: credentials.fetch
      },
      KIMI_WEB_SEARCH_FORMULA_URI,
      KIMI_WEB_SEARCH_TOOL_NAME,
      args
    )
  )
}

export function createKimiWebSearchTool(runFiber: (args: unknown) => Promise<string>) {
  return tool({
    description: 'Search the web for information',
    inputSchema: jsonSchema<{ query: string }>({
      type: 'object',
      properties: { query: { type: 'string', description: 'What to search for' } },
      required: ['query']
    }),
    execute: (input) => runFiber(input)
  })
}

export interface MoonshotProviderSettings {
  apiKey?: string
  baseURL?: string
  headers?: Record<string, string>
  fetch?: FetchFunction
  includeUsage?: boolean
}

export interface MoonshotProvider extends ProviderV3 {
  (modelId: string): LanguageModelV3
  languageModel(modelId: string): LanguageModelV3
  chatModel(modelId: string): LanguageModelV3
  embeddingModel(modelId: string): EmbeddingModelV3
  textEmbeddingModel(modelId: string): EmbeddingModelV3
}

export function createMoonshotProvider(settings: MoonshotProviderSettings = {}): MoonshotProvider {
  const { baseURL = 'https://api.moonshot.cn/v1', fetch: customFetch } = settings
  const url = ({ path }: { path: string; modelId: string }) => `${withoutTrailingSlash(baseURL)}${path}`
  const headers = () => ({
    Authorization: `Bearer ${loadApiKey({
      apiKey: settings.apiKey,
      environmentVariableName: 'MOONSHOT_API_KEY',
      description: 'Moonshot'
    })}`,
    ...settings.headers
  })

  const createChatModel = (modelId: string) =>
    new OpenAICompatibleChatLanguageModel(modelId, {
      provider: `${MOONSHOT_PROVIDER_NAME}.chat`,
      url,
      headers,
      fetch: customFetch,
      includeUsage: settings.includeUsage
    })

  const createEmbeddingModel = (modelId: string) =>
    new OpenAICompatibleEmbeddingModel(modelId, {
      provider: `${MOONSHOT_PROVIDER_NAME}.embedding`,
      url,
      headers,
      fetch: customFetch
    })

  const provider = (modelId: string) => createChatModel(modelId)
  provider.specificationVersion = 'v3' as const
  provider.languageModel = createChatModel
  provider.chatModel = createChatModel
  provider.embeddingModel = createEmbeddingModel
  provider.textEmbeddingModel = createEmbeddingModel
  provider.imageModel = (modelId: string) => {
    throw new NoSuchModelError({ modelId, modelType: 'imageModel' })
  }

  return provider
}

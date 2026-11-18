import { omit, pick } from 'es-toolkit'
import { stringify as stringifyToml, type TomlTable, type TomlValue } from 'smol-toml'
import { type Document, stringify as stringifyYaml } from 'yaml'

import {
  clearGooseConnection,
  readManagedGooseConnection,
  writeGooseConnection
} from '@cherrystudio/agent-runtime-goose-acp'
import { gooseCli } from '@cherrystudio/agent-runtime-goose-acp/cli'
import { setGrokAuxiliaryModels } from '@cherrystudio/agent-runtime-grok-acp/cli'
import type { EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { Serializable } from '@shared/types/serializable'
import { formatApiHost, withoutTrailingApiVersion, withoutTrailingSlash } from '@shared/utils/api'
import { GROK_SESSION_SUMMARY_PATH } from '@shared/utils/apiGateway'
import { isSerializable } from '@shared/utils/serializable'

import type { CliConfigAdapter } from './adapters'
import { CHERRY_PROVIDER_PREFIX, PI_ENDPOINTS } from './constants'
import {
  getDraftFile,
  makeDraftFile,
  readAndParseDraftFile,
  readConfigFilesForDraft,
  readDraftFileText
} from './draftFiles'
import {
  type CliConfigReadFiles,
  parseJsonOrThrow,
  parseTomlOrThrow,
  parseYamlDocumentOrThrow,
  parseYamlOrThrow,
  CliConfigError,
  readValidatedJsonOrNull,
  readValidatedTomlOrNull,
  renderJsonFile,
  requireReadFile
} from './file'
import { resolveClaudeBaseUrl, resolvePiProviderInfo, resolveSupportedEndpointType } from './resolvers'
import { type CliConfigTarget, type CliConfigWriteFile, getCliConfigTargets } from './targets'
import type { CliConfigFileDraft } from './types'
import { asRecord, cliProviderKeyName, findCherryProviderKey, omitKeysByPrefix, stringValue } from './values'

const GROK_ENDPOINTS: readonly EndpointType[] = ['openai-responses', 'openai-chat-completions']
const ANTHROPIC_OR_OPENAI_ENDPOINTS: readonly EndpointType[] = [
  'anthropic-messages',
  'openai-responses',
  'openai-chat-completions'
]
const ZCODE_ENDPOINTS: readonly EndpointType[] = ['anthropic-messages', 'openai-chat-completions']
const OPENAI_CHAT_ENDPOINTS: readonly EndpointType[] = ['openai-chat-completions']
const SNOW_CONNECTION_FIELDS = [
  'baseUrl',
  'baseUrlMode',
  'apiKey',
  'requestMethod',
  'advancedModel',
  'basicModel'
] as const
const GLM_CONNECTION_FIELDS = ['z_ai_api_key', 'base_url', 'model', 'model_name'] as const

function resolveAnthropicOrOpenAiBaseUrl(provider: Provider, endpoint: EndpointType): string {
  return endpoint === 'anthropic-messages'
    ? resolveClaudeBaseUrl(provider)
    : formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
}

function resolveSnowBaseUrl(provider: Provider, endpoint: EndpointType): string {
  return formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
}

function resolveGooseBaseUrl(provider: Provider, endpoint: EndpointType): string {
  const url = provider.endpointConfigs?.[endpoint]?.baseUrl
  return url ? withoutTrailingApiVersion(formatApiHost(url, false)) : ''
}

function readYamlDocumentOrNull(target: CliConfigTarget, read: CliConfigReadFiles): Document | null {
  const { content } = requireReadFile(target, read)
  return content === null ? null : parseYamlDocumentOrThrow(content)
}

type JsonObject = Record<string, Serializable>

type GrokModelEntry = {
  model: string
  base_url: string
  name: string
  api_key: string
  api_backend?: 'responses'
  context_window?: number
  max_completion_tokens?: number
}

type OmpModelEntry = {
  id: string
  name: string
  reasoning?: true
  input: string[]
  contextWindow?: number
  maxTokens?: number
}

type ZcodeModelEntry = {
  name: string
  limit?: Record<string, number>
}

function readYamlMappingOrNull(target: CliConfigTarget, read: CliConfigReadFiles) {
  const { content } = requireReadFile(target, read)
  return content === null ? null : parseYamlOrThrow(content)
}

export const grokBuildAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('grok-build'),
  providerBaseUrls: (provider) =>
    GROK_ENDPOINTS.flatMap((type) => {
      const url = provider.endpointConfigs?.[type]?.baseUrl
      return url ? [formatApiHost(url)] : []
    }),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelLabel, modelRecord }, reader) {
    const endpoint = resolveSupportedEndpointType(
      provider,
      modelRecord?.endpointTypes,
      GROK_ENDPOINTS,
      'openai-chat-completions'
    )
    const baseUrl = formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
    const providerKey = `${CHERRY_PROVIDER_PREFIX}${cliProviderKeyName(provider)}`
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const existing = readAndParseDraftFile('grok-config', parseTomlOrThrow, args.files, read)
    // SAFETY: Existing models table entries come from parsed TOML and preserve native TOML values.
    const models: TomlTable = { ...(asRecord(existing.models) as TomlTable), default: providerKey }
    const summaryKey = args.gateway ? `${providerKey}-session-summary` : providerKey
    setGrokAuxiliaryModels(models, providerKey, summaryKey)
    const modelTable = omitKeysByPrefix(asRecord(existing.model), CHERRY_PROVIDER_PREFIX)
    const modelEntry: GrokModelEntry = {
      model,
      base_url: baseUrl,
      name: modelLabel ?? model,
      api_key: apiKey
    }
    if (endpoint === 'openai-responses') modelEntry.api_backend = 'responses'
    if (modelRecord?.contextWindow) modelEntry.context_window = modelRecord.contextWindow
    if (modelRecord?.maxOutputTokens) modelEntry.max_completion_tokens = modelRecord.maxOutputTokens
    modelTable[providerKey] = modelEntry
    if (args.gateway && models.session_summary === summaryKey) {
      modelTable[summaryKey] = {
        model,
        base_url: `${withoutTrailingSlash(baseUrl)}${GROK_SESSION_SUMMARY_PATH}`,
        api_key: apiKey,
        api_backend: 'chat_completions',
        hidden: true
      }
    }
    return [makeDraftFile('grok-config', stringifyToml({ ...existing, models, model: modelTable }), read)]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'Grok Build' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const existing = readValidatedTomlOrNull('grok-config', read, 'Grok config')
    if (!existing) return []
    const next = { ...existing }
    // SAFETY: Existing model/models sections come from parsed TOML and preserve native TOML values.
    const modelTable = omitKeysByPrefix(asRecord(existing.model) as Record<string, TomlValue>, CHERRY_PROVIDER_PREFIX)
    if (Object.keys(modelTable).length > 0) next.model = modelTable
    else delete next.model
    // SAFETY: Existing models table entries come from parsed TOML and preserve native TOML values.
    const models = { ...(asRecord(existing.models) as Record<string, TomlValue>) }
    setGrokAuxiliaryModels(models, undefined)
    if (typeof models.default === 'string' && models.default.startsWith(CHERRY_PROVIDER_PREFIX)) {
      delete models.default
    }
    if (Object.keys(models).length > 0) next.models = models
    else delete next.models
    return [{ target: 'grok-config', content: stringifyToml(next) }]
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'grok-config')?.content
    if (!content) return null
    const parsed = parseTomlOrThrow(content)
    const modelTable = asRecord(parsed.model)
    const defaultKey = stringValue(asRecord(parsed.models).default)
    const cherryKey =
      defaultKey?.startsWith(CHERRY_PROVIDER_PREFIX) && modelTable[defaultKey]
        ? defaultKey
        : findCherryProviderKey(modelTable)
    if (!cherryKey) return null
    const entry = asRecord(modelTable[cherryKey])
    return {
      baseUrl: stringValue(entry.base_url),
      apiKey: stringValue(entry.api_key),
      model: stringValue(entry.model)
    }
  },
  extractConfig: () => ({})
}

export const ompAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('omp'),
  providerBaseUrls: (provider) =>
    PI_ENDPOINTS.flatMap((type) => {
      const url = provider.endpointConfigs?.[type]?.baseUrl
      if (!url) return []
      return [
        type === 'google-generate-content'
          ? formatApiHost(url, true, 'v1beta')
          : type === 'anthropic-messages'
            ? withoutTrailingSlash(url)
            : formatApiHost(url)
      ]
    }),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelLabel, modelRecord }, reader) {
    const providerKey = `${CHERRY_PROVIDER_PREFIX}${cliProviderKeyName(provider)}`
    const piInfo = resolvePiProviderInfo(provider, modelRecord?.endpointTypes)
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const settingsDoc = readAndParseDraftFile('omp-settings', parseYamlDocumentOrThrow, args.files, read)
    settingsDoc.setIn(['defaultProvider'], providerKey)
    settingsDoc.setIn(['defaultModel'], model)
    const modelsYaml = readAndParseDraftFile('omp-models', parseYamlOrThrow, args.files, read)
    const providers = omitKeysByPrefix(asRecord(modelsYaml.providers), CHERRY_PROVIDER_PREFIX)
    const ompModel: OmpModelEntry = {
      id: model,
      name: modelLabel ?? model,
      input: modelRecord?.inputModalities?.includes('image') ? ['text', 'image'] : ['text']
    }
    if (modelRecord?.reasoning) ompModel.reasoning = true
    if (modelRecord?.contextWindow) ompModel.contextWindow = modelRecord.contextWindow
    if (modelRecord?.maxOutputTokens) ompModel.maxTokens = modelRecord.maxOutputTokens
    providers[providerKey] = {
      baseUrl: piInfo.baseUrl,
      api: piInfo.api,
      apiKey,
      models: [ompModel]
    }
    return [
      makeDraftFile('omp-models', stringifyYaml({ ...modelsYaml, providers }), read),
      makeDraftFile('omp-settings', settingsDoc.toString(), read)
    ]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'Oh My Pi' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const files: CliConfigWriteFile[] = []
    const models = readYamlMappingOrNull('omp-models', read)
    if (models) {
      const providers = omitKeysByPrefix(asRecord(models.providers), CHERRY_PROVIDER_PREFIX)
      const next = { ...models }
      if (Object.keys(providers).length > 0) next.providers = providers
      else delete next.providers
      files.push({ target: 'omp-models', content: stringifyYaml(next) })
    }
    const settingsDoc = readYamlDocumentOrNull('omp-settings', read)
    if (settingsDoc) {
      const defaultProvider = settingsDoc.getIn(['defaultProvider'])
      if (typeof defaultProvider === 'string' && defaultProvider.startsWith(CHERRY_PROVIDER_PREFIX)) {
        settingsDoc.deleteIn(['defaultProvider'])
        settingsDoc.deleteIn(['defaultModel'])
      }
      files.push({ target: 'omp-settings', content: settingsDoc.toString() })
    }
    return files
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'omp-models')?.content
    if (!content) return null
    const models = parseYamlOrThrow(content)
    const providers = asRecord(models.providers)
    const cherryKey = findCherryProviderKey(providers)
    if (!cherryKey) return null
    const entry = asRecord(providers[cherryKey])
    const firstModel = Array.isArray(entry.models) ? asRecord(entry.models[0]) : undefined
    return {
      baseUrl: stringValue(entry.baseUrl),
      apiKey: stringValue(entry.apiKey),
      model: stringValue(firstModel?.id)
    }
  },
  extractConfig: () => ({})
}

export const gooseAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets(gooseCli.modelConfig.tool),
  providerBaseUrls: (provider) =>
    gooseCli.modelEndpoints.flatMap((type) =>
      provider.endpointConfigs?.[type]?.baseUrl ? [resolveGooseBaseUrl(provider, type)] : []
    ),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelRecord }, reader) {
    const endpoint = resolveSupportedEndpointType(
      provider,
      modelRecord?.endpointTypes,
      gooseCli.modelEndpoints,
      'anthropic-messages'
    )
    const baseUrl = resolveGooseBaseUrl(provider, endpoint)
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const doc = readAndParseDraftFile('goose-config', parseYamlDocumentOrThrow, args.files, read)
    writeGooseConnection(doc, endpoint === 'anthropic-messages' ? 'anthropic' : 'openai', baseUrl, apiKey, model)
    return [makeDraftFile('goose-config', doc.toString(), read)]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'goose' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const doc = readYamlDocumentOrNull('goose-config', read)
    if (!doc || !clearGooseConnection(doc)) return []
    return [{ target: 'goose-config', content: doc.toString() }]
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'goose-config')?.content
    if (!content) return null
    const config = parseYamlOrThrow(content)
    const connection = readManagedGooseConnection(config)
    return connection
      ? {
          baseUrl: stringValue(connection.baseUrl),
          apiKey: stringValue(connection.apiKey),
          model: stringValue(connection.model)
        }
      : null
  },
  extractConfig: () => ({})
}

function stripLegacyCherryJsonFields(config: JsonObject) {
  const next = { ...config }
  if (next.providers && typeof next.providers === 'object' && !Array.isArray(next.providers)) {
    const cleanedProviders = omitKeysByPrefix(next.providers, CHERRY_PROVIDER_PREFIX)
    if (Object.keys(cleanedProviders).length > 0) next.providers = cleanedProviders
    else delete next.providers
  }
  if (typeof next.provider === 'string' && next.provider.startsWith(CHERRY_PROVIDER_PREFIX)) {
    delete next.provider
    delete next.model
  }
  return next
}

function extractLegacyCherryJsonConnection(
  registry: JsonObject
): { baseUrl?: string; apiKey?: string; model?: string } | null {
  const providers = asRecord(registry.providers)
  const cherryKey = findCherryProviderKey(providers)
  if (!cherryKey) return null
  const entry = asRecord(providers[cherryKey])
  return {
    baseUrl: stringValue(entry.baseUrl),
    apiKey: stringValue(entry.apiKey),
    model: stringValue(entry.model)
  }
}

export const clineAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('cline'),
  providerBaseUrls: (provider) => {
    const url = provider.endpointConfigs?.['openai-chat-completions']?.baseUrl
    return url ? [formatApiHost(url)] : []
  },
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model }, reader) {
    const endpoint = resolveSupportedEndpointType(provider, undefined, OPENAI_CHAT_ENDPOINTS, 'openai-chat-completions')
    const baseUrl = formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const registry = stripLegacyCherryJsonFields(
      readAndParseDraftFile('cline-providers', parseJsonOrThrow, args.files, read)
    )
    const providers = omitKeysByPrefix(asRecord(registry.providers), CHERRY_PROVIDER_PREFIX)
    const current = asRecord(providers['openai-compatible'])
    const previous =
      current.cherryManaged === true
        ? current.cherryPrevious
        : { provider: providers['openai-compatible'], lastUsedProvider: registry.lastUsedProvider }
    providers['openai-compatible'] = {
      ...current,
      settings: {
        ...asRecord(current.settings),
        provider: 'openai-compatible',
        apiKey,
        model,
        baseUrl
      },
      updatedAt: new Date().toISOString(),
      tokenSource: 'manual',
      cherryManaged: true,
      cherryPrevious: previous
    }
    const drafts: CliConfigFileDraft[] = [
      makeDraftFile(
        'cline-providers',
        renderJsonFile({
          ...registry,
          version: typeof registry.version === 'number' ? registry.version : 1,
          lastUsedProvider: 'openai-compatible',
          modes: asRecord(registry.modes),
          providers
        }),
        read
      )
    ]
    const settingsText = readDraftFileText('cline-settings', args.files, read)
    if (settingsText) {
      const settings = parseJsonOrThrow(settingsText)
      if (typeof settings.provider === 'string' && settings.provider.startsWith(CHERRY_PROVIDER_PREFIX)) {
        const cleaned = stripLegacyCherryJsonFields(settings)
        drafts.push(makeDraftFile('cline-settings', renderJsonFile(cleaned), read))
      }
    }
    return drafts
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'Cline' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const files: CliConfigWriteFile[] = []
    const registry = readValidatedJsonOrNull('cline-providers', read, 'Cline providers')
    if (registry) {
      let rawProviders: Record<string, Serializable> = {}

      if (registry.providers && typeof registry.providers === 'object' && !Array.isArray(registry.providers)) {
        rawProviders = registry.providers
      }

      const providers = omitKeysByPrefix(rawProviders, CHERRY_PROVIDER_PREFIX)
      const compat = asRecord(providers['openai-compatible'])
      const previous = asRecord(compat.cherryPrevious)
      if (compat.cherryManaged === true) {
        if (Object.hasOwn(previous, 'provider') && isSerializable(previous.provider)) {
          providers['openai-compatible'] = previous.provider
        } else {
          delete providers['openai-compatible']
        }
      }
      const next = { ...registry }
      if (Object.keys(providers).length > 0) next.providers = providers
      else delete next.providers
      if (
        (compat.cherryManaged === true && next.lastUsedProvider === 'openai-compatible') ||
        (typeof next.lastUsedProvider === 'string' && next.lastUsedProvider.startsWith(CHERRY_PROVIDER_PREFIX))
      ) {
        const fallback = compat.cherryPrevious ? previous.lastUsedProvider : Object.keys(providers)[0]
        if (fallback && isSerializable(fallback)) next.lastUsedProvider = fallback
        else delete next.lastUsedProvider
      }
      files.push({ target: 'cline-providers', content: renderJsonFile(next) })
    }
    const settings = readValidatedJsonOrNull('cline-settings', read, 'Cline settings')
    if (settings && typeof settings.provider === 'string' && settings.provider.startsWith(CHERRY_PROVIDER_PREFIX)) {
      files.push({ target: 'cline-settings', content: renderJsonFile(stripLegacyCherryJsonFields(settings)) })
    }
    return files
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'cline-providers')?.content
    if (!content) return null
    const registry = parseJsonOrThrow(content)
    const providers = asRecord(registry.providers)
    const compat = asRecord(providers['openai-compatible'])
    if (compat.cherryManaged === true) {
      const settings = asRecord(compat.settings)
      return {
        baseUrl: stringValue(settings.baseUrl),
        apiKey: stringValue(settings.apiKey),
        model: stringValue(settings.model)
      }
    }
    return extractLegacyCherryJsonConnection(registry)
  },
  extractConfig: () => ({})
}

export const zcodeAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('zcode'),
  providerBaseUrls: (provider) =>
    ZCODE_ENDPOINTS.flatMap((type) => {
      const url = provider.endpointConfigs?.[type]?.baseUrl
      return url ? [resolveAnthropicOrOpenAiBaseUrl(provider, type)] : []
    }),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelLabel, modelRecord }, reader) {
    const endpoint = resolveSupportedEndpointType(
      provider,
      modelRecord?.endpointTypes,
      ZCODE_ENDPOINTS,
      'openai-chat-completions'
    )
    const baseURL = resolveAnthropicOrOpenAiBaseUrl(provider, endpoint)
    const providerKey = `${CHERRY_PROVIDER_PREFIX}${cliProviderKeyName(provider)}`
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const primary = stripLegacyCherryJsonFields(
      readAndParseDraftFile('zcode-config', parseJsonOrThrow, args.files, read)
    )
    const providerMap = omitKeysByPrefix(asRecord(primary.provider), CHERRY_PROVIDER_PREFIX)
    const limit: Record<string, number> = {}
    if (modelRecord?.contextWindow) limit.context = modelRecord.contextWindow
    if (modelRecord?.maxOutputTokens) limit.output = modelRecord.maxOutputTokens
    const zcodeModel: ZcodeModelEntry = { name: modelLabel ?? model }
    if (Object.keys(limit).length > 0) zcodeModel.limit = limit
    providerMap[providerKey] = {
      name: providerKey,
      kind: endpoint === 'anthropic-messages' ? 'anthropic' : 'openai-compatible',
      source: 'custom',
      enabled: true,
      options: { baseURL, apiKey },
      models: {
        [model]: zcodeModel
      }
    }
    const drafts: CliConfigFileDraft[] = [
      makeDraftFile('zcode-config', renderJsonFile({ ...primary, provider: providerMap }), read)
    ]
    const providersText = readDraftFileText('zcode-providers', args.files, read)
    if (providersText) {
      const registry = parseJsonOrThrow(providersText)
      if (findCherryProviderKey(asRecord(registry.providers))) {
        drafts.push(makeDraftFile('zcode-providers', renderJsonFile(stripLegacyCherryJsonFields(registry)), read))
      }
    }
    return drafts
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'ZCode' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const files: CliConfigWriteFile[] = []
    const config = readValidatedJsonOrNull('zcode-config', read, 'ZCode config')
    if (config) {
      const next = stripLegacyCherryJsonFields(config)
      if (next.provider && typeof next.provider === 'object' && !Array.isArray(next.provider)) {
        const cleaned = omitKeysByPrefix(next.provider, CHERRY_PROVIDER_PREFIX)
        if (Object.keys(cleaned).length > 0) next.provider = cleaned
        else delete next.provider
      }
      files.push({ target: 'zcode-config', content: renderJsonFile(next) })
    }
    const registry = readValidatedJsonOrNull('zcode-providers', read, 'ZCode providers')
    if (registry && findCherryProviderKey(asRecord(registry.providers))) {
      files.push({ target: 'zcode-providers', content: renderJsonFile(stripLegacyCherryJsonFields(registry)) })
    }
    return files
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'zcode-config')?.content
    if (content) {
      const config = parseJsonOrThrow(content)
      if (config.provider && typeof config.provider === 'object' && !Array.isArray(config.provider)) {
        const cherryKey = findCherryProviderKey(asRecord(config.provider))
        if (cherryKey) {
          const entry = asRecord(config.provider[cherryKey])
          const options = asRecord(entry.options)
          const firstModel = Object.keys(asRecord(entry.models))[0]
          return {
            baseUrl: stringValue(options.baseURL),
            apiKey: stringValue(options.apiKey),
            model: stringValue(firstModel)
          }
        }
      }
    }
    const legacyContent = getDraftFile(files, 'zcode-providers')?.content
    return legacyContent ? extractLegacyCherryJsonConnection(parseJsonOrThrow(legacyContent)) : null
  },
  extractConfig: () => ({})
}

export const snowAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('snow'),
  providerBaseUrls: (provider) =>
    ANTHROPIC_OR_OPENAI_ENDPOINTS.flatMap((type) => {
      const url = provider.endpointConfigs?.[type]?.baseUrl
      return url ? [resolveSnowBaseUrl(provider, type)] : []
    }),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelRecord }, reader) {
    const endpoint = resolveSupportedEndpointType(
      provider,
      modelRecord?.endpointTypes,
      ANTHROPIC_OR_OPENAI_ENDPOINTS,
      'anthropic-messages'
    )
    const baseUrl = resolveSnowBaseUrl(provider, endpoint)
    const requestMethod =
      endpoint === 'anthropic-messages' ? 'anthropic' : endpoint === 'openai-responses' ? 'responses' : 'chat'
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const primary = stripLegacyCherryJsonFields(
      readAndParseDraftFile('snow-config', parseJsonOrThrow, args.files, read)
    )
    const snowcfg = {
      ...asRecord(primary.snowcfg),
      baseUrl,
      baseUrlMode: 'auto',
      apiKey,
      requestMethod,
      advancedModel: model,
      basicModel: model
    }
    const cherryPrevious =
      primary.cherryManaged === true ? primary.cherryPrevious : pick(asRecord(primary.snowcfg), SNOW_CONNECTION_FIELDS)
    return [
      makeDraftFile('snow-config', renderJsonFile({ ...primary, snowcfg, cherryManaged: true, cherryPrevious }), read)
    ]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'Snow' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const config = readValidatedJsonOrNull('snow-config', read, 'Snow')
    if (!config) return []
    const next = stripLegacyCherryJsonFields(config)
    if (next.cherryManaged === true) {
      const snowcfgEntries = new Map<string, Serializable>()
      if (next.snowcfg && typeof next.snowcfg === 'object' && !Array.isArray(next.snowcfg)) {
        for (const [key, value] of Object.entries(omit(next.snowcfg, SNOW_CONNECTION_FIELDS))) {
          if (value !== undefined) snowcfgEntries.set(key, value)
        }
      }
      if (next.cherryPrevious && typeof next.cherryPrevious === 'object' && !Array.isArray(next.cherryPrevious)) {
        for (const [key, value] of Object.entries(pick(next.cherryPrevious, SNOW_CONNECTION_FIELDS))) {
          if (value !== undefined) snowcfgEntries.set(key, value)
        }
      }
      if (snowcfgEntries.size > 0) next.snowcfg = Object.fromEntries(snowcfgEntries)
      else delete next.snowcfg
      delete next.cherryManaged
      delete next.cherryPrevious
    }
    return [{ target: 'snow-config', content: renderJsonFile(next) }]
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'snow-config')?.content
    if (!content) return null
    const config = parseJsonOrThrow(content)
    if (config.cherryManaged === true) {
      const snowcfg = asRecord(config.snowcfg)
      return {
        baseUrl: stringValue(snowcfg.baseUrl),
        apiKey: stringValue(snowcfg.apiKey),
        model: stringValue(snowcfg.advancedModel)
      }
    }
    return extractLegacyCherryJsonConnection(config)
  },
  extractConfig: () => ({})
}

export const glmAcpAgentAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('glm-acp-agent'),
  providerBaseUrls: (provider) => {
    const url = provider.endpointConfigs?.['openai-chat-completions']?.baseUrl
    return url ? [formatApiHost(url)] : []
  },
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelLabel }, reader) {
    const endpoint = resolveSupportedEndpointType(provider, undefined, OPENAI_CHAT_ENDPOINTS, 'openai-chat-completions')
    const baseUrl = formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const primary = stripLegacyCherryJsonFields(
      readAndParseDraftFile('glm-credentials', parseJsonOrThrow, args.files, read)
    )
    return [
      makeDraftFile(
        'glm-credentials',
        renderJsonFile({
          ...primary,
          z_ai_api_key: apiKey,
          base_url: baseUrl,
          model,
          model_name: modelLabel ?? model,
          cherry_managed: true,
          cherry_previous:
            primary.cherry_managed === true ? primary.cherry_previous : pick(primary, GLM_CONNECTION_FIELDS)
        }),
        read
      )
    ]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'GLM ACP Agent' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const config = readValidatedJsonOrNull('glm-credentials', read, 'GLM ACP Agent')
    if (!config) return []
    const cleaned = stripLegacyCherryJsonFields(config)
    const next =
      cleaned.cherry_managed === true
        ? {
            ...omit(cleaned, [...GLM_CONNECTION_FIELDS, 'cherry_managed', 'cherry_previous']),
            ...pick(asRecord(cleaned.cherry_previous), GLM_CONNECTION_FIELDS)
          }
        : cleaned
    return [{ target: 'glm-credentials', content: renderJsonFile(next) }]
  },
  extractConnection(files) {
    const content = getDraftFile(files, 'glm-credentials')?.content
    if (!content) return null
    const config = parseJsonOrThrow(content)
    if (config.cherry_managed === true) {
      return {
        baseUrl: stringValue(config.base_url),
        apiKey: stringValue(config.z_ai_api_key),
        model: stringValue(config.model)
      }
    }
    return extractLegacyCherryJsonConnection(config)
  },
  extractConfig: () => ({})
}

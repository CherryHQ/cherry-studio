import { omit, pick } from 'es-toolkit'
import { stringify as stringifyToml } from 'smol-toml'
import { type Document, isMap, isScalar } from 'yaml'

import {
  clearGooseConnection,
  readManagedGooseConnection,
  writeGooseConnection
} from '@cherrystudio/agent-runtime-goose-acp'
import { gooseCli } from '@cherrystudio/agent-runtime-goose-acp/cli'
import { setGrokAuxiliaryModels } from '@cherrystudio/agent-runtime-grok-acp/cli'
import type { EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { formatApiHost, withoutTrailingApiVersion, withoutTrailingSlash } from '@shared/utils/api'
import { GROK_SESSION_SUMMARY_PATH } from '@shared/utils/apiGateway'

import type { CliConfigAdapter } from './adapters'
import { buildOmpModelsConfig } from './builders'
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

function ompManagedProviderKeys(document: Document): string[] {
  const providers = document.getIn(['providers'])
  if (!isMap(providers)) return []
  return providers.items
    .map((item) => (isScalar(item.key) ? String(item.key.value) : ''))
    .filter((key) => key.startsWith(CHERRY_PROVIDER_PREFIX))
}

function deleteOmpManagedProviders(document: Document): string[] {
  const keys = ompManagedProviderKeys(document)
  for (const key of keys) document.deleteIn(['providers', key])
  return keys
}

function ensureOmpProvidersMap(document: Document): void {
  const existing = document.get('providers', true)
  if (existing == null || (isScalar(existing) && existing.value == null)) {
    document.set('providers', document.createNode({}))
  } else if (!isMap(existing)) {
    throw new Error('invalid OMP models config: expected providers to be an object')
  }
}

function ensureOmpModelRolesMap(document: Document): void {
  const existing = document.get('modelRoles', true)
  if (existing == null || (isScalar(existing) && existing.value == null)) {
    document.set('modelRoles', document.createNode({}))
  } else if (!isMap(existing)) {
    throw new Error('invalid OMP agent config: expected modelRoles to be an object')
  }
}

function writeOmpModelsDocument(
  document: Document,
  resolved: {
    api: ReturnType<typeof resolvePiProviderInfo>['api']
    apiKey: string
    baseUrl: string
    contextWindow?: number
    headers?: Record<string, string>
    input: Array<'image' | 'text'>
    maxTokens?: number
    model: string
    modelLabel: string
    providerKey: string
    reasoning: boolean
  }
): string {
  ensureOmpProvidersMap(document)
  deleteOmpManagedProviders(document)
  // Delegate the provider-node shape to the shared builder so OMP stays in sync with Pi.
  const node = buildOmpModelsConfig({ providers: {} }, resolved).providers[resolved.providerKey]
  document.setIn(['providers', resolved.providerKey], document.createNode(node))
  return document.toString()
}

function writeOmpSettingsDocument(document: Document, resolved: { model: string; providerKey: string }): string {
  ensureOmpModelRolesMap(document)
  document.setIn(['modelRoles', 'default'], `${resolved.providerKey}/${resolved.model}`)
  const legacyProvider = document.getIn(['defaultProvider'])
  if (typeof legacyProvider === 'string' && legacyProvider.startsWith(CHERRY_PROVIDER_PREFIX)) {
    document.deleteIn(['defaultProvider'])
    document.deleteIn(['defaultModel'])
  }
  return document.toString()
}

function clearOmpModelsDocument(document: Document): string[] {
  const deleted = deleteOmpManagedProviders(document)
  if (deleted.length === 0) return deleted
  const providers = document.getIn(['providers'])
  if (isMap(providers) && providers.items.length === 0) document.delete('providers')
  return deleted
}

function clearOmpSettingsDocument(document: Document): boolean {
  let cleared = false
  const defaultRole = document.getIn(['modelRoles', 'default'])
  if (typeof defaultRole === 'string' && defaultRole.startsWith(CHERRY_PROVIDER_PREFIX)) {
    document.deleteIn(['modelRoles', 'default'])
    cleared = true
  }
  const roles = document.get('modelRoles', true)
  if (isMap(roles) && roles.items.length === 0) document.delete('modelRoles')
  const legacyProvider = document.getIn(['defaultProvider'])
  if (typeof legacyProvider === 'string' && legacyProvider.startsWith(CHERRY_PROVIDER_PREFIX)) {
    document.deleteIn(['defaultProvider'])
    document.deleteIn(['defaultModel'])
    cleared = true
  }
  return cleared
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
    const models: Record<string, unknown> = { ...asRecord(existing.models), default: providerKey }
    const summaryKey = args.gateway ? `${providerKey}-session-summary` : providerKey
    setGrokAuxiliaryModels(models, providerKey, summaryKey)
    const modelTable = omitKeysByPrefix(asRecord(existing.model), CHERRY_PROVIDER_PREFIX)
    modelTable[providerKey] = {
      model,
      base_url: baseUrl,
      name: modelLabel ?? model,
      api_key: apiKey,
      ...(endpoint === 'openai-responses' ? { api_backend: 'responses' } : {}),
      ...(modelRecord?.contextWindow ? { context_window: modelRecord.contextWindow } : {}),
      ...(modelRecord?.maxOutputTokens ? { max_completion_tokens: modelRecord.maxOutputTokens } : {})
    }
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
    const modelTable = omitKeysByPrefix(asRecord(existing.model), CHERRY_PROVIDER_PREFIX)
    if (Object.keys(modelTable).length > 0) next.model = modelTable
    else delete next.model
    const models = { ...asRecord(existing.models) }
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
    const defaultKey = stringValue(parsed.models?.default)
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
    const modelsDoc = readAndParseDraftFile('omp-models', parseYamlDocumentOrThrow, args.files, read)
    const settingsDoc = readAndParseDraftFile('omp-settings', parseYamlDocumentOrThrow, args.files, read)
    return [
      makeDraftFile(
        'omp-models',
        writeOmpModelsDocument(modelsDoc, {
          api: piInfo.api,
          apiKey,
          baseUrl: piInfo.baseUrl,
          contextWindow: modelRecord?.contextWindow,
          headers: provider.settings?.extraHeaders,
          input: modelRecord?.inputModalities?.includes('image') ? ['text', 'image'] : ['text'],
          maxTokens: modelRecord?.maxOutputTokens,
          model,
          modelLabel: modelLabel ?? model,
          providerKey,
          reasoning: Boolean(modelRecord?.reasoning)
        }),
        read
      ),
      makeDraftFile('omp-settings', writeOmpSettingsDocument(settingsDoc, { model, providerKey }), read)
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
    const modelsDoc = readYamlDocumentOrNull('omp-models', read)
    if (modelsDoc && clearOmpModelsDocument(modelsDoc).length > 0) {
      files.push({ target: 'omp-models', content: modelsDoc.toString() })
    }
    const settingsDoc = readYamlDocumentOrNull('omp-settings', read)
    if (settingsDoc && clearOmpSettingsDocument(settingsDoc)) {
      files.push({ target: 'omp-settings', content: settingsDoc.toString() })
    }
    return files
  },
  extractConnection(files) {
    const modelsContent = getDraftFile(files, 'omp-models')?.content
    if (!modelsContent) return null
    const models = parseYamlOrThrow(modelsContent)
    const providers = asRecord(models.providers)
    const cherryKey = findCherryProviderKey(providers)
    if (!cherryKey) return null
    const entry = asRecord(providers[cherryKey])
    const firstModel = Array.isArray(entry.models) ? asRecord(entry.models[0]) : undefined
    const fallbackModel = stringValue(firstModel?.id)
    const settingsContent = getDraftFile(files, 'omp-settings')?.content
    let selectedModel: string | undefined
    if (settingsContent) {
      try {
        const settings = parseYamlOrThrow(settingsContent)
        const roles = asRecord(settings.modelRoles)
        const roleDefault = stringValue(roles.default)
        if (roleDefault?.startsWith(`${cherryKey}/`)) {
          selectedModel = roleDefault.slice(cherryKey.length + 1) || undefined
        } else if (roleDefault == null) {
          const legacyProvider = stringValue(settings.defaultProvider)
          const legacyModel = stringValue(settings.defaultModel)
          if (legacyProvider === cherryKey && legacyModel) selectedModel = legacyModel
        }
      } catch {
        // A malformed settings draft must not hide the models connection.
      }
    }
    return {
      baseUrl: stringValue(entry.baseUrl),
      apiKey: stringValue(entry.apiKey),
      model: selectedModel ?? fallbackModel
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

function stripLegacyCherryJsonFields(config: Record<string, any>): Record<string, any> {
  const next = { ...config }
  if (next.providers && typeof next.providers === 'object' && !Array.isArray(next.providers)) {
    const cleanedProviders = omitKeysByPrefix(asRecord(next.providers), CHERRY_PROVIDER_PREFIX)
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
  registry: Record<string, any>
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
      const providers = omitKeysByPrefix(asRecord(registry.providers), CHERRY_PROVIDER_PREFIX)
      const compat = asRecord(providers['openai-compatible'])
      const previous = asRecord(compat.cherryPrevious)
      if (compat.cherryManaged === true) {
        if (Object.hasOwn(previous, 'provider')) providers['openai-compatible'] = previous.provider
        else delete providers['openai-compatible']
      }
      const next = { ...registry }
      if (Object.keys(providers).length > 0) next.providers = providers
      else delete next.providers
      if (
        (compat.cherryManaged === true && next.lastUsedProvider === 'openai-compatible') ||
        (typeof next.lastUsedProvider === 'string' && next.lastUsedProvider.startsWith(CHERRY_PROVIDER_PREFIX))
      ) {
        const fallback = compat.cherryPrevious ? previous.lastUsedProvider : Object.keys(providers)[0]
        if (fallback) next.lastUsedProvider = fallback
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
    providerMap[providerKey] = {
      name: providerKey,
      kind: endpoint === 'anthropic-messages' ? 'anthropic' : 'openai-compatible',
      source: 'custom',
      enabled: true,
      options: { baseURL, apiKey },
      models: {
        [model]: {
          name: modelLabel ?? model,
          ...(Object.keys(limit).length > 0 ? { limit } : {})
        }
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
        const cleaned = omitKeysByPrefix(asRecord(next.provider), CHERRY_PROVIDER_PREFIX)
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
      const snowcfg = {
        ...omit(asRecord(next.snowcfg), SNOW_CONNECTION_FIELDS),
        ...pick(asRecord(next.cherryPrevious), SNOW_CONNECTION_FIELDS)
      }
      if (Object.keys(snowcfg).length > 0) next.snowcfg = snowcfg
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

import { CHERRY_PROVIDER_PREFIX, OPENCODE_SCHEMA } from './constants'
import {
  applyManagedJsonSettings,
  applyWritableTomlSettings,
  applyCodexOptions,
  CLAUDE_MANAGED_ENV_KEYS,
  CLAUDE_MANAGED_PERMISSION_KEYS,
  CLAUDE_MANAGED_TOP_LEVEL_KEYS,
  applyOpenCodeOptions,
  QWEN_WRITABLE_SETTINGS_KEYS
} from './managedKeys'
import type { OmpApi, OpenCodeNpmInfo, PiApi } from './resolvers'
import { sanitizeKimiConfigBlob, sanitizeQwenConfigBlob } from './sanitize'
import { asRecord, cliProviderKeyName, isCherryManagedModel, normalizeUrl, omitKeysByPrefix } from './values'

interface OpenCodeProviderIdentity {
  id: string
  name: string
}

function openCodeProviderRequestOptions(options: Record<string, any>): Record<string, any> {
  const headers = Object.fromEntries(
    Object.entries(asRecord(options.providerHeaders)).filter(([, value]) => typeof value === 'string')
  )
  return Object.keys(headers).length > 0 ? { headers } : {}
}

export function buildClaudeConfig(
  existing: Record<string, any>,
  userBlob: Record<string, any>,
  resolved: { apiKey: string; baseUrl: string; model: string; writePrimaryModel?: boolean }
): Record<string, any> {
  const configEnv = { ...asRecord(userBlob.env) }
  const envBlock: Record<string, any> = { ...configEnv }
  if (resolved.baseUrl) envBlock.ANTHROPIC_BASE_URL = resolved.baseUrl
  if (resolved.apiKey) envBlock.ANTHROPIC_AUTH_TOKEN = resolved.apiKey
  if (resolved.writePrimaryModel === false) delete envBlock.ANTHROPIC_MODEL
  else if (resolved.model) envBlock.ANTHROPIC_MODEL = resolved.model

  const existingEnv =
    existing.env && typeof existing.env === 'object' ? { ...(existing.env as Record<string, any>) } : null
  if (existingEnv) {
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
      if (!(key in envBlock)) delete existingEnv[key]
    }
  }

  const merged: Record<string, any> = { ...existing, ...userBlob }
  for (const key of CLAUDE_MANAGED_TOP_LEVEL_KEYS) {
    if (!(key in userBlob)) delete merged[key]
  }
  const nextPermissions = { ...asRecord(existing.permissions) }
  for (const key of CLAUDE_MANAGED_PERMISSION_KEYS) delete nextPermissions[key]
  const userPermissions = asRecord(userBlob.permissions)
  for (const key of CLAUDE_MANAGED_PERMISSION_KEYS) {
    if (userPermissions[key] !== undefined) nextPermissions[key] = userPermissions[key]
  }
  if (Object.keys(nextPermissions).length > 0) merged.permissions = nextPermissions
  else delete merged.permissions
  merged.env = existingEnv ? { ...existingEnv, ...envBlock } : { ...envBlock }
  return merged
}

/**
 * Codex's own CLI has special-cased behavior when a model_providers[...].name is
 * exactly "OpenAI" (reserved for the remote-compaction mode). When the user's
 * actual provider display name is literally "OpenAI" but remote compaction is
 * off, we must not emit the same literal or the config readback (parser.ts)
 * would misinterpret it as remoteCompaction being on.
 */
function resolveCodexProviderDisplayName(providerName: string, remoteCompaction: boolean): string {
  if (remoteCompaction) return 'OpenAI'
  return providerName === 'OpenAI' ? 'OpenAI (Cherry)' : providerName
}

export function buildCodexConfig(
  existingToml: Record<string, any>,
  resolved: { baseUrl: string; providerName: string; model: string },
  options: Record<string, any>
): Record<string, any> {
  const isValidTokenCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  const existingWindow = existingToml.model_context_window
  const existingCompaction = existingToml.model_auto_compact_token_limit
  const providerKey = `${CHERRY_PROVIDER_PREFIX}${resolved.providerName.replace(/\./g, '-')}`
  const preservedProviders = omitKeysByPrefix(asRecord(existingToml.model_providers), CHERRY_PROVIDER_PREFIX)
  const merged: Record<string, any> = {
    ...existingToml,
    model: resolved.model,
    model_provider: providerKey,
    model_providers: {
      ...preservedProviders,
      [providerKey]: {
        name: resolveCodexProviderDisplayName(resolved.providerName, options.remoteCompaction === true),
        base_url: normalizeUrl(resolved.baseUrl),
        wire_api: 'responses',
        requires_openai_auth: true
      }
    }
  }
  if (isValidTokenCount(options.contextWindow)) merged.model_context_window = options.contextWindow
  else if (isValidTokenCount(existingWindow)) merged.model_context_window = existingWindow
  else delete merged.model_context_window
  if (isValidTokenCount(existingCompaction)) merged.model_auto_compact_token_limit = existingCompaction
  else delete merged.model_auto_compact_token_limit
  applyCodexOptions(merged, options)
  return merged
}

export function buildCodexAuthConfig(existingAuth: Record<string, any>, apiKey: string): Record<string, any> {
  return { ...existingAuth, auth_mode: 'apikey', OPENAI_API_KEY: apiKey }
}

function hasRestorableCodexChatgptAuth(auth: Record<string, any>): boolean {
  const tokens = asRecord(auth.tokens)
  const hasCompleteTokens = ['id_token', 'access_token', 'refresh_token'].every(
    (key) => typeof tokens[key] === 'string' && tokens[key].trim().length > 0
  )
  const lastRefresh = auth.last_refresh
  const hasValidLastRefresh =
    typeof lastRefresh === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(lastRefresh) &&
    Number.isFinite(Date.parse(lastRefresh))
  return hasCompleteTokens && hasValidLastRefresh
}

export function clearCodexApiKeyAuth(existingAuth: Record<string, any>): Record<string, any> | null {
  const nextAuth = { ...existingAuth }
  delete nextAuth.OPENAI_API_KEY

  if (hasRestorableCodexChatgptAuth(nextAuth)) {
    nextAuth.auth_mode = 'chatgpt'
    return nextAuth
  }

  return null
}

// Native V2 model shape: these are provider package options, so they go in `settings`
// (the anthropic/google packages transform them into the wire format). Model `body` is
// raw request JSON, only correct for raw-JSON providers (e.g. DeepSeek/Moonshot), which
// Cherry does not special-case here. The V1 boolean `reasoning` model field is
// accepted-but-unsupported in V2 (ignored with a warning), so it is no longer written.
function buildOpenCodeModelOptions(
  modelConfig: Record<string, any>,
  npmInfo: OpenCodeNpmInfo,
  options: Record<string, any>
): void {
  if (npmInfo.providerType === 'anthropic') {
    if (options.reasoning === true) {
      modelConfig.settings = { thinking: { budgetTokens: 10000, type: 'enabled' } }
    }
    return
  }

  if (npmInfo.providerType === 'google') {
    if (options.reasoning === true) {
      modelConfig.settings = {
        thinkingConfig: { includeThoughts: true, thinkingBudget: -1 }
      }
    }
    return
  }

  if (options.reasoning === true && options.supportsReasoningEffort === true) {
    modelConfig.settings = { reasoningEffort: 'medium' }
  }
}

function openCodeModelLimit(options: Record<string, any>): Record<string, number> | undefined {
  // OpenCode rejects the entire provider when a limit omits context or output.
  if (
    !Number.isInteger(options.contextWindow) ||
    options.contextWindow <= 0 ||
    !Number.isInteger(options.maxOutputTokens) ||
    options.maxOutputTokens <= 0
  )
    return undefined
  return { context: options.contextWindow, output: options.maxOutputTokens }
}

export function buildOpenCodeConfig(
  existing: Record<string, any>,
  provider: OpenCodeProviderIdentity,
  npmInfo: OpenCodeNpmInfo,
  resolved: { apiKey: string; baseUrl: string; model: string; modelLabel?: string },
  options: Record<string, any>
): Record<string, any> {
  const providerName = cliProviderKeyName(provider)
  const providerKey = `${CHERRY_PROVIDER_PREFIX}${providerName}`
  // The models map key is the addressing id sent to the API; `name` is only what
  // OpenCode's UI displays — in gateway mode the id is UUID-prefixed, so show the label.
  const modelConfig: Record<string, any> = { modelID: resolved.model, name: resolved.modelLabel ?? resolved.model }
  const limit = openCodeModelLimit(options)
  if (limit) modelConfig.limit = limit
  buildOpenCodeModelOptions(modelConfig, npmInfo, {
    reasoning: options.reasoning === true,
    supportsReasoningEffort: options.supportsReasoningEffort === true
  })
  const preservedProviders = omitKeysByPrefix(asRecord(existing.providers), CHERRY_PROVIDER_PREFIX)
  const cleaned: Record<string, any> = { ...existing }
  // Drop our stale entries from the deprecated V1 `provider` key; the user's own stay.
  if (cleaned.provider && typeof cleaned.provider === 'object') {
    cleaned.provider = omitKeysByPrefix(cleaned.provider, CHERRY_PROVIDER_PREFIX)
    if (Object.keys(cleaned.provider).length === 0) delete cleaned.provider
  }
  const merged: Record<string, any> = {
    $schema: OPENCODE_SCHEMA,
    ...cleaned,
    // OpenCode's default-model selector. It splits at the FIRST "/", so the model id may
    // itself contain "/" (gateway ids do) but providerKey must not — cliProviderKeyName
    // strips it. Without this field OpenCode falls back to its own last-used model.
    model: `${providerKey}/${resolved.model}`,
    providers: {
      ...preservedProviders,
      [providerKey]: {
        package: npmInfo.package,
        name: providerKey,
        settings: {
          apiKey: resolved.apiKey,
          baseURL: resolved.baseUrl,
          ...openCodeProviderRequestOptions(options)
        },
        models: { [resolved.model]: modelConfig }
      }
    }
  }
  delete merged.autoCompact
  delete merged.maxTurns
  applyOpenCodeOptions(merged, options)
  return merged
}

// Kilo 7.x still loads the V1 AI SDK schema. Keep its persisted config distinct
// from OpenCode V2, including config-only edits and reasoning provider options.
// V1-schema builders for OpenCode-derived tools that still load the V1 AI SDK schema.
export function buildKiloConfig(
  existing: Record<string, any>,
  provider: OpenCodeProviderIdentity,
  npmInfo: OpenCodeNpmInfo,
  resolved: { apiKey: string; baseUrl: string; model: string; modelLabel?: string },
  options: Record<string, any>
): Record<string, any> {
  return buildLegacyOpenCodeConfig(existing, provider, npmInfo, resolved, options, 'https://app.kilo.ai/config.json')
}

export function buildMimocodeConfig(
  existing: Record<string, any>,
  provider: OpenCodeProviderIdentity,
  npmInfo: OpenCodeNpmInfo,
  resolved: { apiKey: string; baseUrl: string; model: string; modelLabel?: string },
  options: Record<string, any>
): Record<string, any> {
  return buildLegacyOpenCodeConfig(existing, provider, npmInfo, resolved, options, OPENCODE_SCHEMA)
}

function buildLegacyOpenCodeConfig(
  existing: Record<string, any>,
  provider: OpenCodeProviderIdentity,
  npmInfo: OpenCodeNpmInfo,
  resolved: { apiKey: string; baseUrl: string; model: string; modelLabel?: string },
  options: Record<string, any>,
  defaultSchema: string
): Record<string, any> {
  const generated = buildOpenCodeConfig(existing, provider, npmInfo, resolved, options)
  const providerKey = `${CHERRY_PROVIDER_PREFIX}${cliProviderKeyName(provider)}`
  const v2Provider = generated.providers[providerKey]
  const model = { ...v2Provider.models[resolved.model] }
  delete model.modelID
  if (model.settings) {
    // Kilo V1 reads this capability flag and Cherry uses it to restore the toggle.
    // OpenCode V2 must continue omitting it, so add it only during V1 conversion.
    model.reasoning = true
    model.options = model.settings
    delete model.settings
  }
  const npm = `@ai-sdk/${npmInfo.providerType}`
  const legacy: Record<string, any> = {
    ...generated,
    $schema: existing.$schema ?? defaultSchema,
    provider: {
      ...omitKeysByPrefix(asRecord(existing.provider), CHERRY_PROVIDER_PREFIX),
      [providerKey]: {
        npm,
        name: providerKey,
        options: v2Provider.settings,
        models: { [resolved.model]: model }
      }
    }
  }
  const preservedProviders = omitKeysByPrefix(asRecord(existing.providers), CHERRY_PROVIDER_PREFIX)
  if (Object.keys(preservedProviders).length > 0) legacy.providers = preservedProviders
  else delete legacy.providers
  return legacy
}

export function buildQwenConfig(
  existing: Record<string, any>,
  resolved: { apiKey: string; baseUrl: string; model: string; modelLabel: string },
  configBlob: Record<string, any>
): Record<string, any> {
  const sanitizedConfigBlob = sanitizeQwenConfigBlob(configBlob)
  const envKey = 'CHERRY_QWEN_API_KEY'
  const existingModels = Array.isArray(existing.modelProviders?.openai) ? [...existing.modelProviders.openai] : []
  const userModels = existingModels.filter((m) => !isCherryManagedModel(m))
  userModels.push({ id: resolved.model, name: resolved.modelLabel, baseUrl: resolved.baseUrl, envKey })

  const existingEnv = omitKeysByPrefix(asRecord(existing.env), 'CHERRY_')
  existingEnv[envKey] = resolved.apiKey

  const security = asRecord(existing.security)
  const merged = {
    ...existing,
    modelProviders: { ...asRecord(existing.modelProviders), openai: userModels },
    env: existingEnv,
    security: {
      ...security,
      auth: { ...asRecord(security.auth), selectedType: 'openai' }
    },
    model: { name: resolved.model }
  }
  applyManagedJsonSettings(merged, sanitizedConfigBlob, QWEN_WRITABLE_SETTINGS_KEYS)
  return merged
}

export function buildKimiConfig(
  existing: Record<string, any>,
  resolved: { apiKey: string; baseUrl: string; model: string; modelKey: string; maxContextSize?: number },
  configBlob: Record<string, any>
): Record<string, any> {
  const sanitizedConfigBlob = sanitizeKimiConfigBlob(configBlob)
  const providerTable = omitKeysByPrefix(asRecord(existing.providers), CHERRY_PROVIDER_PREFIX)
  providerTable[resolved.modelKey] = { type: 'openai', base_url: resolved.baseUrl, api_key: resolved.apiKey }

  const modelsTable = omitKeysByPrefix(asRecord(existing.models), CHERRY_PROVIDER_PREFIX)
  const modelConfig: Record<string, any> = {
    provider: resolved.modelKey,
    model: resolved.model
  }
  if (resolved.maxContextSize !== undefined) modelConfig.max_context_size = resolved.maxContextSize
  modelsTable[resolved.modelKey] = modelConfig

  const merged = { ...existing, default_model: resolved.modelKey, providers: providerTable, models: modelsTable }
  applyWritableTomlSettings(merged, sanitizedConfigBlob)
  return merged
}

export function buildHermesEnvConfig(envMap: Map<string, string>, apiKey: string): Map<string, string> {
  const next = new Map(envMap)
  next.delete('CHERRY_HERMES_API_KEY')
  if (apiKey) next.set('CHERRY_HERMES_API_KEY', apiKey)
  return next
}

export function buildPiModelsConfig(
  existing: Record<string, any>,
  resolved: {
    api: PiApi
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
): Record<string, any> {
  const model: Record<string, any> = {
    id: resolved.model,
    name: resolved.modelLabel,
    reasoning: resolved.reasoning,
    input: resolved.input
  }
  if (resolved.contextWindow !== undefined) model.contextWindow = resolved.contextWindow
  if (resolved.maxTokens !== undefined) model.maxTokens = resolved.maxTokens

  const provider: Record<string, any> = {
    baseUrl: resolved.baseUrl,
    api: resolved.api,
    apiKey: resolved.apiKey,
    models: [model]
  }
  if (resolved.headers && Object.keys(resolved.headers).length > 0) provider.headers = resolved.headers

  return {
    ...existing,
    providers: {
      ...omitKeysByPrefix(asRecord(existing.providers), CHERRY_PROVIDER_PREFIX),
      [resolved.providerKey]: provider
    }
  }
}

export function buildPiSettingsConfig(
  existing: Record<string, any>,
  resolved: { model: string; providerKey: string }
): Record<string, any> {
  return { ...existing, defaultProvider: resolved.providerKey, defaultModel: resolved.model }
}

export function buildOmpModelsConfig(
  existing: Record<string, any>,
  resolved: {
    api: OmpApi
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
): Record<string, any> {
  // OMP inherits Pi's provider schema; delegate so the node shape stays in sync.
  // OmpApi is an alias of PiApi, so the resolved shape is identical.
  return buildPiModelsConfig(existing, resolved)
}

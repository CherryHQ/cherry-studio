import type { ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { Socket } from 'node:net'
import path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import { openClawCli } from '@cherrystudio/agent-runtime-openclaw-acp/cli'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import { atomicWriteFile, remove, removeDir } from '@main/utils/file'
import {
  createOutputTail,
  crossPlatformSpawn,
  removeEnvProxy,
  terminateProcessTree,
  waitForProcessExit
} from '@main/utils/processRunner'
import { getRawShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import type { EndpointType, Model as DataModel, UniqueModelId } from '@shared/data/types/model'
import {
  CURRENCY,
  ENDPOINT_TYPE,
  MODEL_CAPABILITY,
  parseUniqueModelId,
  UniqueModelIdSchema
} from '@shared/data/types/model'
import type { Provider as DataProvider } from '@shared/data/types/provider'
import type { BinaryAvailability } from '@shared/types/binary'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'
import type { OperationResult } from '@shared/types/codeTools'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { formatApiHost, hasApiVersion, withoutTrailingSlash } from '@shared/utils/api'
import { formatGatewayModelId, INTERNAL_CREDENTIAL_PREFIX } from '@shared/utils/apiGateway'
import { isGatewayRoutableModel, isNonChatModel } from '@shared/utils/model'
import { isAgentOnlyProvider, resolveCanonicalChatEndpoint } from '@shared/utils/provider'
import { redactSecretText } from '@shared/utils/redaction'

import type { Model, Provider, ProviderType, VertexProvider } from './openClawProviderTypes'
import { DEFAULT_KILL_TIMEOUT_MS } from './process'
import { vertexAiService } from './VertexAiService'

const logger = loggerService.withContext('OpenClawService')

const openclawConfigDir = () => application.getPath('external.openclaw.config')
const GATEWAY_PROVIDER_KEY = `cherry-${openClawCli.gatewayProviderId}`
const openclawConfigPath = (): AbsoluteFilePath =>
  AbsoluteFilePathSchema.parse(path.join(openclawConfigDir(), 'openclaw.json'))
const openclawConfigBakPath = () => path.join(openclawConfigDir(), 'openclaw.json.bak')
const openclawLegacyConfigPath = () => path.join(openclawConfigDir(), 'openclaw.cherry.json')
const DEFAULT_GATEWAY_PORT = 18790
const GATEWAY_PROBE_INTERVAL_MS = 5000
const GATEWAY_STARTUP_TIMEOUT_MS = 60_000
const GATEWAY_OUTPUT_TAIL_LIMIT = 4096
const OPENCLAW_COMMAND_TIMEOUT_MS = 10000
const OPENCLAW_SCHEMA_TIMEOUT_MS = 30000
const OPENCLAW_VERSION_TIMEOUT_MS = 5000
// These messages indicate that the CLI does not recognize the subcommand.
const OPENCLAW_UNSUPPORTED_SCHEMA_COMMAND =
  /(?:unknown|unrecognized|invalid) (?:command|subcommand)\b|too many arguments for ['"]config['"]|not a command/i
const OPENCLAW_WARNING_LINE =
  /^\s*(?:(?:\(node:\d+\)\s+)?(?:\[DEP\d+\]\s+)?(?:ExperimentalWarning|DeprecationWarning|Warning|TimeoutOverflowWarning):|\(Use `node --trace-(?:warnings|deprecation) .*\))/
const OPENCLAW_COMMAND_CAPTURE_LIMIT_BYTES = 1024 * 1024
const OPENCLAW_SCHEMA_CAPTURE_LIMIT_BYTES = 32 * 1024 * 1024
const OPENCLAW_DIAGNOSTIC_LIMIT = 2000
const OPENCLAW_VISIBLE_ISSUE_LIMIT = 3
const OPENCLAW_CONFIG_FILE_MODE = 0o600

type OpenClawPreflightFailureKind =
  | 'binary_incompatible'
  | 'external_config_invalid'
  | 'preflight_failed'
  | 'preflight_timeout'
  | 'schema_check_failed'

type OpenClawRuntime = {
  path: AbsoluteFilePath
  env: Record<string, string>
  version?: string
}

type OpenClawCommandResult = {
  exitCode: number | null
  stdout: string
  stderr: string
  outputTruncated: boolean
}

type OpenClawCommandOptions = {
  stdoutLimitBytes?: number
  timeoutMs?: number
  timeoutFailureKind?: 'preflight_failed' | 'preflight_timeout'
}

type OpenClawValidationIssue = {
  path: string
  message: string
  allowedValues?: unknown[]
}

type OpenClawConfigSchemaNode = {
  type?: string | string[]
  const?: unknown
  enum?: unknown[]
  $ref?: string
  properties?: Record<string, OpenClawConfigSchemaNode>
  additionalProperties?: boolean | OpenClawConfigSchemaNode
  items?: OpenClawConfigSchemaNode | OpenClawConfigSchemaNode[]
  anyOf?: OpenClawConfigSchemaNode[]
  oneOf?: OpenClawConfigSchemaNode[]
  allOf?: OpenClawConfigSchemaNode[]
}

interface OpenClawValidationReport {
  valid: boolean
  missing?: boolean
  path?: string
  issues: OpenClawValidationIssue[]
  warnings: OpenClawValidationIssue[]
}

type OwnedGateway = {
  child: ChildProcess
  port: number
  launch?: GatewayLaunch
  retained?: boolean
  stopping?: boolean
}

function sanitizeOpenClawDiagnostic(diagnostic: string): string {
  return redactSecretText(diagnostic).slice(0, OPENCLAW_DIAGNOSTIC_LIMIT)
}

function isCherryManagedConfigPath(configPath: string): boolean {
  return configPath.startsWith('models.providers.cherry-')
}

const PERMISSIVE_CONFIG_SCHEMA: OpenClawConfigSchemaNode = {}

function schemaIncludesType(schema: OpenClawConfigSchemaNode, type: string): boolean {
  if (schema.type === undefined) return true
  return Array.isArray(schema.type) ? schema.type.includes(type) : schema.type === type
}

function combineSchemaConstraints(schemas: OpenClawConfigSchemaNode[]): OpenClawConfigSchemaNode {
  if (schemas.length === 1) return schemas[0]
  return { allOf: schemas }
}

function findSchemaAtPath(
  schema: OpenClawConfigSchemaNode,
  [segment, ...remaining]: string[]
): OpenClawConfigSchemaNode | undefined {
  if (segment === undefined) return schema

  let directChild: OpenClawConfigSchemaNode | undefined
  if (segment === '[]') {
    if (!schemaIncludesType(schema, 'array')) return undefined
    if (Array.isArray(schema.items)) directChild = { anyOf: schema.items }
    else directChild = schema.items ?? PERMISSIVE_CONFIG_SCHEMA
  } else {
    if (!schemaIncludesType(schema, 'object')) return undefined
    const property = segment === '*' ? undefined : schema.properties?.[segment]
    if (property) directChild = property
    else if (typeof schema.additionalProperties === 'object') directChild = schema.additionalProperties
    else if (schema.additionalProperties !== false) directChild = PERMISSIVE_CONFIG_SCHEMA
    else return undefined
  }

  const constraints: OpenClawConfigSchemaNode[] = []
  const directConstraint = findSchemaAtPath(directChild, remaining)
  if (!directConstraint) return undefined
  constraints.push(directConstraint)

  for (const branch of schema.allOf ?? []) {
    const branchConstraint = findSchemaAtPath(branch, [segment, ...remaining])
    if (!branchConstraint) return undefined
    constraints.push(branchConstraint)
  }

  for (const alternatives of [schema.anyOf, schema.oneOf]) {
    if (!alternatives) continue
    const branchConstraints = alternatives.flatMap((branch) => {
      const branchConstraint = findSchemaAtPath(branch, [segment, ...remaining])
      return branchConstraint ? [branchConstraint] : []
    })
    if (branchConstraints.length === 0) return undefined
    constraints.push(branchConstraints.length === 1 ? branchConstraints[0] : { anyOf: branchConstraints })
  }

  return combineSchemaConstraints(constraints)
}

function schemaSupportsPath(schema: OpenClawConfigSchemaNode, pathSegments: string[]): boolean {
  return findSchemaAtPath(schema, pathSegments) !== undefined
}

function schemaTypeMatches(type: string | string[] | undefined, value: unknown): boolean {
  if (type === undefined) return true
  const types = Array.isArray(type) ? type : [type]
  return types.some((candidate) => {
    if (candidate === 'null') return value === null
    if (candidate === 'array') return Array.isArray(value)
    if (candidate === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    if (candidate === 'integer') return typeof value === 'number' && Number.isInteger(value)
    return typeof value === candidate
  })
}

function schemaValueMatches(schema: OpenClawConfigSchemaNode, value: unknown): boolean {
  if (!schemaTypeMatches(schema.type, value)) return false
  if (schema.const !== undefined && !Object.is(schema.const, value)) return false
  if (schema.enum !== undefined && !schema.enum.some((candidate) => Object.is(candidate, value))) return false
  if (schema.anyOf !== undefined && !schema.anyOf.some((branch) => schemaValueMatches(branch, value))) return false
  if (schema.oneOf !== undefined && !schema.oneOf.some((branch) => schemaValueMatches(branch, value))) return false
  if (schema.allOf !== undefined && !schema.allOf.every((branch) => schemaValueMatches(branch, value))) return false
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return true

  return Object.entries(schema.properties ?? {}).every(
    ([key, property]) => !(key in value) || schemaValueMatches(property, (value as Record<string, unknown>)[key])
  )
}

function projectDirectSchemaValue(schema: OpenClawConfigSchemaNode, value: unknown): unknown {
  if (Array.isArray(value)) {
    if (schema.items === undefined) return value
    return value.map((item, index) => {
      const itemSchema = Array.isArray(schema.items) ? schema.items[index] : schema.items
      return itemSchema ? projectSchemaSupportedValue(itemSchema, item) : item
    })
  }

  if (value === null || typeof value !== 'object') return value
  if (schema.properties === undefined && schema.additionalProperties === undefined) return value

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, childValue]) => {
      const property = schema.properties?.[key]
      if (property) return [[key, projectSchemaSupportedValue(property, childValue)]]
      if (typeof schema.additionalProperties === 'object') {
        return [[key, projectSchemaSupportedValue(schema.additionalProperties, childValue)]]
      }
      return schema.additionalProperties === false ? [] : [[key, childValue]]
    })
  )
}

function mergeAlternativeProjections(values: unknown[]): unknown {
  if (values.length === 1) return values[0]
  if (values.every(Array.isArray)) {
    const arrays = values as unknown[][]
    return Array.from({ length: Math.max(...arrays.map((value) => value.length)) }, (_, index) =>
      mergeAlternativeProjections(arrays.flatMap((value) => (index in value ? [value[index]] : [])))
    )
  }
  if (values.every((value) => value !== null && typeof value === 'object' && !Array.isArray(value))) {
    const objects = values as Record<string, unknown>[]
    return Object.fromEntries(
      [...new Set(objects.flatMap((value) => Object.keys(value)))].map((key) => [
        key,
        mergeAlternativeProjections(objects.flatMap((value) => (key in value ? [value[key]] : [])))
      ])
    )
  }
  return values[0]
}

function projectSchemaSupportedValue(schema: OpenClawConfigSchemaNode, value: unknown): unknown {
  let projected = projectDirectSchemaValue(schema, value)

  for (const branch of schema.allOf ?? []) {
    projected = projectSchemaSupportedValue(branch, projected)
  }

  for (const alternatives of [schema.anyOf, schema.oneOf]) {
    if (!alternatives || alternatives.length === 0) continue
    const matchingAlternatives = alternatives.filter((branch) => schemaValueMatches(branch, value))
    const selectedAlternatives = matchingAlternatives.length > 0 ? matchingAlternatives : alternatives
    projected = mergeAlternativeProjections(
      selectedAlternatives.map((branch) => projectSchemaSupportedValue(branch, projected))
    )
  }

  return projected
}

function pickSchemaSupportedProperties(
  schema: OpenClawConfigSchemaNode,
  basePath: string[],
  value: unknown
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}

  const schemaNode = findSchemaAtPath(schema, basePath)
  if (!schemaNode) return {}
  return projectSchemaSupportedValue(schemaNode, value) as Record<string, unknown>
}

class OpenClawPreflightError extends Error {
  public readonly kind: OpenClawPreflightFailureKind

  constructor(kind: OpenClawPreflightFailureKind, sanitizedMessage: string) {
    super(sanitizeOpenClawDiagnostic(sanitizedMessage))
    this.kind = kind
  }
}

export type GatewayStatus = 'stopped' | 'starting' | 'running' | 'error'

export interface HealthInfo {
  status: 'healthy' | 'unhealthy'
  gatewayPort: number
}

type GatewayHealthProbeResult = { status: 'healthy' } | { status: 'unhealthy'; error: string }

export interface OpenClawGatewayAuthConfig {
  mode?: string
  token?: unknown
  password?: unknown
  [key: string]: unknown
}

const SECRET_REF_SOURCES = new Set(['env', 'file', 'exec', 'store'])
const ENV_SECRET_SHORTHAND_RE = /^\$[A-Z][A-Z0-9_]{0,127}$/
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function isSecretRefObject(value: unknown): boolean {
  const record = asPlainObject(value)
  if (!record) return false
  return (
    typeof record.source === 'string' &&
    SECRET_REF_SOURCES.has(record.source) &&
    typeof record.id === 'string' &&
    record.id.trim().length > 0
  )
}

function scanEnvTemplates(value: string): { hasSubstitution: boolean; resolved: string } {
  let hasSubstitution = false
  const chunks: string[] = []
  let lastEnd = 0
  for (let index = value.indexOf('$'); index !== -1; index = value.indexOf('$', index + 1)) {
    const escaped = value[index + 1] === '$' && value[index + 2] === '{'
    if (!escaped && value[index + 1] !== '{') continue
    const start = index + (escaped ? 3 : 2)
    const end = value.indexOf('}', start)
    if (end === -1) continue
    const body = value.slice(start, end)
    const defaultIndex = body.indexOf(':-')
    const name = defaultIndex === -1 ? body : body.slice(0, defaultIndex)
    const defaultValue = defaultIndex === -1 ? undefined : body.slice(defaultIndex + 2)
    if (!ENV_VAR_NAME_RE.test(name) || defaultValue?.includes('$') || defaultValue?.includes('{')) continue
    if (escaped) {
      chunks.push(value.slice(lastEnd, index), `\${${body}}`)
      lastEnd = end + 1
    } else {
      hasSubstitution = true
    }
    index = end
  }
  if (!chunks.length) return { hasSubstitution, resolved: value }
  chunks.push(value.slice(lastEnd))
  return { hasSubstitution, resolved: chunks.join('') }
}

function isEnvTemplateSecretString(value: string): boolean {
  const trimmed = value.trim()
  return (
    ENV_SECRET_SHORTHAND_RE.test(trimmed) ||
    trimmed.startsWith('secretref-env:') ||
    trimmed.startsWith('__env__:') ||
    scanEnvTemplates(value).hasSubstitution
  )
}

function isSecretRefInput(value: unknown): boolean {
  return isSecretRefObject(value) || (typeof value === 'string' && isEnvTemplateSecretString(value))
}

function hasConfiguredSecretInput(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  return isSecretRefObject(value)
}

function extractLiteralSecret(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || isEnvTemplateSecretString(value)) return ''
  return scanEnvTemplates(value).resolved
}

function resolveGatewayAuthMode(auth: OpenClawGatewayAuthConfig | undefined): string {
  const explicitMode = typeof auth?.mode === 'string' ? auth.mode.trim() : ''
  if (explicitMode) return explicitMode
  return hasConfiguredSecretInput(auth?.password) && !hasConfiguredSecretInput(auth?.token) ? 'password' : 'token'
}

export interface OpenClawConfig {
  gateway?: {
    mode?: 'local' | 'remote'
    port?: number
    auth?: OpenClawGatewayAuthConfig
  }
  agents?: {
    defaults?: {
      model?: {
        primary?: string
      }
    }
  }
  models?: {
    mode?: string
    providers?: Record<string, OpenClawProviderConfig>
  }
  update?: {
    checkOnStart?: boolean
  }
}

export interface OpenClawModelConfig {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: string[]
  cost?: {
    input: number
    output: number
    cacheRead?: number
    cacheWrite?: number
    tieredPricing?: Array<{
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      range: [number, number] | [number]
    }>
  }
  [key: string]: unknown
}

export interface OpenClawProviderConfig {
  baseUrl: string
  apiKey: string
  api: string
  headers?: Record<string, string>
  models: OpenClawModelConfig[]
}

type OpenClawSyncModel = Model &
  Pick<OpenClawModelConfig, 'contextWindow' | 'maxTokens' | 'reasoning' | 'input' | 'cost'>
type OpenClawSyncProvider = Provider & { headers?: Record<string, string> }

/**
 * OpenClaw API types
 * - 'openai-completions': For OpenAI-compatible chat completions API
 * - 'anthropic-messages': For Anthropic Messages API format
 */
const OPENCLAW_API_TYPES = {
  OPENAI: 'openai-completions',
  ANTHROPIC: 'anthropic-messages',
  OPENAI_RESPOSNE: 'openai-responses'
} as const

/**
 * Placeholder API keys for providers that don't require authentication.
 * OpenClaw requires a non-empty apiKey value even for local providers.
 * Keys are matched by provider preset/id first, then by provider type.
 */
const NO_KEY_PLACEHOLDERS: Record<string, string> = Object.assign(Object.create(null), {
  gpustack: 'gpustack',
  ollama: 'ollama',
  lmstudio: 'lmstudio'
})

/**
 * Providers that always use Anthropic API format
 */
const ANTHROPIC_ONLY_PROVIDERS: ProviderType[] = ['anthropic', 'vertex-anthropic']

const UNSUPPORTED_SYNC_PROVIDER_IDS = new Set(['azure-openai', 'aws-bedrock', 'vertexai', 'vertex-anthropic'])

/**
 * Endpoint types that use Anthropic API format
 * These are values from model.endpoint_type field
 */
const ANTHROPIC_ENDPOINT_TYPES = ['anthropic']

/**
 * Check if a model should use Anthropic API based on endpoint_type
 */
function isAnthropicEndpointType(model: Model): boolean {
  const endpointType = model.endpoint_type
  return endpointType ? ANTHROPIC_ENDPOINT_TYPES.includes(endpointType) : false
}

interface GatewayLaunch {
  configPath: AbsoluteFilePath
  selection: UniqueModelId
  dispose: () => Promise<void>
}

async function readOptionalText(file: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function withoutCherryProviders(serialized: string): string {
  const config = JSON.parse(serialized) as OpenClawConfig
  removeCherryProviders(config)
  return JSON.stringify(config, null, 2)
}

/** Drops every Cherry-generated provider, and a primary model that pointed at one. */
function removeCherryProviders(config: OpenClawConfig): void {
  const providers = config.models?.providers
  if (providers) {
    config.models!.providers = Object.fromEntries(
      Object.entries(providers).filter(([key]) => !key.startsWith('cherry-'))
    )
  }
  if (config.agents?.defaults?.model?.primary?.startsWith('cherry-')) delete config.agents.defaults.model
}

/**
 * OpenClaw caches every provider it served in each agent's models.json. Removes the gateway provider only
 * when it still holds a scoped credential, which no longer authorizes anything once its gateway exits.
 */
async function pruneScopedGatewayModels(stateDirectory: string): Promise<void> {
  const agents = path.join(stateDirectory, 'agents')
  const names = await fs.promises.readdir(agents).catch(() => [])
  for (const name of names) {
    const file = path.join(agents, name, 'agent', 'models.json')
    try {
      const document = JSON.parse(await fs.promises.readFile(file, 'utf8'))
      const apiKey = document?.providers?.[GATEWAY_PROVIDER_KEY]?.apiKey
      if (typeof apiKey !== 'string' || !apiKey.startsWith(INTERNAL_CREDENTIAL_PREFIX)) continue
      delete document.providers[GATEWAY_PROVIDER_KEY]
      await atomicWriteFile(AbsoluteFilePathSchema.parse(file), JSON.stringify(document, null, 2), {
        mode: OPENCLAW_CONFIG_FILE_MODE
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        logger.warn('Failed to prune the scoped gateway provider from OpenClaw models', error as Error)
    }
  }
}

/**
 * Type guard to check if a provider is a VertexProvider
 */
function isVertexProvider(provider: Provider): provider is VertexProvider {
  return provider.type === 'vertexai'
}

@Injectable('OpenClawService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ProcessManager'])
export class OpenClawService extends BaseService {
  private gatewayStatus: GatewayStatus = 'stopped'
  private gatewayPort: number = DEFAULT_GATEWAY_PORT
  private gatewayAuthToken: string = ''
  /** `launch` is the private config and credential of a gateway model; absent when it runs on the user's config. */
  private gatewayProcess?: OwnedGateway
  /** The last selection synced this session; undefined falls back to the saved preference. */
  private gatewaySelection: UniqueModelId | null | undefined
  /** Serializes config writes with the gateway lifecycle so neither observes a half-written file. */
  private readonly configMutex = new Mutex()
  /** Serializes gateway lease acquisition, release, and shutdown transitions. */
  private readonly gatewayLifecycleMutex = new Mutex()
  private startingGateway = false
  /** Sessions holding the gateway open. */
  private readonly gatewayLeases = new Set<symbol>()
  // Bumped by every setGatewayStatus; probes discard results from an older generation.
  private gatewayTransitionId = 0

  public get gatewayUrl(): string {
    return `ws://127.0.0.1:${this.gatewayPort}/ws`
  }

  public isRunning(): boolean {
    return (
      this.startingGateway ||
      this.gatewayLeases.size > 0 ||
      Boolean(this.getLiveOwnedGateway()) ||
      this.gatewayStatus === 'starting' ||
      this.gatewayStatus === 'running'
    )
  }

  protected async onInit(): Promise<void> {
    application.get('CacheService').setShared('feature.openclaw.gateway_status', this.gatewayStatus)
  }

  protected async onReady(): Promise<void> {
    // Align the probe port with the persisted preference so external gateways on a
    // custom port are detected before any sync/start runs this session.
    this.syncGatewayPortFromPreference()
    this.registerDisposable(
      application
        .get('PreferenceService')
        .subscribeChange('feature.openclaw.gateway_port', () => this.onGatewayPortPreferenceChanged())
    )
    // Report a gateway that died without telling us; registerInterval is lifecycle-cleaned.
    this.registerInterval(() => this.probeGatewayTick(), GATEWAY_PROBE_INTERVAL_MS)
    // A gateway that exited with Cherry may have left its scoped provider in OpenClaw's model cache.
    void pruneScopedGatewayModels(openclawConfigDir())
  }

  private syncGatewayPortFromPreference(): void {
    const port = application.get('PreferenceService').get('feature.openclaw.gateway_port')
    if (Number.isInteger(port) && port >= 1 && port <= 65535) this.gatewayPort = port
  }

  private getLiveOwnedGateway(): OwnedGateway | undefined {
    const owned = this.gatewayProcess
    return owned && owned.child.exitCode === null && owned.child.signalCode === null ? owned : undefined
  }

  private onGatewayPortPreferenceChanged(): void {
    // A failed probe can mark the gateway stopped before its child exits.
    if (this.startingGateway || this.getLiveOwnedGateway()) return
    if (this.gatewayStatus === 'stopped' || this.gatewayStatus === 'error') this.syncGatewayPortFromPreference()
  }

  private gatewayPortConflict(targetPort: number): OperationResult | undefined {
    const owned = this.getLiveOwnedGateway()
    if (!owned || owned.port === targetPort) return undefined
    return {
      success: false,
      message: t('openclaw.errors.port_change_requires_stop', { currentPort: owned.port, targetPort })
    }
  }

  protected async onStop(): Promise<void> {
    const owned = this.getLiveOwnedGateway()
    if (owned) {
      owned.stopping = true
      await terminateProcessTree(owned.child, true, 'OpenClaw gateway')
    }
  }

  /** Single gateway-status-transition point for the main-owned shared snapshot. */
  private setGatewayStatus(status: GatewayStatus, options?: { force?: boolean }): void {
    if (!options?.force && this.gatewayStatus === status) return
    this.gatewayStatus = status
    this.gatewayTransitionId++
    this.onGatewayPortPreferenceChanged()
    application.get('CacheService').setShared('feature.openclaw.gateway_status', this.gatewayStatus)
  }

  /**
   * Generation snapshot for mid-flight probes: a monotonic transition counter
   * (covers stop→start cycles that revisit the same status) plus the port,
   * which can change without a transition via syncConfig.
   */
  private gatewayGeneration(): { transitionId: number; port: number } {
    return { transitionId: this.gatewayTransitionId, port: this.gatewayPort }
  }

  private gatewayGenerationChanged(before: { transitionId: number; port: number }): boolean {
    return this.gatewayTransitionId !== before.transitionId || this.gatewayPort !== before.port
  }

  /** Apply a fresh probe result against the pre-probe status (generation already verified by callers). */
  private reconcileGatewayStatus(health: HealthInfo['status'], statusBefore: GatewayStatus): void {
    if (health === 'healthy' && statusBefore !== 'running') {
      logger.info(`Detected externally running gateway on port ${this.gatewayPort}`)
      this.setGatewayStatus('running')
    } else if (health === 'unhealthy' && statusBefore === 'running') {
      logger.warn(`Gateway on port ${this.gatewayPort} is no longer reachable, marking as stopped`)
      this.setGatewayStatus('stopped')
    }
  }

  /**
   * One periodic probe tick: liveness of the gateway this service believes is
   * running, so a death nobody reported surfaces as an event. Discovery of a
   * gateway this service never started is a read-time concern — `getStatus()`
   * probes for it — so an idle service does no background IO.
   */
  private async probeGatewayTick(): Promise<void> {
    if (this.gatewayStatus !== 'running') return
    const generationBefore = this.gatewayGeneration()
    const statusBefore = this.gatewayStatus
    try {
      const { status } = await this.checkGatewayHealth()
      // Any transition or port change that completed mid-probe invalidates its result.
      if (this.gatewayGenerationChanged(generationBefore)) return
      this.reconcileGatewayStatus(status, statusBefore)
    } catch (error) {
      // Unreachable gateways surface as an unhealthy result, not an exception; only
      // unexpected errors land here.
      logger.warn('OpenClaw gateway health probe failed', error as Error)
    }
  }

  /** Resolve the same live executable path the management UI reports. */
  private async findOpenClawBinary(): Promise<Exclude<BinaryAvailability, { source: 'none' }> | null> {
    const snapshot = (await application.get('BinaryManager').getToolSnapshots(['openclaw'])).openclaw
    return snapshot.availability.source === 'none' ? null : snapshot.availability
  }

  private async resolveOpenClawRuntime(): Promise<OpenClawRuntime> {
    const managedShellEnv = await refreshShellEnv()
    const openclaw = await this.findOpenClawBinary()
    if (!openclaw) {
      throw new Error('OpenClaw binary not found. Please install OpenClaw first.')
    }

    return {
      path: AbsoluteFilePathSchema.parse(openclaw.path),
      ...(openclaw.source !== 'system' ? { version: openclaw.version } : {}),
      env: openclaw.source === 'system' ? await getRawShellEnv() : managedShellEnv
    }
  }

  private runOpenClawCommand(
    openclawPath: AbsoluteFilePath,
    args: string[],
    env: Record<string, string>,
    options: OpenClawCommandOptions = {}
  ): Promise<OpenClawCommandResult> {
    return new Promise((resolve, reject) => {
      let proc: ReturnType<typeof crossPlatformSpawn>
      try {
        proc = crossPlatformSpawn(openclawPath, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe']
        })
      } catch (error) {
        const summary = this.sanitizeDiagnostic(error instanceof Error ? error.message : String(error))
        logger.warn('OpenClaw preflight command could not start', { summary })
        reject(new OpenClawPreflightError('preflight_failed', t('openclaw.errors.preflight_failed')))
        return
      }

      const stdoutCapture = this.createOutputCapture(options.stdoutLimitBytes)
      const stderrCapture = this.createOutputCapture()
      const timeoutMs = options.timeoutMs ?? OPENCLAW_COMMAND_TIMEOUT_MS
      const timeoutFailureKind = options.timeoutFailureKind ?? 'preflight_failed'
      let outputTruncated = false
      let settled = false

      proc.stdout?.on('data', (chunk) => {
        if (stdoutCapture.append(chunk)) outputTruncated = true
      })
      proc.stderr?.on('data', (chunk) => {
        if (stderrCapture.append(chunk)) outputTruncated = true
      })

      const timeoutId = setTimeout(() => {
        if (settled) return
        proc.kill('SIGKILL')
        settled = true
        logger.warn('OpenClaw preflight command timed out', { timeoutMs })
        const message =
          timeoutFailureKind === 'preflight_timeout'
            ? t('openclaw.errors.preflight_timeout', { seconds: timeoutMs / 1000 })
            : t('openclaw.errors.preflight_failed')
        reject(new OpenClawPreflightError(timeoutFailureKind, message))
      }, timeoutMs)

      proc.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        logger.warn('OpenClaw preflight command failed', { summary: this.sanitizeDiagnostic(error.message) })
        reject(new OpenClawPreflightError('preflight_failed', t('openclaw.errors.preflight_failed')))
      })

      proc.on('close', (exitCode) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        resolve({
          exitCode,
          stdout: stdoutCapture.read(),
          stderr: stderrCapture.read(),
          outputTruncated
        })
      })
    })
  }

  private createOutputCapture(limitBytes = OPENCLAW_COMMAND_CAPTURE_LIMIT_BYTES) {
    const chunks: Buffer[] = []
    let capturedBytes = 0

    return {
      append: (chunk: Buffer | string): boolean => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const remaining = Math.max(0, limitBytes - capturedBytes)
        const retainedBytes = Math.min(bytes.length, remaining)
        if (retainedBytes > 0) {
          chunks.push(bytes.subarray(0, retainedBytes))
          capturedBytes += retainedBytes
        }
        return bytes.length > retainedBytes
      },
      read: (): string => Buffer.concat(chunks).toString('utf8')
    }
  }

  private sanitizeDiagnostic(diagnostic: string | OpenClawValidationIssue | OpenClawValidationIssue[]): string {
    return sanitizeOpenClawDiagnostic(typeof diagnostic === 'string' ? diagnostic : JSON.stringify(diagnostic))
  }

  private parseValidationResult(result: OpenClawCommandResult): OpenClawValidationReport {
    const fail = (): never => {
      throw new OpenClawPreflightError('preflight_failed', t('openclaw.errors.preflight_failed'))
    }

    if (result.outputTruncated) fail()

    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      fail()
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail()

    const report = parsed as Record<string, unknown>
    const isIssue = (issue: unknown): issue is OpenClawValidationIssue => {
      if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return false
      const candidate = issue as Record<string, unknown>
      return (
        typeof candidate.path === 'string' &&
        typeof candidate.message === 'string' &&
        (candidate.allowedValues === undefined || Array.isArray(candidate.allowedValues))
      )
    }

    if (typeof report.valid !== 'boolean') fail()
    if (report.path !== undefined && typeof report.path !== 'string') fail()
    if (report.error !== undefined && typeof report.error !== 'string') fail()
    if (report.issues !== undefined && (!Array.isArray(report.issues) || !report.issues.every(isIssue))) fail()
    if (report.warnings !== undefined && (!Array.isArray(report.warnings) || !report.warnings.every(isIssue))) fail()
    const valid = report.valid as boolean
    const reportPath = report.path as string | undefined
    const issues = (report.issues ?? []) as OpenClawValidationIssue[]
    const warnings = (report.warnings ?? []) as OpenClawValidationIssue[]
    // Fresh installs without openclaw.json emit { valid: false, path, error: "file not found" } with exit code 1 (or 0 in mocks).
    if (!valid && issues.length === 0) {
      if (
        (result.exitCode === 0 || result.exitCode === 1) &&
        typeof report.error === 'string' &&
        /\bfile not found\b/i.test(report.error)
      ) {
        return {
          valid: false,
          missing: true,
          ...(reportPath !== undefined ? { path: reportPath } : {}),
          issues: [],
          warnings
        }
      }
      fail()
    }
    if ((valid && result.exitCode !== 0) || (!valid && result.exitCode !== 1)) fail()

    return {
      valid,
      ...(reportPath !== undefined ? { path: reportPath } : {}),
      issues,
      warnings
    }
  }

  private formatValidationDetails(issues: OpenClawValidationIssue[]): string {
    const visible = issues
      .slice(0, OPENCLAW_VISIBLE_ISSUE_LIMIT)
      .map((issue) => this.sanitizeDiagnostic(`${issue.path}: ${issue.message}`))
    const remaining = issues.length - visible.length
    if (remaining > 0) {
      visible.push(t('openclaw.errors.more_issues', { count: remaining }))
    }
    return visible.length > 0 ? `\n${visible.join('\n')}` : ''
  }

  private async validateConfig(
    runtime: OpenClawRuntime,
    configPath: AbsoluteFilePath
  ): Promise<OpenClawValidationReport> {
    try {
      const result = await this.runOpenClawCommand(runtime.path, ['config', 'validate', '--json'], {
        ...runtime.env,
        OPENCLAW_CONFIG_PATH: configPath
      })
      const report = this.parseValidationResult(result)
      if (report.path === undefined || path.resolve(report.path) !== path.resolve(configPath)) {
        logger.warn('OpenClaw config validation used an unexpected config path', {
          expectedPath: configPath,
          reportedPath: report.path ?? null
        })
        throw new OpenClawPreflightError(
          'binary_incompatible',
          t('openclaw.errors.binary_incompatible', { details: '' })
        )
      }
      return report
    } catch (error) {
      const summary = this.sanitizeDiagnostic(error instanceof Error ? error.message : String(error))
      logger.warn('OpenClaw config validation failed', { summary })
      if (error instanceof OpenClawPreflightError) {
        throw error
      }
      throw new OpenClawPreflightError('preflight_failed', t('openclaw.errors.preflight_failed'))
    }
  }

  private logValidationWarnings(report: OpenClawValidationReport): void {
    for (const warning of report.warnings) {
      logger.warn('OpenClaw config validation warning', {
        summary: this.sanitizeDiagnostic(`${warning.path}: ${warning.message}`)
      })
    }
  }

  private throwValidationReportError(report: OpenClawValidationReport): never {
    if (report.missing) {
      throw new OpenClawPreflightError('preflight_failed', t('openclaw.errors.preflight_failed'))
    }
    const kind = report.issues.some((issue) => isCherryManagedConfigPath(issue.path))
      ? 'binary_incompatible'
      : 'external_config_invalid'
    const details = this.formatValidationDetails(report.issues)
    const message =
      kind === 'binary_incompatible'
        ? t('openclaw.errors.binary_incompatible', { details })
        : t('openclaw.errors.external_config_invalid', { details })
    throw new OpenClawPreflightError(kind, message)
  }

  private async assertConfigValid(runtime: OpenClawRuntime, configPath: AbsoluteFilePath): Promise<void> {
    const report = await this.validateConfig(runtime, configPath)
    if (report.valid) {
      this.logValidationWarnings(report)
      return
    }
    this.throwValidationReportError(report)
  }

  private ensureConfigDirectoryAndMigrateLegacy(): boolean {
    if (!fs.existsSync(openclawConfigDir())) {
      fs.mkdirSync(openclawConfigDir(), { recursive: true })
    }
    if (!fs.existsSync(openclawLegacyConfigPath())) return false
    if (fs.existsSync(openclawConfigPath())) {
      fs.renameSync(openclawConfigPath(), openclawConfigBakPath())
      logger.info('Migrated openclaw.json → openclaw.json.bak')
    }
    fs.renameSync(openclawLegacyConfigPath(), openclawConfigPath())
    logger.info('Migrated openclaw.cherry.json → openclaw.json')
    return true
  }

  private async writeValidatedConfig(runtime: OpenClawRuntime, serialized: string, token: string): Promise<void> {
    const candidatePath = AbsoluteFilePathSchema.parse(
      path.join(openclawConfigDir(), `openclaw.json.cherry-candidate-${crypto.randomUUID()}`)
    )
    try {
      await atomicWriteFile(candidatePath, serialized, { mode: OPENCLAW_CONFIG_FILE_MODE })
      await this.assertConfigValid(runtime, candidatePath)
      await atomicWriteFile(openclawConfigPath(), serialized, { mode: OPENCLAW_CONFIG_FILE_MODE })
      this.gatewayAuthToken = token
    } finally {
      await remove(candidatePath).catch((cleanupError) => {
        logger.warn('Failed to remove OpenClaw config validation candidate', cleanupError as Error)
      })
    }
  }

  private async ensureFormalConfigValid(runtime: OpenClawRuntime): Promise<void> {
    const report = await this.validateConfig(runtime, openclawConfigPath())
    if (report.valid) {
      this.logValidationWarnings(report)
      return
    }
    if (!report.missing) {
      this.throwValidationReportError(report)
    }

    const migrated = this.ensureConfigDirectoryAndMigrateLegacy()
    if (migrated || fs.existsSync(openclawConfigPath())) {
      await this.assertConfigValid(runtime, openclawConfigPath())
      return
    }

    const token = this.gatewayAuthToken || this.generateAuthToken()
    const minimalConfig = {
      gateway: {
        mode: 'local',
        port: this.gatewayPort,
        auth: { token }
      },
      update: { checkOnStart: false }
    }
    await this.writeValidatedConfig(runtime, JSON.stringify(minimalConfig, null, 2), token)
    logger.info('Initialized minimal OpenClaw gateway configuration')
  }

  private async assertSchemaCapability(runtime: OpenClawRuntime): Promise<OpenClawConfigSchemaNode> {
    let result: OpenClawCommandResult
    try {
      result = await this.runOpenClawCommand(
        runtime.path,
        ['config', 'schema'],
        {
          ...runtime.env,
          OPENCLAW_CONFIG_PATH: openclawConfigPath()
        },
        {
          stdoutLimitBytes: OPENCLAW_SCHEMA_CAPTURE_LIMIT_BYTES,
          timeoutMs: OPENCLAW_SCHEMA_TIMEOUT_MS,
          timeoutFailureKind: 'preflight_timeout'
        }
      )
    } catch (error) {
      if (error instanceof OpenClawPreflightError && error.kind === 'preflight_timeout') {
        throw error
      }
      this.throwSchemaCapabilityError(error instanceof Error ? error.message : String(error))
    }

    if (result.outputTruncated) {
      this.throwSchemaCapabilityError('config schema output exceeded the capture limit')
    }

    let schema: unknown
    let validJson = true
    try {
      schema = JSON.parse(result.stdout)
    } catch {
      validJson = false
    }
    if (schema !== null && typeof schema === 'object' && !Array.isArray(schema)) {
      if (result.stderr.trim()) {
        logger.warn('OpenClaw schema capability check warning', { summary: this.sanitizeDiagnostic(result.stderr) })
      }
      return schema
    }
    if (result.exitCode === 0) {
      this.throwSchemaCapabilityError(
        validJson ? 'config schema did not return a top-level object' : 'config schema did not return valid JSON'
      )
    }

    const stderrSummary = this.firstMeaningfulStderrLine(result.stderr)
    const stderrDetails = stderrSummary
      ? `: ${stderrSummary.kind === 'warnings-only' ? 'stderr carried only warnings: ' : ''}${stderrSummary.line}`
      : ''
    const diagnostic = `config schema exited with code ${result.exitCode}${stderrDetails}`
    if (
      stderrSummary &&
      stderrSummary.kind !== 'warnings-only' &&
      OPENCLAW_UNSUPPORTED_SCHEMA_COMMAND.test(stderrSummary.line)
    ) {
      this.throwSchemaCapabilityError(diagnostic)
    }
    const summary = this.sanitizeDiagnostic(
      `config schema check failed with exit code ${result.exitCode}${stderrDetails}`
    )
    const version = this.sanitizeDiagnostic(runtime.version ?? (await this.detectOpenClawVersion(runtime)))
    logger.warn('OpenClaw schema capability check failed', { summary })
    throw new OpenClawPreflightError(
      'schema_check_failed',
      t('openclaw.errors.schema_check_failed', { version, details: `\n${summary}` })
    )
  }

  private firstMeaningfulStderrLine(
    stderr: string
  ): { kind: 'error' | 'other' | 'warnings-only'; line: string } | undefined {
    let warning: string | undefined
    let inWarning = false
    let other: string | undefined
    for (const line of stderr.split(/\r?\n/).filter((line) => line.trim())) {
      if (OPENCLAW_WARNING_LINE.test(line)) {
        warning ??= line.trim()
        inWarning = true
        continue
      }
      const isStackFrame = /^\s+at\s|^\s*node:internal\//.test(line)
      if (inWarning && /^\s/.test(line) && !isStackFrame) continue
      inWarning = false
      if (
        /^\s*(?:Error(?: \[[A-Z0-9_]+\])?:|TypeError:|RangeError:|SyntaxError:|ReferenceError:|ERR_[A-Z0-9_]+|error:|error |[A-Z][A-Z0-9_]{2,}:)/.test(
          line
        )
      ) {
        return { kind: 'error', line: line.trim() }
      } else if (!isStackFrame && !/^Node\.js v\d/.test(line)) {
        other ??= line.trim()
      }
    }
    if (other) return { kind: 'other', line: other }
    if (warning) return { kind: 'warnings-only', line: warning }
    return undefined
  }

  private async detectOpenClawVersion(runtime: OpenClawRuntime): Promise<string> {
    try {
      const result = await this.runOpenClawCommand(runtime.path, ['--version'], runtime.env, {
        timeoutMs: OPENCLAW_VERSION_TIMEOUT_MS
      })
      if (result.exitCode !== 0) return 'unknown'
      const versionPattern = /\d+\.\d+\.\d+(?:[-+][\w.]+)?/
      for (const [output, isStderr] of [
        [result.stdout, false],
        [result.stderr, true]
      ] as const) {
        const line = output
          .split(/\r?\n/)
          .find(
            (item) =>
              item.trim() &&
              !OPENCLAW_WARNING_LINE.test(item) &&
              (!isStderr || !/^\s*Node\.js\b|^\s*node:|^\s+at\s/.test(item))
          )
        const version = line?.match(versionPattern)?.[0]
        if (version) return version
      }
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  private throwSchemaCapabilityError(diagnostic: string): never {
    const summary = this.sanitizeDiagnostic(diagnostic)
    logger.warn('OpenClaw schema capability check failed', { summary })
    const details = summary ? `\n${summary}` : ''
    throw new OpenClawPreflightError('binary_incompatible', t('openclaw.errors.binary_incompatible', { details }))
  }

  /** Serialize a config write with the gateway lifecycle and drop the cached auth token. */
  public async writeConfigFiles<T>(write: () => Promise<T>): Promise<T> {
    return this.configMutex.runExclusive(async () => {
      const result = await write()
      this.gatewayAuthToken = ''
      return result
    })
  }

  /**
   * Hold the gateway open for one agent session. The saved model is synced first so the spawned
   * process reads the caller's choice; releasing the last lease stops the gateway it owns.
   */
  async acquireGateway(signal: AbortSignal) {
    signal.throwIfAborted()
    return this.gatewayLifecycleMutex.runExclusive(async () => {
      signal.throwIfAborted()
      if (this.gatewayLeases.size === 0 && !this.gatewayProcess?.retained) {
        const state = application.get('PreferenceService').get('feature.code_cli.configs')?.[CodeCli.OPENCLAW]
        const modelId = state?.current ? state.providers[state.current]?.modelId : undefined
        if (modelId) {
          const synced = await this.syncSelectedConfig(
            modelId,
            undefined,
            state?.current === CLI_API_GATEWAY_PROVIDER_ID
          )
          if (!synced.success) throw new Error(synced.message)
        }
        const started = await this.startGateway(undefined, { retain: false })
        if (!started.success) throw new Error(started.message)
        try {
          signal.throwIfAborted()
        } catch (error) {
          if (!this.gatewayProcess?.retained) await this.stopGateway()
          throw error
        }
      }
      const lease = Symbol()
      this.gatewayLeases.add(lease)
      const privateConfigPath = this.getLiveOwnedGateway()?.launch?.configPath
      const authState = privateConfigPath
        ? this.readGatewayAuthFromConfig(privateConfigPath)
        : this.loadAuthTokenFromConfig()
      const token = privateConfigPath && authState.found ? authState.token : this.gatewayAuthToken
      return {
        // Omit URL override when credentials live in config so ACP resolves them from OPENCLAW_CONFIG_PATH.
        url: authState.usesConfigCredentials ? undefined : this.gatewayUrl,
        token,
        ...(authState.usesConfigCredentials && privateConfigPath ? { configPath: privateConfigPath } : {}),
        dispose: async () => {
          await this.gatewayLifecycleMutex.runExclusive(async () => {
            if (!this.gatewayLeases.delete(lease) || this.gatewayLeases.size || this.gatewayProcess?.retained) return
            const stopped = await this.stopGateway()
            if (!stopped.success) throw new Error(stopped.message)
          })
        }
      }
    })
  }

  /**
   * Start the OpenClaw Gateway
   */
  public async startGateway(port?: number, { retain = true } = {}): Promise<OperationResult> {
    // Guard before touching the port so a concurrent-start rejection cannot repoint
    // it, and an omitted port keeps the preference-synced value instead of the default.
    if (this.startingGateway || this.gatewayStatus === 'starting') {
      return { success: false, message: 'Gateway is already starting' }
    }
    const conflict = this.gatewayPortConflict(port ?? this.gatewayPort)
    if (conflict) return conflict
    this.startingGateway = true
    if (port !== undefined) this.gatewayPort = port

    let launchLease: Disposable | undefined
    try {
      launchLease = application.get('LocalAgentInstallService').acquirePresetLaunchLease(openClawCli.id)
      const running = this.getLiveOwnedGateway()
      const runningSelection = running?.launch?.selection ?? null
      // Opening WebUI can retain a healthy gateway without rerunning launch preflight.
      if (
        running?.port === this.gatewayPort &&
        !running.stopping &&
        runningSelection === this.desiredGatewaySelection() &&
        (await this.checkGatewayHealth()).status === 'healthy' &&
        this.gatewayProcess === running &&
        this.gatewayPort === running.port &&
        !running.stopping &&
        runningSelection === this.desiredGatewaySelection()
      ) {
        if (retain) running.retained = true
        this.setGatewayStatus('running')
        return { success: true }
      }

      const runtime = await this.resolveOpenClawRuntime()
      await this.ensureFormalConfigValid(runtime)

      const selection = this.desiredGatewaySelection()
      const owned = this.getLiveOwnedGateway()
      if (owned && (owned.launch?.selection ?? null) !== selection) {
        const stopped = await this.stopGateway()
        if (!stopped.success) return stopped
      }

      const isPortOpen = await this.checkPortOpen(this.gatewayPort)
      if (isPortOpen) {
        const { status } = await this.checkGatewayHealth()
        if (status === 'healthy') {
          if (retain && this.gatewayProcess?.port === this.gatewayPort) this.gatewayProcess.retained = true
          this.setGatewayStatus('running')
          return { success: true }
        }
        return {
          success: false,
          message: `Port ${this.gatewayPort} is already in use by another application. Please choose a different port.`
        }
      }

      this.setGatewayStatus('starting')

      const launch = selection ? await this.prepareGatewayLaunch(runtime, selection) : undefined
      await this.startAndWaitForGateway(runtime.path, runtime.env, launch)
      if (retain && this.gatewayProcess?.port === this.gatewayPort) this.gatewayProcess.retained = true
      this.setGatewayStatus('running')
      logger.info(`Gateway started on port ${this.gatewayPort}`)
      return { success: true }
    } catch (error) {
      this.setGatewayStatus('error')
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('Failed to start gateway:', error as Error)
      return { success: false, message: errorMessage }
    } finally {
      launchLease?.dispose()
      this.startingGateway = false
      this.onGatewayPortPreferenceChanged()
    }
  }

  private desiredGatewaySelection(): UniqueModelId | null {
    if (this.gatewaySelection !== undefined) return this.gatewaySelection
    const state = application.get('PreferenceService').get('feature.code_cli.configs')?.[CodeCli.OPENCLAW]
    return (state?.current === CLI_API_GATEWAY_PROVIDER_ID && state.providers[state.current]?.modelId) || null
  }

  /**
   * A private config for one gateway process: the user's current config plus the Cherry provider, with a
   * credential scoped to that process. The user's openclaw.json never holds the provider or the key.
   */
  private async prepareGatewayLaunch(runtime: OpenClawRuntime, selection: UniqueModelId): Promise<GatewayLaunch> {
    const directory = AbsoluteFilePathSchema.parse(
      await fs.promises.mkdtemp(application.getPath('app.temp', 'openclaw-gateway-'))
    )
    const configPath = AbsoluteFilePathSchema.parse(path.join(directory, 'openclaw.json'))
    const stateDirectory = runtime.env.OPENCLAW_STATE_DIR || openclawConfigDir()
    let lease: { dispose(): void } | undefined
    let launched: { userConfig: string | undefined; baseline: string } | undefined
    let disposal: Promise<void> | undefined
    const dispose = () =>
      (disposal ??= (async () => {
        if (launched) await this.keepNativeConfigEdits(configPath, launched.userConfig, launched.baseline)
        lease?.dispose()
        await removeDir(directory).catch((error) =>
          logger.warn('Failed to remove OpenClaw gateway config', error as Error)
        )
        await pruneScopedGatewayModels(stateDirectory)
      })())
    try {
      const credential = await application.get('ApiGatewayService').createScopedCredential({
        paths: ['/v1/chat/completions'],
        model: this.gatewayModelAddress(selection)
      })
      lease = credential
      const configSchema = await this.assertSchemaCapability(runtime)
      const userConfig = await readOptionalText(openclawConfigPath())
      const config = this.readFormalConfig()
      const { provider, primaryModel } = this.gatewaySyncConfig(selection, credential)
      await this.applyCherryProvider(config, configSchema, provider, primaryModel)
      const serialized = JSON.stringify(config, null, 2)
      await atomicWriteFile(configPath, serialized, { mode: OPENCLAW_CONFIG_FILE_MODE })
      await this.assertConfigValid(runtime, configPath)
      launched = { userConfig, baseline: withoutCherryProviders(serialized) }
      return { configPath, selection, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  }

  /**
   * OpenClaw writes its own config edits (Dashboard, `config.patch`) to the private copy. Carries them back to the
   * user's file without the Cherry provider, unless that file changed while the gateway ran.
   */
  private async keepNativeConfigEdits(privatePath: string, userConfig: string | undefined, baseline: string) {
    await this.configMutex
      .runExclusive(async () => {
        const edited = await readOptionalText(privatePath)
        if (edited === undefined) return
        const serialized = withoutCherryProviders(edited)
        if (serialized === baseline) return
        if ((await readOptionalText(openclawConfigPath())) !== userConfig) {
          logger.warn('OpenClaw config changed while the gateway ran; dropping the edits made through OpenClaw')
          return
        }
        await atomicWriteFile(openclawConfigPath(), serialized, { mode: OPENCLAW_CONFIG_FILE_MODE })
      })
      .catch((error) => logger.warn('Failed to keep config edits made through OpenClaw', error as Error))
  }

  private gatewayModelAddress(selection: UniqueModelId): string {
    const { providerId, modelId, model } = this.resolveGatewayModel(selection)
    return formatGatewayModelId(providerId, model.apiModelId ?? modelId)
  }

  /**
   * Start gateway via `openclaw gateway run` and wait for it to become ready.
   * Spawns the gateway as a detached process so its lifecycle is independent.
   * Uses process termination to stop it later.
   */
  private async startAndWaitForGateway(
    openclawPath: string,
    shellEnv: Record<string, string>,
    launch?: GatewayLaunch
  ): Promise<void> {
    const args = ['gateway', 'run']

    logger.info(`Starting gateway: ${openclawPath} ${args.join(' ')}`)

    // Spawn the gateway process. We poll for readiness via health check.
    // On Windows, avoid detached: true as it creates a visible console window.
    // Instead, use windowsHide: true without detached - proc.unref() ensures
    // the parent can exit independently.
    // Copy before stripping: removeEnvProxy mutates in place, and shellEnv is reused
    // for other OpenClaw commands. OpenClaw's undici EnvHttpProxyAgent rejects socks5://.
    const env = { ...shellEnv }
    removeEnvProxy(env)
    let proc: ChildProcess
    try {
      proc = application.get('ProcessManager').spawn('openclaw-gateway', openclawPath, args, {
        // OpenClaw's own auto-updater would swap the binary underneath us, desyncing the
        // version BinaryManager installed and reports. This is OpenClaw's documented kill
        // switch, scoped to the gateway process we spawn.
        env: {
          ...env,
          OPENCLAW_CONFIG_PATH: launch?.configPath ?? openclawConfigPath(),
          OPENCLAW_NO_AUTO_UPDATE: '1',
          // A respawned gateway would outlive the process that owns its private config and credential.
          ...(launch && { OPENCLAW_NO_RESPAWN: '1' })
        },
        detached: !isWin, // Only detach on non-Windows to avoid console flash
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      await launch?.dispose()
      throw error
    }
    // The scoped credential and private config live exactly as long as the process.
    if (launch) proc.once('exit', () => void launch.dispose())
    const owned: OwnedGateway = { child: proc, port: this.gatewayPort, launch }
    this.gatewayProcess = owned
    application.get('CacheService').setShared('feature.openclaw.gateway_owned', true)
    proc.unref()

    // Collect early exit errors (e.g. binary crash on startup)
    let earlyExitError = ''
    let ready = false
    const stdoutTail = createOutputTail(GATEWAY_OUTPUT_TAIL_LIMIT)
    const stderrTail = createOutputTail(GATEWAY_OUTPUT_TAIL_LIMIT)
    proc.stdout?.on('data', (data) => stdoutTail.append(data))
    proc.stderr?.on('data', (data) => stderrTail.append(data))
    proc.on('error', (err) => {
      earlyExitError = err.message
    })
    // 'close' (not 'exit') waits for stdio to drain, so the tail holds the crash's last lines.
    proc.on('close', (code, signal) => {
      if (!ready || owned.stopping) return
      logger.warn('OpenClaw gateway exited unexpectedly', {
        code,
        signal,
        stderr: redactSecretText(stderrTail.read()),
        stdout: redactSecretText(stdoutTail.read())
      })
    })
    proc.on('exit', (code) => {
      if (this.gatewayProcess?.child === proc) {
        this.gatewayProcess = undefined
        application.get('CacheService').setShared('feature.openclaw.gateway_owned', false)
        this.onGatewayPortPreferenceChanged()
      }
      // Capture output from both streams for diagnostics
      const combinedOutput = [stderrTail.read().trim(), stdoutTail.read().trim()].filter(Boolean).join('\n')
      const detail = combinedOutput.split('\n').filter(Boolean).slice(0, 5).join('\n')
      if (code !== 0) {
        earlyExitError = detail || `gateway exited with code ${code}`
      } else {
        // Process exited with code 0 but gateway may not be healthy (e.g. daemonized child failed)
        earlyExitError = detail
          ? `gateway exited with code 0 but output: ${detail}`
          : 'gateway process exited with code 0 before becoming healthy'
      }
    })

    const pollIntervalMs = 1000
    const startTime = Date.now()
    let pollCount = 0
    let lastError = ''

    while (Date.now() - startTime < GATEWAY_STARTUP_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, pollIntervalMs))
      pollCount++

      // Check if the process crashed early
      if (earlyExitError) {
        throw new Error(earlyExitError)
      }

      logger.debug(`Polling gateway health (attempt ${pollCount})...`)
      const healthResult = await this.checkGatewayHealthWithError()
      if (healthResult.status === 'healthy') {
        ready = true
        logger.info(`Gateway is healthy (verified after ${pollCount} polls)`)
        return
      }
      lastError = healthResult.error
    }

    // Combine all available diagnostics: health check errors, stderr, and stdout
    const stderr = stderrTail.read().trim()
    const stdout = stdoutTail.read().trim()
    const diagnostics = [
      lastError ? `health: ${lastError}` : '',
      stderr ? `stderr: ${stderr.split('\n').slice(0, 5).join('\n')}` : '',
      stdout ? `stdout: ${stdout.split('\n').slice(0, 5).join('\n')}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    const detail = diagnostics ? `\n${diagnostics}` : ''
    await terminateProcessTree(proc, true, 'OpenClaw gateway').catch((error) =>
      logger.warn('Failed to terminate the OpenClaw gateway that did not start in time', error as Error)
    )
    throw new Error(`Gateway failed to start within ${GATEWAY_STARTUP_TIMEOUT_MS}ms (${pollCount} polls)${detail}`)
  }

  /** Stop a Cherry-owned gateway. Uninstall also requires the port to be free. */
  public async stopGateway({ requirePortFree = false } = {}): Promise<OperationResult> {
    const transitionBefore = this.gatewayTransitionId
    const owned = this.getLiveOwnedGateway()
    const port = owned?.port ?? this.gatewayPort
    try {
      if (owned) {
        owned.stopping = true
        // TCP can close before the child exits and releases its ProcessManager registration.
        if (!(await this.terminateOwnedGateway(owned.child)) || this.gatewayProcess) {
          throw new Error('Failed to stop gateway')
        }
      } else if (await this.checkPortOpen(port)) {
        return requirePortFree
          ? { success: false, message: 'Gateway is running outside Cherry Studio' }
          : { success: true }
      }

      if (await this.waitForGatewayStop(port)) throw new Error('Failed to stop gateway')
      // A restart must read the config edits this gateway carried back.
      await owned?.launch?.dispose()

      this.setGatewayStatus('stopped')
      // A no-op stop (already stopped) still confirms the terminal state to the renderer.
      if (this.gatewayTransitionId === transitionBefore) this.setGatewayStatus('stopped', { force: true })
      logger.info('Gateway stopped')
      return { success: true }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      if (owned && this.getLiveOwnedGateway() === owned) owned.stopping = false
      logger.error('Failed to stop gateway:', error as Error)
      this.setGatewayStatus('error')
      return { success: false, message: errorMessage }
    }
  }

  private async terminateOwnedGateway(child: ChildProcess): Promise<boolean> {
    const exited = waitForProcessExit(child, DEFAULT_KILL_TIMEOUT_MS)
    // The exit waiter alone cannot bound a stalled Windows taskkill callback.
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), DEFAULT_KILL_TIMEOUT_MS)
    })
    try {
      const delivery = terminateProcessTree(child, true, 'OpenClaw gateway', DEFAULT_KILL_TIMEOUT_MS)
      return await Promise.race([Promise.all([delivery, exited]).then(([, done]) => done), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Wait for gateway to actually stop, with retries.
   * Returns true if gateway is still running after all retries.
   */
  private async waitForGatewayStop(port: number, maxRetries = 3, intervalMs = 1000): Promise<boolean> {
    for (let i = 0; i < maxRetries; i++) {
      const stillRunning = await this.checkPortOpen(port)
      if (!stillRunning) {
        return false
      }
      if (i < maxRetries - 1) {
        logger.debug(`Gateway still running after stop, retrying check (${i + 1}/${maxRetries})...`)
        await new Promise((r) => setTimeout(r, intervalMs))
      }
    }
    return true
  }

  /**
   * Get Gateway status. Probes the port when idle to detect externally-started gateways.
   */
  public async getStatus(): Promise<{ status: GatewayStatus; port: number }> {
    if (this.gatewayStatus === 'starting') {
      return { status: this.gatewayStatus, port: this.gatewayPort }
    }

    const generationBefore = this.gatewayGeneration()
    const statusBefore = this.gatewayStatus
    const { status } = await this.checkGatewayHealth()
    // Any transition or port change that completed mid-probe invalidates its result.
    if (!this.gatewayGenerationChanged(generationBefore)) {
      this.reconcileGatewayStatus(status, statusBefore)
    }

    return {
      status: this.gatewayStatus,
      port: this.gatewayPort
    }
  }

  /**
   * Probe gateway health via HTTP request to the health endpoint.
   * This is faster than spawning the openclaw binary.
   * Expected response: {"ok":true,"status":"live"}
   * Does NOT check gatewayStatus — callers that need to detect
   * externally-started gateways should call this directly.
   */
  private async checkGatewayHealth(): Promise<HealthInfo> {
    const result = await this.probeGatewayHealth()
    if (result.status === 'unhealthy') {
      logger.debug('Health probe failed:', new Error(result.error))
    }
    return { status: result.status, gatewayPort: this.gatewayPort }
  }

  /**
   * Check if a port is open and accepting connections
   */
  private async checkPortOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new Socket()
      socket.setTimeout(2000)

      socket.on('connect', () => {
        socket.destroy()
        logger.debug(`Port ${port} is open (connected)`)
        resolve(true)
      })

      socket.on('timeout', () => {
        socket.destroy()
        logger.debug(`Port ${port} check timed out`)
        resolve(false)
      })

      socket.on('error', (err) => {
        socket.destroy()
        logger.debug(`Port ${port} is not open: ${err.message}`)
        resolve(false)
      })

      socket.connect(port, '127.0.0.1')
    })
  }

  /**
   * Get OpenClaw Dashboard URL (for opening in miniapp).
   * The Control UI uses #token= to bootstrap WebSocket authentication while
   * keeping the token client-side instead of sending it in HTTP requests.
   */
  public getDashboardUrl(): string {
    const privateConfigPath = this.getLiveOwnedGateway()?.launch?.configPath
    let token = this.gatewayAuthToken
    if (privateConfigPath) {
      const privateAuth = this.readGatewayAuthFromConfig(privateConfigPath)
      token = privateAuth.found ? privateAuth.token : token
    } else if (!token) {
      this.loadAuthTokenFromConfig()
      token = this.gatewayAuthToken
    }
    let url = `http://127.0.0.1:${this.gatewayPort}`
    if (token) {
      // Use query string (not URL fragment) so dashboard app state can persist correctly.
      // Fragment (#...) is often used by SPAs for transient client-side state.
      url += `#token=${encodeURIComponent(token)}`
    }
    return url
  }

  private readGatewayAuthFromConfig(configPath: AbsoluteFilePath): {
    token: string
    usesConfigCredentials: boolean
    found: boolean
  } {
    try {
      if (fs.existsSync(configPath)) {
        const content = fs.readFileSync(configPath, 'utf-8')
        const config = JSON.parse(content) as OpenClawConfig
        const auth = asPlainObject(config.gateway?.auth)
        const authMode = resolveGatewayAuthMode(auth)
        if (authMode !== 'token') {
          return { token: '', usesConfigCredentials: authMode !== 'none', found: true }
        }
        if (isSecretRefInput(auth?.token)) {
          return { token: '', usesConfigCredentials: true, found: true }
        }
        return { token: extractLiteralSecret(auth?.token), usesConfigCredentials: false, found: true }
      }
    } catch (error) {
      logger.warn('Failed to load auth token from config file', error as Error)
    }
    return { token: '', usesConfigCredentials: false, found: false }
  }

  /**
   * Load auth token from the formal config file (for recovery after app restart).
   */
  private loadAuthTokenFromConfig(): { token: string; usesConfigCredentials: boolean; found: boolean } {
    const auth = this.readGatewayAuthFromConfig(openclawConfigPath())
    if (auth.found) {
      this.gatewayAuthToken = auth.token
      if (auth.token) {
        logger.info('Recovered auth token from config file')
      }
    }
    return auth
  }

  /**
   * Generate a cryptographically secure random auth token
   */
  private generateAuthToken(): string {
    return crypto.randomBytes(24).toString('base64url')
  }

  /**
   * Sync Cherry Studio Provider configuration to OpenClaw
   */
  public async syncConfig(uniqueModelId: UniqueModelId, port?: number, viaGateway = false): Promise<OperationResult> {
    return this.gatewayLifecycleMutex.runExclusive(async () => {
      if (this.gatewayLeases.size) return { success: false, message: t('code_cli.model.config_changed') }
      return this.syncSelectedConfig(uniqueModelId, port, viaGateway)
    })
  }

  private async syncSelectedConfig(
    uniqueModelId: UniqueModelId,
    port: number | undefined,
    viaGateway: boolean
  ): Promise<OperationResult> {
    try {
      // Sync runs before startGateway, so the config must already contain the requested port.
      if (port !== undefined) {
        const conflict = this.gatewayPortConflict(port)
        if (conflict) return conflict
        this.gatewayPort = port
      }
      if (viaGateway) {
        const selection = this.resolveGatewayModel(uniqueModelId).uniqueModelId
        const runtime = await this.resolveOpenClawRuntime()
        this.ensureConfigDirectoryAndMigrateLegacy()
        const config = this.readFormalConfig()
        removeCherryProviders(config)
        const token = this.applyGatewaySettings(config)
        await this.writeValidatedConfig(runtime, JSON.stringify(config, null, 2), token)
        this.gatewaySelection = selection
        return { success: true }
      }
      const { provider, primaryModel } = await this.resolveSyncConfig(uniqueModelId)
      const result = await this.syncProviderConfig(provider, primaryModel)
      if (result.success) this.gatewaySelection = null
      return result
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('Failed to resolve OpenClaw sync config:', error as Error)
      return { success: false, message: errorMessage }
    }
  }

  private resolveGatewayModel(uniqueModelId: unknown) {
    const parsed = UniqueModelIdSchema.safeParse(uniqueModelId)
    if (!parsed.success) throw new Error('Invalid OpenClaw model selection')
    const { providerId, modelId } = parseUniqueModelId(parsed.data)
    const provider = providerService.getByProviderId(providerId)
    const model = modelService.getByKey(providerId, modelId)
    if (!provider.isEnabled || !model.isEnabled || isAgentOnlyProvider(provider) || !isGatewayRoutableModel(model)) {
      throw new Error(t('code_cli.model.model_config_missing'))
    }
    return { uniqueModelId: parsed.data, providerId, modelId, model }
  }

  /** The Cherry provider of a gateway selection, pointing at a credential scoped to one gateway process. */
  private gatewaySyncConfig(
    uniqueModelId: UniqueModelId,
    credential: { baseUrl: string; apiKey: string }
  ): { provider: OpenClawSyncProvider; primaryModel: OpenClawSyncModel } {
    const { providerId, modelId, model: primaryModel } = this.resolveGatewayModel(uniqueModelId)
    const model = {
      ...this.toOpenClawModel(primaryModel),
      id: formatGatewayModelId(providerId, primaryModel.apiModelId ?? modelId),
      provider: openClawCli.gatewayProviderId,
      endpoint_type: 'openai' as const
    }
    return {
      provider: {
        id: openClawCli.gatewayProviderId,
        type: 'openai',
        name: 'Cherry Studio',
        apiHost: credential.baseUrl,
        apiKey: credential.apiKey,
        models: [model]
      },
      primaryModel: model
    }
  }

  private async resolveSyncConfig(
    uniqueModelId: unknown
  ): Promise<{ provider: OpenClawSyncProvider; primaryModel: OpenClawSyncModel }> {
    const parsed = UniqueModelIdSchema.safeParse(uniqueModelId)
    if (!parsed.success) {
      throw new Error('Invalid OpenClaw model selection')
    }

    const { providerId, modelId } = parseUniqueModelId(parsed.data)
    const provider = providerService.getByProviderId(providerId)
    const primaryModel = modelService.getByKey(providerId, modelId)
    const models = modelService.list({ providerId, enabled: true })
    const apiKeys = providerService.getApiKeys(providerId, { enabled: true })

    this.ensureSyncProviderSupported(provider)
    if (isNonChatModel(primaryModel)) {
      throw new Error('Selected OpenClaw model must support chat')
    }

    const endpointType = this.getModelEndpointType(primaryModel, provider)
    const apiHost = provider.endpointConfigs?.[endpointType]?.baseUrl

    if (!apiHost) {
      throw new Error(`Provider ${provider.id} has no API host configured for ${endpointType}`)
    }

    const apiKey = this.resolveSyncApiKey(provider, apiKeys.map((entry) => entry.key).join(','))

    return {
      provider: {
        id: provider.id,
        type: this.toOpenClawProviderType(provider.presetProviderId ?? provider.id, endpointType),
        name: provider.name,
        apiKey,
        apiHost,
        anthropicApiHost:
          endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
            ? provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl
            : undefined,
        models: models
          .filter(
            (model) =>
              !model.isHidden && !isNonChatModel(model) && this.getModelEndpointType(model, provider) === endpointType
          )
          .map((model) => this.toOpenClawModel(model, this.getModelEndpointType(model, provider))),
        presetProviderId: provider.presetProviderId,
        headers: provider.settings?.extraHeaders
      },
      primaryModel: this.toOpenClawModel(primaryModel, endpointType)
    }
  }

  private resolveSyncApiKey(provider: DataProvider, apiKey: string): string {
    if (apiKey) {
      return apiKey
    }

    const noKeyPlaceholder = this.getNoKeyPlaceholder(provider)
    if (provider.authType === 'api-key' && !noKeyPlaceholder && provider.authOptional !== true) {
      throw new Error(`Provider ${provider.id} has no enabled API key configured`)
    }

    // Keyless providers honour authOptional even without a per-provider
    // placeholder; OpenClaw itself still needs a non-empty value.
    return noKeyPlaceholder ?? (provider.authOptional === true ? 'no-key-required' : '')
  }

  private getModelEndpointType(model: DataModel, provider: DataProvider): EndpointType {
    return (
      resolveCanonicalChatEndpoint(provider, model.endpointTypes, { isNonChat: isNonChatModel(model) }) ??
      model.endpointTypes?.[0] ??
      provider.defaultChatEndpoint ??
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    )
  }

  private getNoKeyPlaceholder(provider: { id: string; type?: string; presetProviderId?: string }): string | undefined {
    const providerKey = provider.presetProviderId ?? provider.id
    return (
      NO_KEY_PLACEHOLDERS[providerKey] ??
      NO_KEY_PLACEHOLDERS[provider.id] ??
      (provider.type ? NO_KEY_PLACEHOLDERS[provider.type] : undefined)
    )
  }

  private toOpenClawProviderType(providerType: string, endpointType: EndpointType): Provider['type'] {
    if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
      return 'openai-response'
    }
    if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
      return 'anthropic'
    }
    if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
      return 'gemini'
    }
    // An anthropic-only preset identity cannot speak Chat Completions: when
    // canonical resolution elects the Chat default (duplicated provider
    // retargeted at a relay), keeping type 'anthropic' would make the
    // serialized OpenClaw config pair a Chat host with the Anthropic API.
    if (
      endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
      ANTHROPIC_ONLY_PROVIDERS.includes(providerType as ProviderType)
    ) {
      return 'openai'
    }
    return providerType as Provider['type']
  }

  private ensureSyncProviderSupported(provider: DataProvider): void {
    const providerKey = provider.presetProviderId ?? provider.id
    if (UNSUPPORTED_SYNC_PROVIDER_IDS.has(providerKey)) {
      throw new Error(`OpenClaw sync does not support ${provider.name} providers yet`)
    }
  }

  private toOpenClawModel(model: DataModel, effectiveEndpointType?: EndpointType): OpenClawSyncModel {
    const { modelId } = parseUniqueModelId(model.id)
    const input = model.inputModalities?.filter((modality) => modality === 'text' || modality === 'image')
    const cost = this.toOpenClawCost(model)
    return {
      id: model.apiModelId ?? modelId,
      provider: model.providerId,
      name: model.name,
      group: model.group ?? '',
      endpoint_type: this.toOpenClawEndpointType(effectiveEndpointType ?? model.endpointTypes?.[0]),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutputTokens ? { maxTokens: model.maxOutputTokens } : {}),
      ...(model.reasoning || model.capabilities.includes(MODEL_CAPABILITY.REASONING) ? { reasoning: true } : {}),
      ...(input?.length ? { input } : {}),
      ...(cost ? { cost } : {})
    }
  }

  private toOpenClawCost(model: DataModel): OpenClawModelConfig['cost'] | undefined {
    const pricing = model.pricing
    if (!pricing) return undefined
    const isUsd = (currency?: string) => currency === undefined || currency === CURRENCY.USD
    if (!isUsd(pricing.input.currency) || !isUsd(pricing.output.currency)) return undefined
    if (pricing.input.perMillionTokens === null || pricing.output.perMillionTokens === null) return undefined

    const cost: NonNullable<OpenClawModelConfig['cost']> = {
      input: pricing.input.perMillionTokens,
      output: pricing.output.perMillionTokens
    }
    if (pricing.cacheRead?.perMillionTokens != null && isUsd(pricing.cacheRead.currency)) {
      cost.cacheRead = pricing.cacheRead.perMillionTokens
    }
    if (pricing.cacheWrite?.perMillionTokens != null && isUsd(pricing.cacheWrite.currency)) {
      cost.cacheWrite = pricing.cacheWrite.perMillionTokens
    }
    if (pricing.inputTokenTiers?.length) {
      const baseRates = {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead ?? cost.input,
        cacheWrite: cost.cacheWrite ?? cost.input
      }
      const tieredPricing: NonNullable<NonNullable<OpenClawModelConfig['cost']>['tieredPricing']> = [
        { ...baseRates, range: [0, pricing.inputTokenTiers[0].minInputTokens] }
      ]

      for (const [index, tier] of pricing.inputTokenTiers.entries()) {
        if (
          tier.input.perMillionTokens === null ||
          tier.output.perMillionTokens === null ||
          !isUsd(tier.input.currency) ||
          !isUsd(tier.output.currency) ||
          (tier.cacheRead && !isUsd(tier.cacheRead.currency)) ||
          (tier.cacheWrite && !isUsd(tier.cacheWrite.currency))
        ) {
          return cost
        }
        const nextTier = pricing.inputTokenTiers[index + 1]
        tieredPricing.push({
          input: tier.input.perMillionTokens,
          output: tier.output.perMillionTokens,
          cacheRead: tier.cacheRead?.perMillionTokens ?? tier.input.perMillionTokens,
          cacheWrite: tier.cacheWrite?.perMillionTokens ?? tier.input.perMillionTokens,
          range: nextTier ? [tier.minInputTokens, nextTier.minInputTokens] : [tier.minInputTokens]
        })
      }
      cost.tieredPricing = tieredPricing
    }
    return cost
  }

  private toOpenClawEndpointType(endpointType?: EndpointType): Model['endpoint_type'] {
    if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
      return 'anthropic'
    }
    if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
      return 'openai-response'
    }
    if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
      return 'gemini'
    }
    return 'openai'
  }

  public async syncProviderConfig(provider: Provider, primaryModel: Model): Promise<OperationResult> {
    try {
      const runtime = await this.resolveOpenClawRuntime()
      const configSchema = await this.assertSchemaCapability(runtime)

      // Ensure config directory exists and migrate legacy openclaw.cherry.json → openclaw.json
      this.ensureConfigDirectoryAndMigrateLegacy()
      const config = this.readFormalConfig()
      await this.applyCherryProvider(config, configSchema, provider, primaryModel)
      const token = this.applyGatewaySettings(config)
      await this.writeValidatedConfig(runtime, JSON.stringify(config, null, 2), token)

      logger.info(`Synced provider ${provider.id} to OpenClaw config`)
      return { success: true }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('Failed to sync provider config:', error as Error)
      return { success: false, message: errorMessage }
    }
  }

  private readFormalConfig(): OpenClawConfig {
    // Read existing config. An unparseable file aborts the sync instead of
    // being rebuilt from scratch — silently replacing it would destroy any
    // hand-edited OpenClaw config the user could otherwise repair.
    let config: OpenClawConfig = {}
    if (fs.existsSync(openclawConfigPath())) {
      const content = fs.readFileSync(openclawConfigPath(), 'utf-8')
      try {
        config = JSON.parse(content)
      } catch {
        throw new Error(`Existing OpenClaw config is not valid JSON; fix or remove ${openclawConfigPath()}`)
      }
    }
    return config
  }

  /** Makes the Cherry provider the only Cherry-generated one and selects its primary model. */
  private async applyCherryProvider(
    config: OpenClawConfig,
    configSchema: OpenClawConfigSchemaNode,
    provider: Provider,
    primaryModel: Model
  ): Promise<void> {
    // Build provider key
    const providerKey = `cherry-${provider.id}`

    // Determine the API type based on model, not provider type
    // Mixed providers (cherryin, aihubmix, etc.) can have both OpenAI and Anthropic endpoints.
    // The primary model's projected `endpoint_type` carries the canonical
    // endpoint `resolveSyncConfig` elected, so the serialized API type and
    // base URL stay on that protocol even for preset-derived provider types.
    const effectiveEndpointType =
      primaryModel.endpoint_type === 'anthropic'
        ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        : primaryModel.endpoint_type === 'openai-response'
          ? ENDPOINT_TYPE.OPENAI_RESPONSES
          : primaryModel.endpoint_type === 'openai'
            ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
            : primaryModel.endpoint_type === 'gemini'
              ? ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
              : undefined
    const apiType = this.determineApiType(provider, primaryModel, effectiveEndpointType)
    const baseUrl = this.getBaseUrlForApiType(provider, apiType)

    // Get API key - for vertexai, get access token from VertexAiService
    // If multiple API keys are configured (comma-separated), use the first one
    // Some providers like Ollama and LM Studio don't require API keys
    let apiKey = provider.apiKey ? provider.apiKey.split(',')[0].trim() : ''
    if (isVertexProvider(provider)) {
      try {
        const vertexService = vertexAiService
        apiKey = await vertexService.getAccessToken({
          projectId: provider.project,
          serviceAccount: {
            privateKey: provider.googleCredentials.privateKey,
            clientEmail: provider.googleCredentials.clientEmail
          }
        })
      } catch (err) {
        logger.warn('Failed to get VertexAI access token, using provider apiKey:', err as Error)
      }
    }

    // Providers like Ollama and LM Studio don't require real API keys,
    // but OpenClaw needs a non-empty placeholder value
    if (!apiKey) {
      apiKey = this.getNoKeyPlaceholder(provider) ?? 'no-key-required'
    }

    // Remove inactive Cherry-generated providers. On the selected provider, retain only
    // hand-edited fields supported by the live OpenClaw schema; Cherry-owned identity,
    // endpoint, credential, and model-name fields are always regenerated below.
    const providerSchemaPath = ['models', 'providers', '*']
    const modelSchemaPath = [...providerSchemaPath, 'models', '[]']
    const providers = config.models?.providers ?? {}
    const externalProviders = Object.fromEntries(
      Object.entries(providers).filter(([key]) => !key.startsWith('cherry-'))
    )
    const existingProvider = providers[providerKey]
    const existingModelMap = new Map((existingProvider?.models ?? []).map((model) => [model.id, model]))
    config.models = config.models || { mode: 'merge', providers: {} }
    const providerHeaders = (provider as OpenClawSyncProvider).headers
    const existingProviderOverrides = pickSchemaSupportedProperties(configSchema, providerSchemaPath, existingProvider)
    const supportsProviderField = (field: string) => schemaSupportsPath(configSchema, [...providerSchemaPath, field])
    const supportsModelField = (field: string) => schemaSupportsPath(configSchema, [...modelSchemaPath, field])
    const supportsTieredPricing = schemaSupportsPath(configSchema, [...modelSchemaPath, 'cost', 'tieredPricing'])

    const openclawProvider: OpenClawProviderConfig = {
      ...existingProviderOverrides,
      baseUrl,
      apiKey,
      api: apiType,
      models: provider.models.map((m) => {
        const synced = m as OpenClawSyncModel
        const existing = existingModelMap.get(m.id)
        let cost = synced.cost
        if (cost && !supportsTieredPricing) {
          cost = { ...cost }
          delete cost.tieredPricing
        }
        return {
          ...(supportsModelField('maxTokens') && synced.maxTokens !== undefined ? { maxTokens: synced.maxTokens } : {}),
          ...(supportsModelField('reasoning') && synced.reasoning !== undefined ? { reasoning: synced.reasoning } : {}),
          ...(supportsModelField('input') && synced.input ? { input: synced.input } : {}),
          ...(supportsModelField('cost') && cost ? { cost } : {}),
          ...(supportsModelField('contextWindow') ? { contextWindow: synced.contextWindow ?? 128000 } : {}),
          ...pickSchemaSupportedProperties(configSchema, modelSchemaPath, existing),
          id: m.id,
          name: m.name
        }
      })
    }
    if (supportsProviderField('headers')) {
      const existingHeaders = existingProviderOverrides.headers as Record<string, string> | undefined
      const headers = { ...providerHeaders, ...existingHeaders }
      if (Object.keys(headers).length > 0) openclawProvider.headers = headers
    } else {
      delete openclawProvider.headers
    }

    config.models.providers = {
      ...externalProviders,
      [providerKey]: openclawProvider
    }

    // Set primary model
    config.agents = config.agents || { defaults: {} }
    config.agents.defaults = config.agents.defaults || {}
    config.agents.defaults.model = {
      primary: `${providerKey}/${primaryModel.id}`
    }
  }

  /** Cherry-managed gateway mode, port and auth settings; returns the plaintext token to publish once written. */
  private applyGatewaySettings(config: OpenClawConfig): string {
    // Set gateway mode to local (required for gateway to start)
    config.gateway = config.gateway || {}
    config.gateway.mode = 'local'
    config.gateway.port = this.gatewayPort
    const existingAuth = asPlainObject(config.gateway.auth)
    const effectiveMode = resolveGatewayAuthMode(existingAuth)
    const disambiguateTokenMode =
      !(typeof existingAuth?.mode === 'string' && existingAuth.mode.trim()) &&
      hasConfiguredSecretInput(existingAuth?.password)
        ? { mode: 'token' as const }
        : undefined
    let token = ''
    if (effectiveMode !== 'token') {
      // Preserve non-token auth without injecting a token that makes mode ambiguous.
      config.gateway.auth = { ...existingAuth }
    } else if (isSecretRefInput(existingAuth?.token)) {
      config.gateway.auth = { ...existingAuth, ...disambiguateTokenMode }
    } else {
      const existingRawToken =
        typeof existingAuth?.token === 'string' && existingAuth.token.trim() ? existingAuth.token : ''
      if (existingRawToken) {
        // Keep authored escapes intact on disk while publishing the runtime-unescaped token.
        config.gateway.auth = { ...existingAuth, ...disambiguateTokenMode, token: existingRawToken }
        token = extractLiteralSecret(existingRawToken)
      } else {
        const reusableCachedToken =
          this.gatewayAuthToken && !isEnvTemplateSecretString(this.gatewayAuthToken) ? this.gatewayAuthToken : ''
        token = reusableCachedToken || this.generateAuthToken()
        config.gateway.auth = { ...existingAuth, ...disambiguateTokenMode, token }
      }
    }

    // Silence OpenClaw's update banner. Its "Update now" button swaps the binary
    // BinaryManager installed and version-tracks; the hint has no env kill switch
    // (unlike OPENCLAW_NO_AUTO_UPDATE, which only blocks automatic applies).
    // Only defaulted, never forced: a user who sets checkOnStart themselves keeps it.
    if (config.update?.checkOnStart === undefined) {
      config.update = { ...config.update, checkOnStart: false }
    }

    return token
  }

  /**
   * Like checkGatewayHealth but also returns error message when unhealthy.
   * Uses HTTP request for faster health checks.
   * Expected response: {"ok":true,"status":"live"}
   */
  private async checkGatewayHealthWithError(): Promise<GatewayHealthProbeResult> {
    return this.probeGatewayHealth()
  }

  private async probeGatewayHealth(): Promise<GatewayHealthProbeResult> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.gatewayPort}/healthz`, {
        signal: AbortSignal.timeout(3000)
      })
      if (!response.ok) {
        return { status: 'unhealthy', error: `HTTP ${response.status}: ${response.statusText}` }
      }

      const body = await response.text()
      let data: { ok?: boolean; status?: string }
      try {
        data = JSON.parse(body) as { ok?: boolean; status?: string }
      } catch {
        const contentType = response.headers.get('content-type')?.split(';', 1)[0] || 'unknown content type'
        return { status: 'unhealthy', error: `Invalid JSON from /healthz (${contentType})` }
      }

      if (data.ok && data.status === 'live') {
        return { status: 'healthy' }
      }
      return { status: 'unhealthy', error: `Gateway not live: ${JSON.stringify(data)}` }
    } catch (error) {
      return { status: 'unhealthy', error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Determine the API type based on model and provider
   * This supports mixed providers (cherryin, aihubmix, new-api, etc.) that have both OpenAI and Anthropic endpoints
   *
   * Priority order:
   * 1. Provider type (anthropic, vertex-anthropic always use Anthropic API)
   * 2. Model endpoint_type (explicit endpoint configuration)
   * 3. Provider has anthropicApiHost configured
   * 4. Default to OpenAI-compatible
   */
  private determineApiType(provider: Provider, model: Model, effectiveEndpointType?: EndpointType): string {
    // Effective endpoint wins over every provider/model heuristic when the
    // caller resolved one (direct sync): it keeps the provider type, model
    // projection, and base URL on the same protocol instead of mixing a
    // Chat host with an Anthropic API (or vice versa). It must run before
    // the anthropic-only provider check, whose preset identity survives
    // onto duplicated providers even when the elected endpoint is Chat.
    if (effectiveEndpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
      return OPENCLAW_API_TYPES.ANTHROPIC
    }
    if (effectiveEndpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
      return OPENCLAW_API_TYPES.OPENAI_RESPOSNE
    }
    if (effectiveEndpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
      return OPENCLAW_API_TYPES.OPENAI
    }

    // 1. Check if provider type is always Anthropic
    if (ANTHROPIC_ONLY_PROVIDERS.includes(provider.type)) {
      return OPENCLAW_API_TYPES.ANTHROPIC
    }

    // 2. Check model's endpoint_type (used by new-api and other mixed providers)
    if (isAnthropicEndpointType(model)) {
      return OPENCLAW_API_TYPES.ANTHROPIC
    }
    if (model.endpoint_type === 'openai-response') {
      return OPENCLAW_API_TYPES.OPENAI_RESPOSNE
    }

    // 3. Check if provider has anthropicApiHost configured
    if (provider.anthropicApiHost) {
      return OPENCLAW_API_TYPES.ANTHROPIC
    }

    if (provider.type === 'openai-response') {
      return OPENCLAW_API_TYPES.OPENAI_RESPOSNE
    }

    // 4. Default to OpenAI-compatible
    return OPENCLAW_API_TYPES.OPENAI
  }

  /**
   * Get the appropriate base URL for the given API type
   * For anthropic-messages, prefer anthropicApiHost if available
   * For openai-completions, use apiHost with proper formatting
   */
  private getBaseUrlForApiType(provider: Provider, apiType: string): string {
    if (apiType === OPENCLAW_API_TYPES.ANTHROPIC) {
      // For Anthropic API type, prefer anthropicApiHost if available
      const host = provider.anthropicApiHost || provider.apiHost
      return this.formatAnthropicUrl(host)
    }
    // For OpenAI-compatible API type
    return this.formatOpenAIUrl(provider)
  }

  /**
   * Format URL for OpenAI-compatible APIs
   * Provider-specific URL patterns:
   * - VertexAI: {location}-aiplatform.googleapis.com/v1beta1/projects/{project}/locations/{location}/endpoints/openapi
   * - Gemini: {host}/v1beta/openai (OpenAI-compatible endpoint)
   * - Vercel AI Gateway: {host}/v1 (stored as /v1/ai, needs conversion)
   * - Others: {host}/v1
   */
  private formatOpenAIUrl(provider: Provider): string {
    // Special-case the built-in Copilot provider: its host should
    // not have a `/v1` suffix appended by default (renderer applies
    // `formatApiHost(..., false)`). Mirror that behavior here
    // to avoid constructing incorrect endpoints that return 404.
    if (provider.id === 'copilot') {
      return formatApiHost(provider.apiHost, false)
    }

    const url = withoutTrailingSlash(provider.apiHost)
    const providerType = provider.type

    // VertexAI: build OpenAI-compatible endpoint URL with project and location
    // https://cloud.google.com/vertex-ai/generative-ai/docs/multimodal/call-gemini-using-openai-library
    if (isVertexProvider(provider)) {
      const location = provider.location || 'us-central1'
      return `https://${location}-aiplatform.googleapis.com/v1beta1/projects/${provider.project}/locations/${location}/endpoints/openapi`
    }

    // Gemini: use OpenAI-compatible endpoint
    // https://ai.google.dev/gemini-api/docs/openai
    if (providerType === 'gemini' && url.includes('generativelanguage.googleapis.com')) {
      return `${url}/v1beta/openai`
    }

    // Vercel AI Gateway: convert /v1/ai to /v1
    if (providerType === 'gateway' && url.endsWith('/v1/ai')) {
      return url.replace(/\/v1\/ai$/, '/v1')
    }

    // Skip if URL already has version (e.g., /v1, /v2, /v3)
    if (hasApiVersion(url)) {
      return url
    }

    return `${url}/v1`
  }

  /**
   * Format URL for Anthropic-compatible APIs (no version suffix needed)
   */
  private formatAnthropicUrl(apiHost: string): string {
    return withoutTrailingSlash(apiHost)
  }
}

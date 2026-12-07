import { createHash } from 'node:crypto'

import type { Options } from '@anthropic-ai/claude-agent-sdk'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { SourceSnapshot } from '@data/services/AiUsageRecordService'
import { mcpServerService } from '@data/services/McpServerService'
import { modelService } from '@data/services/ModelService'
import { projectRuntimeReasoning, providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { loadBuiltinAgentDefinition } from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import {
  CHERRY_FAST_MODE_HEADER,
  CHERRY_REASONING_EFFORT_HEADER,
  CHERRY_SERVICE_TIER_HEADER,
  DEFAULT_TIMEOUT
} from '@main/ai/constants'
import {
  type AgentNotificationContext,
  resolveAgentNotificationContext,
  resolveLinkedNotifyChannel
} from '@main/ai/runtime/agentMcpServers'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '@main/ai/utils/reasoningSerializers'
import { createAiUsageCaptureContext, resolveUsageFreeQuota } from '@main/ai/utils/usageCapture'
import {
  createAgentProxyEnvironmentFingerprint,
  isAgentProxyEnvironmentKey,
  mergeAgentLoopbackProxyBypass
} from '@main/services/proxy/agentProxyEnvironment'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { EDITABLE_PROMPT_SECTIONS } from '@shared/ai/agentPromptSections'
import type { AgentEntity, AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import { ENDPOINT_TYPE, parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { formatApiHost, withoutTrailingApiVersion } from '@shared/utils/api'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { isVisionModel, supportsDynamicallyLoadedTools } from '@shared/utils/model'
import { isExternalCliProvider, isSupportFastMode } from '@shared/utils/provider'
import { getDefaultProviderBilling } from '@shared/utils/providerBillingDefaults'

import { resolveEffectiveEndpoint } from '../../provider/endpoint'
import { gatewayCredentialsFingerprint, resolveApiGatewayRuntime } from '../agentApiGateway'
import { taskCompactionPercent } from '../taskCompaction'
import type { AgentRuntimeConnectInput, AgentSessionUsageCapture } from '../types'
import type { ClaudeGatewayTurnOptions } from './ClaudeCodeSessionStateService'
import type { WarmQueryRequest } from './ClaudeCodeWarmQueryManager'
import { isAnthropicOfficialHost, with1mSuffix } from './contextWindowSuffix'
import { resolveAutoCompactWindow, resolveRequestedOutputTokens } from './environment'
import { createClaudeCodeQueryOptions } from './queryOptions'
import {
  buildClaudeCodeSessionSettings,
  buildSkillWhitelist,
  getClaudeCodeLoginShellEnvironment,
  type McpServerSnapshotMap
} from './settingsBuilder'
import type { ClaudeCodeSettings } from './types'

const logger = loggerService.withContext('agentSessionWarmup')

export interface ClaudeCodeAgentSessionQueryRequest extends WarmQueryRequest {
  connectionConfig: ConnectionConfig
  settings: ClaudeCodeSettings
  sdkModelId: string
  contextWindow?: { model: string; tokens: number }
  usageCapture: AgentSessionUsageCapture
}

interface RuntimeModelRef {
  providerId: string
  modelId: string
  apiModelId: string
  contextWindow?: number
  provider?: Provider
  model?: Model
}

interface ClaudeCodeRouteFacts {
  branch: 'external-cli' | 'gateway'
  baseUrl?: string
  /** Rotation-insensitive auth/header identity — see {@link WarmQueryRequest.credentialsFingerprint}. */
  credentialsFingerprint: string
  modelIds: {
    primary: string
    opus: string
    sonnet: string
    haiku: string
  }
  /**
   * Whether the primary model accepts dynamically-loaded tool declarations — the mechanism behind
   * the SDK's ToolSearch, which Cherry force-enables via `ENABLE_TOOL_SEARCH=auto`
   * (settingsBuilder). False means `mergeRuntimeSettings` must strip that env var, or providers
   * that reject the injected blocks (Moonshot's Anthropic endpoint on non-K3 models) fail every
   * turn with `400 Invalid request: tokenization failed`. Computed from the effective connection
   * model in `deriveRouteFacts`, not `agent.model` — a per-turn connection can override it.
   */
  toolSearchCompatible: boolean
  /** Configured model identities keyed by every SDK alias that can appear in `result.modelUsage`. */
  usageModels: Extract<AgentSessionUsageCapture, { owner: 'agent-sdk' }>['frozenModels']
}

interface ClaudeCodeRuntimeRoute extends ClaudeCodeRouteFacts {
  apiKey?: string
  customHeaders?: string | Readonly<Record<string, string>>
  usageCapture: AgentSessionUsageCapture
}

/** The gateway is local even when it binds a non-default loopback address such as 127.0.0.2. */
function gatewayBypassRule(route: Pick<ClaudeCodeRouteFacts, 'branch' | 'baseUrl'>): string | undefined {
  if (route.branch !== 'gateway' || !route.baseUrl) return undefined

  try {
    return new URL(route.baseUrl).hostname
  } catch {
    return undefined
  }
}

interface ConnectionMaterializationFacts {
  route: ClaudeCodeRouteFacts
  mcp: unknown[]
  skills: string[]
  notificationContext: AgentNotificationContext
  compactionPercent?: number
  model: Model
  baseEnv: Options['env']
  thinkingOptions?: Pick<Options, 'effort' | 'thinking'>
  fastMode: boolean
  proxyEnvironmentFingerprint: string
  effectiveLanguage?: string | null
  promptModelName?: string | null
}

function resolvePromptModelName(uniqueModelId: UniqueModelId, agent: AgentEntity): string | null {
  if (uniqueModelId === agent.model) return agent.modelName || null
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  const model = modelService.getByKey(providerId, modelId)
  return model.name ?? modelId
}

type CustomHeaderSource = string | Readonly<Record<string, string>> | undefined

/**
 * Serialize headers in the newline-delimited format consumed by Claude Code's
 * `ANTHROPIC_CUSTOM_HEADERS`. Later sources win case-insensitively, so provider
 * settings override Cherry's app attribution and inherited agent/shell headers.
 */
export function mergeAnthropicCustomHeaders(...sources: CustomHeaderSource[]): string | undefined {
  const headers = new Map<string, { name: string; value: string }>()
  const setHeader = (rawName: string, rawValue: string) => {
    const name = rawName.trim()
    if (!name) return
    headers.set(name.toLowerCase(), { name, value: rawValue.trim() })
  }

  for (const source of sources) {
    if (!source) continue
    if (typeof source === 'string') {
      for (const line of source.split('\n')) {
        const separator = line.indexOf(':')
        if (separator < 0) continue
        setHeader(line.slice(0, separator), line.slice(separator + 1))
      }
      continue
    }
    for (const [name, value] of Object.entries(source)) {
      setHeader(name, value)
    }
  }

  if (headers.size === 0) return undefined
  return [...headers.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, { name, value }]) => `${name}: ${value}`)
    .join('\n')
}

function buildUsageModels(
  entries: Array<{ sdkModelId: string; ref: RuntimeModelRef }>
): Extract<AgentSessionUsageCapture, { owner: 'agent-sdk' }>['frozenModels'] {
  const byModelId = new Map<
    string,
    {
      apiModelId: string
      modelName: string | null
      pricingSnapshot: ReturnType<typeof createAiUsageCaptureContext>['pricingSnapshot']
      aliases: Set<string>
    }
  >()
  for (const { sdkModelId, ref } of entries) {
    const current = byModelId.get(ref.modelId) ?? {
      apiModelId: ref.apiModelId,
      modelName: ref.model?.name ?? ref.modelId,
      pricingSnapshot: createAiUsageCaptureContext({
        providerId: ref.providerId,
        modelId: ref.modelId,
        pricing: ref.model?.pricing,
        billing:
          ref.provider?.settings?.billing ??
          (ref.provider && ref.model
            ? getDefaultProviderBilling(
                ref.provider,
                ref.model,
                resolveEffectiveEndpoint(ref.provider, ref.model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).baseUrl
              )
            : undefined),
        invocationStartedAt: null,
        isFreeQuota: resolveUsageFreeQuota({
          providerId: ref.providerId,
          modelId: ref.modelId,
          hasCustomPricing: ref.model?.hasCustomPricing
        })
      }).pricingSnapshot,
      aliases: new Set<string>()
    }
    current.aliases.add(sdkModelId)
    current.aliases.add(ref.apiModelId)
    current.aliases.add(ref.modelId)
    byModelId.set(ref.modelId, current)
  }
  return [...byModelId].map(([modelId, snapshot]) => ({
    modelId,
    apiModelId: snapshot.apiModelId,
    modelName: snapshot.modelName,
    pricingSnapshot: snapshot.pricingSnapshot,
    aliases: [...snapshot.aliases]
  }))
}

function liveUsageModels(usageModels: ClaudeCodeRouteFacts['usageModels']) {
  return usageModels.map((usageModel) => ({
    ...usageModel,
    pricingSnapshot: usageModel.pricingSnapshot ? { ...usageModel.pricingSnapshot, capturedAt: undefined } : null
  }))
}

function liveModelFacts(uniqueModelId: UniqueModelId, model: Model, route: ClaudeCodeRouteFacts, env: Options['env']) {
  const { contextWindow, maxOutputTokens } = model
  const requestedOutputTokens = resolveRequestedOutputTokens(
    contextWindow,
    maxOutputTokens,
    env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS
  )
  const autoCompactWindow = resolveAutoCompactWindow(contextWindow, requestedOutputTokens)
  const hasPinnedMaxOutputTokens = env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS !== undefined
  const hasPinnedMaxContextTokens = env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== undefined
  return {
    uniqueModelId,
    sdkModelId: route.modelIds.primary,
    modelIds: route.modelIds,
    contextWindow,
    maxOutputTokens,
    requestedOutputTokens,
    autoCompactWindow,
    hasPinnedSubagentModel: Boolean(env?.CLAUDE_CODE_SUBAGENT_MODEL?.trim()),
    hasPinnedWorkflowSubagentModel: Boolean(env?.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL?.trim()),
    hasPinnedMaxOutputTokens,
    hasPinnedMaxContextTokens,
    usageModels: liveUsageModels(route.usageModels)
  }
}

function nativeEffort(effort: ReasoningEffortOption): Options['effort'] {
  switch (effort) {
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return effort
  }
  return undefined
}

function gatewayRequestHeaders({ reasoningEffort, serviceTier, fastMode }: ClaudeGatewayTurnOptions) {
  return {
    [CHERRY_REASONING_EFFORT_HEADER]: reasoningEffort,
    [CHERRY_SERVICE_TIER_HEADER]: serviceTier,
    [CHERRY_FAST_MODE_HEADER]: String(fastMode)
  }
}

export function buildLiveFlagEnv(
  model: ConnectionConfig['live']['model'],
  reasoning: ConnectionConfig['live']['reasoning'],
  ...headers: CustomHeaderSource[]
): Record<string, string> {
  const { primary, opus, sonnet, haiku } = model.modelIds
  const gateway = reasoning.routeBranch === 'gateway'
  const customHeaders = mergeAnthropicCustomHeaders(...headers, reasoning.anthropicCustomHeaders)
  return {
    ANTHROPIC_MODEL: primary,
    ANTHROPIC_DEFAULT_OPUS_MODEL: opus,
    ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
    ...(gateway && !model.hasPinnedSubagentModel && { CLAUDE_CODE_SUBAGENT_MODEL: primary }),
    ...(gateway && !model.hasPinnedWorkflowSubagentModel && { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: primary }),
    ...(model.autoCompactWindow !== undefined && {
      ...(!model.hasPinnedMaxOutputTokens && { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(model.requestedOutputTokens) }),
      ...(!model.hasPinnedMaxContextTokens && { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(model.contextWindow) })
    }),
    ...(customHeaders && { ANTHROPIC_CUSTOM_HEADERS: customHeaders })
  }
}

/**
 * Normalized tool-policy facts — the boundary-reconcilable side of {@link ConnectionConfig}.
 * Permission mode and newly disabled tools can be applied mid-turn. `disabledTools` also affects
 * the rebuild signature because restoring a disabled tool to the SDK context requires a rebuild.
 */
export interface ToolPolicyFacts {
  permissionMode: AgentPermissionMode | null
  disabledTools: string[]
  mcps: string[]
}

export function toolPolicyFactsEqual(a: ToolPolicyFacts, b: ToolPolicyFacts): boolean {
  // Arrays are sorted at derivation, so JSON equality is order-insensitive here.
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Staleness identity of an agent-session runtime connection, derived read-only at connect time and
 * re-derived at reconcile time. `rebuildSignature` covers everything baked into the spawned
 * subprocess (route/env, cwd, prompt inputs, skills whitelist, MCP definitions, credential
 * fingerprint); `live` carries the hot-appliable facts, diffed per key by the connection's reconcile.
 *
 * NOTE: `agent.mcps` and `agent.disabledTools` feed BOTH groups on purpose — their policy-gating
 * side is live (snapshot update), but the spawned MCP/disallowed-tool sets are rebuild-only. An edit
 * therefore live-heals the gate and flags `rebuild` for the subprocess context.
 *
 * Spike result (SDK 0.3.185, why MCP servers are NOT a live key): `query.setMcpServers` manages a
 * separate "dynamically managed" server layer in the CLI — it cannot remove servers baked into the
 * spawn-time `options.mcpServers`, so MCP removal always needs a rebuild, and additions-only
 * hot-plug would force reconcile to track a baked-vs-dynamic split plus mcpToolMetadata /
 * toolPolicySnapshot sync. Rebuild-at-next-turn covers both directions with none of that; promote
 * additions to a live key later if the reconnect cost ever matters.
 */
export interface ConnectionConfig {
  rebuildSignature: string
  /** Per-field hashes used only to identify which spawn-frozen facts caused a rebuild. */
  rebuildFactFingerprints: Readonly<Record<string, string>>
  live: {
    toolPolicy: ToolPolicyFacts
    model: ReturnType<typeof liveModelFacts>
    reasoning: {
      reasoningEffort: ReasoningEffortOption
      routeBranch: ClaudeCodeRouteFacts['branch']
      gatewayTurnOptions?: ClaudeGatewayTurnOptions
      anthropicCustomHeaders?: ReturnType<typeof gatewayRequestHeaders>
    }
  }
}

export type DeriveConnectionConfigResult = { ok: true; config: ConnectionConfig } | { ok: false; reason: 'unroutable' }

function withPermissionMode(agent: AgentEntity, permissionModeOverride?: AgentPermissionMode): AgentEntity {
  return permissionModeOverride
    ? { ...agent, configuration: { ...agent.configuration, permission_mode: permissionModeOverride } }
    : agent
}

/**
 * Pure facts extractor for connection staleness — NOT a builder inversion. Reads the same inputs
 * the settings builder consumes and reduces them to a signature + live facts, WITHOUT touching the
 * builder's side effects: no workspace mkdir, no builtin-agent provisioning, no shared
 * tool-policy-snapshot update (mutating it here would make the permission applier think the SDK is
 * already in sync — forking local policy from the subprocess), no MCP instance construction, no
 * gateway start/key generation, no key-rotation advance.
 *
 * Discipline: any NEW input added to `buildClaudeCodeSessionSettings` /
 * `buildClaudeCodeQueryRequestForAgentSession` that changes the spawned subprocess's behavior must
 * be added to the facts below (or to {@link ToolPolicyFacts} if it becomes hot-appliable).
 *
 * Known limitation: MCP facts cover the DB server definitions, not the runtime-discovered tool
 * lists (reading those goes through the MCP client — not a pure read). Tool-list drift within an
 * unchanged definition does not flag staleness; policy gating still heals live via the snapshot.
 */
export async function deriveConnectionConfig(
  sessionId: string,
  connectionModelId?: UniqueModelId,
  reasoningEffort: ReasoningEffortOption = 'default',
  fastMode = false,
  selectedKnowledgeBaseIds: readonly string[] = [],
  serviceTier: AgentRuntimeConnectInput['serviceTier'] = 'standard',
  /** True for a headless (scheduled/responder-less) turn: it resolves against the agent
   *  default while ignoring session overrides. */
  headless = false,
  permissionModeOverride?: AgentPermissionMode
): Promise<DeriveConnectionConfigResult> {
  const unroutable = { ok: false, reason: 'unroutable' } as const

  const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
  if (!session?.agentId) return unroutable
  const storedAgent = agentService.getAgent(session.agentId)
  if (!storedAgent) return unroutable
  const agent = withPermissionMode(storedAgent, permissionModeOverride)
  // A cleared agent default still routes when the session carries its own
  // override — only a session with no effective model is unroutable.
  const effectiveModel = connectionModelId ?? (headless ? agent.model : (session.model ?? agent.model))
  if (!effectiveModel) return unroutable
  try {
    return {
      ok: true,
      config: await deriveConnectionConfigFromSnapshot(
        session,
        agent,
        effectiveModel,
        reasoningEffort,
        fastMode,
        selectedKnowledgeBaseIds,
        undefined,
        serviceTier,
        connectionModelId,
        headless
      )
    }
  } catch (error) {
    // Deleted provider/model rows — the connection cannot be rebuilt to a valid target, so it is
    // invalid rather than merely stale. A knowledge-scope change also routes here on every rebuild
    // check, so an unexpected throw (missing workspace, skill-whitelist I/O) would otherwise end the
    // turn as `paused` with no trace at all — log before swallowing.
    logger.warn('Failed to derive connection config; treating the connection as unroutable', {
      sessionId,
      error
    })
    return unroutable
  }
}

async function effectiveBaseEnvironment(agent: AgentEntity): Promise<Record<string, string | undefined>> {
  const proxyEnvironment = getProxyEnvironment(process.env)
  const userEnv = Object.entries(agent.configuration?.env_vars ?? {}).filter(([, value]) => typeof value === 'string')
  // Only proxy values and the unblocked budget/subagent pins are read from this environment.
  return {
    ...(await getClaudeCodeLoginShellEnvironment(proxyEnvironment)),
    ...proxyEnvironment,
    ...Object.fromEntries(userEnv)
  }
}

async function deriveConnectionConfigFromSnapshot(
  session: AgentSessionEntity,
  agent: AgentEntity,
  uniqueModelId: UniqueModelId,
  reasoningEffort: ReasoningEffortOption,
  fastMode: boolean,
  selectedKnowledgeBaseIds: readonly string[] = [],
  materialized?: ConnectionMaterializationFacts,
  serviceTier: AgentRuntimeConnectInput['serviceTier'] = 'standard',
  connectionModelId?: UniqueModelId,
  headless = false
): Promise<ConnectionConfig> {
  const cwd = session.workspace?.path
  if (!cwd) throw new Error(`Agent session ${session.id} has no workspace path`)
  let model = materialized?.model
  let effectiveFastMode = materialized?.fastMode ?? false
  let routeFacts = materialized?.route
  if (!routeFacts || !model) {
    const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
    const provider = providerService.getByProviderId(providerId)
    model = modelService.getByKey(providerId, modelId)
    const { baseUrl } = resolveEffectiveEndpoint(provider, model)
    // A stale primary capture must not inherit newer sub-model settings.
    // Compare against the dispatch mode's effective model so ordinary overrides keep their aliases.
    const pinSubModelsToPrimary =
      connectionModelId !== undefined && connectionModelId !== (headless ? agent.model : (session.model ?? agent.model))
    routeFacts = deriveRouteFacts(
      provider,
      model,
      modelId,
      baseUrl,
      pinSubModelsToPrimary ? undefined : agent.planModel,
      pinSubModelsToPrimary ? undefined : agent.smallModel
    )
    if (routeFacts.branch === 'external-cli') {
      effectiveFastMode =
        fastMode && isSupportFastMode(provider, model) && provider.fastMode.transport === 'claude-code'
    }
  }
  const skills = materialized?.skills ?? (await buildSkillWhitelist(agent, cwd))
  const notificationContext = materialized?.notificationContext ?? resolveAgentNotificationContext(session.id, agent.id)
  const baseEnv = materialized?.baseEnv ?? (await effectiveBaseEnvironment(agent))
  const proxyEnvironmentFingerprint =
    materialized?.proxyEnvironmentFingerprint ??
    createAgentProxyEnvironmentFingerprint(baseEnv, { additionalBypassRule: gatewayBypassRule(routeFacts) })
  const liveModel = liveModelFacts(uniqueModelId, model, routeFacts, baseEnv)
  const gateway = routeFacts.branch === 'gateway'
  const nativeThinking = gateway
    ? undefined
    : (materialized?.thinkingOptions ?? resolveClaudeCodeThinkingOptions(model, reasoningEffort))
  const gatewayTurnOptions: ClaudeGatewayTurnOptions | undefined = gateway
    ? { reasoningEffort, serviceTier: serviceTier ?? 'standard', fastMode }
    : undefined
  const builtinRole = agent.configuration?.builtin_role
  const instructions =
    builtinRole && !agent.instructions?.trim()
      ? loadBuiltinAgentDefinition(builtinRole)?.instructions
      : agent.instructions
  const rebuildFacts = {
    promptSuggestions: !headless && application.get('PreferenceService').get('agent.input.suggestions.enabled'),
    supportsImages: Array.isArray(model.capabilities) && isVisionModel(model),
    fastMode: effectiveFastMode,
    route: {
      branch: routeFacts.branch,
      baseUrl: routeFacts.baseUrl,
      credentialsFingerprint: routeFacts.credentialsFingerprint,
      toolSearchCompatible: routeFacts.toolSearchCompatible
    },
    thinkingConfig: gateway ? undefined : { reasoningEffort, ...nativeThinking },
    // CLI 2.1.311 keeps the startup auto-compact setting when the flag layer changes.
    autoCompactWindow: liveModel.autoCompactWindow,
    pinnedEnv: {
      subagent: baseEnv.CLAUDE_CODE_SUBAGENT_MODEL?.trim() || undefined,
      workflowSubagent: baseEnv.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL?.trim() || undefined,
      maxOutput: baseEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
      maxContext: baseEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    },
    cwd,
    // Rebuild fact: language change invalidates the warm connection so the new
    // language instruction is baked into the next prompt and prompt cache. This
    // trades cache preservation for correctness — first turn after change pays
    // full input-token cost until the new prefix is cached.
    language:
      materialized?.effectiveLanguage !== undefined ? materialized.effectiveLanguage : getEffectiveAgentLanguage(agent),
    instructions: agent.instructions ?? null,
    promptOverrides: EDITABLE_PROMPT_SECTIONS.map(
      (section) => agent.configuration?.prompt_overrides?.[section] ?? null
    ),
    nativePromptEnabled: agent.configuration?.claude_code_native_prompt_enabled !== false,
    // Persistent variable inputs rebuild the connection. Date/time variables intentionally remain
    // connection snapshots instead of invalidating this signature every turn.
    compactionPercent: materialized ? materialized.compactionPercent : taskCompactionPercent(session),
    promptUserName: application.get('PreferenceService').get('app.user.name') || 'Unknown Username',
    promptModelName: instructions?.includes('{{model_name}}')
      ? materialized?.promptModelName !== undefined
        ? materialized.promptModelName
        : resolvePromptModelName(uniqueModelId, agent)
      : null,
    browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
    computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled'),
    builtinRole: agent.configuration?.builtin_role ?? null,
    bootstrapCompleted: agent.configuration?.bootstrap_completed ?? null,
    skills: [...skills].sort(),
    envVars: Object.entries(agent.configuration?.env_vars ?? {})
      .filter(([key]) => !isAgentProxyEnvironmentKey(key))
      .sort(([a], [b]) => a.localeCompare(b)),
    proxyEnvironment: proxyEnvironmentFingerprint,
    disabledTools: [...(agent.disabledTools ?? [])].sort(),
    hideFileWriteTools: agent.configuration?.permission_mode === 'plan',
    knowledgeBaseIds: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds),
    mcp: materialized?.mcp ?? deriveMcpDefinitionFacts(agent.mcps),
    notificationContext
  }
  const rebuildFactFingerprints = Object.fromEntries(
    Object.entries(rebuildFacts).map(([name, value]) => [
      name,
      createHash('sha256')
        .update(JSON.stringify(value) ?? 'undefined')
        .digest('hex')
    ])
  )

  return {
    rebuildSignature: createHash('sha256').update(JSON.stringify(rebuildFacts)).digest('hex'),
    rebuildFactFingerprints,
    live: {
      model: liveModel,
      reasoning: {
        reasoningEffort,
        routeBranch: routeFacts.branch,
        gatewayTurnOptions,
        anthropicCustomHeaders: gatewayTurnOptions ? gatewayRequestHeaders(gatewayTurnOptions) : undefined
      },
      toolPolicy: {
        permissionMode: agent.configuration?.permission_mode ?? null,
        disabledTools: [...(agent.disabledTools ?? [])].sort(),
        mcps: [...(agent.mcps ?? [])].sort()
      }
    }
  }
}

/** Server definitions and connected metadata; never starts client connections. */
function deriveMcpDefinitionFacts(mcpIds: string[] | null | undefined, snapshots?: McpServerSnapshotMap): unknown[] {
  return [...(mcpIds ?? [])].sort().map((mcpId) => {
    const server = snapshots ? snapshots.get(mcpId) : mcpServerService.findByIdOrName(mcpId)
    if (!server) return { mcpId, missing: true }
    return {
      mcpId,
      id: server.id,
      name: server.name,
      instructions: application.get('McpRuntimeService').getConnectedServerInstructions(server.id) ?? null,
      type: server.type,
      command: server.command ?? null,
      args: server.args ?? null,
      baseUrl: server.baseUrl ?? null,
      env: Object.entries(server.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      headers: Object.entries(server.headers ?? {}).sort(([a], [b]) => a.localeCompare(b))
    }
  })
}

function captureMcpServerSnapshots(mcpIds: string[] | null | undefined): McpServerSnapshotMap {
  const snapshots = new Map<string, McpServer | undefined>()
  for (const mcpId of mcpIds ?? []) {
    snapshots.set(mcpId, mcpServerService.findByIdOrName(mcpId))
  }
  return snapshots
}

export async function buildClaudeCodeQueryRequestForAgentSession(
  sessionId: string,
  effectiveResume?: string | null,
  /** Connection-scoped model override: a live turn runs on the model captured at its creation,
   *  which may differ from the agent's latest model after a mid-window edit. Defaults to the
   *  agent's current model (prewarm and turn-less connections). */
  connectionModelId?: UniqueModelId,
  /** Canonical reasoning selection frozen when the turn was submitted. */
  reasoningEffort: ReasoningEffortOption = 'default',
  /** Fast selection frozen when the turn was submitted. */
  fastMode = false,
  /** Composer knowledge selection frozen when the turn was submitted. */
  selectedKnowledgeBaseIds: readonly string[] = [],
  serviceTier: AgentRuntimeConnectInput['serviceTier'] = 'standard',
  /** True for a headless (scheduled/responder-less) turn: it resolves against the agent
   *  default while ignoring session overrides. */
  headless = false,
  permissionModeOverride?: AgentPermissionMode
): Promise<ClaudeCodeAgentSessionQueryRequest | undefined> {
  const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
  if (!session?.agentId) return undefined

  const storedAgent = agentService.getAgent(session.agentId)
  if (!storedAgent) return undefined
  const agent = withPermissionMode(storedAgent, permissionModeOverride)
  // A cleared agent default still routes when the session carries its own
  // override — only a session with no effective model is unroutable.
  const uniqueModelId = connectionModelId ?? (headless ? agent.model : (session.model ?? agent.model))
  if (!uniqueModelId) return undefined
  const linkedChannelSnapshot = resolveLinkedNotifyChannel(session.id, agent.id)
  const notificationContext = resolveAgentNotificationContext(session.id, agent.id, linkedChannelSnapshot)
  const mcpServerSnapshots = captureMcpServerSnapshots(agent.mcps)

  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  const provider = providerService.getByProviderId(providerId)
  const model = { ...modelService.getByKey(providerId, modelId) }
  // Freeze the model metadata that configures this subprocess. Re-reading it after async route,
  // settings, and skill materialization can otherwise make the baseline describe a different
  // compaction window from the one actually passed to Claude Code.
  const compactionPercent = taskCompactionPercent(session)
  const contextWindow = model.contextWindow
  const maxOutputTokens = model.maxOutputTokens
  const nativeFastMode =
    isExternalCliProvider(provider) &&
    fastMode &&
    isSupportFastMode(provider, model) &&
    provider.fastMode.transport === 'claude-code'
  const { baseUrl } = resolveEffectiveEndpoint(provider, model)
  // A stale primary capture must not inherit newer sub-model settings.
  // Compare against the dispatch mode's effective model so ordinary overrides keep their aliases.
  const pinSubModelsToPrimary =
    connectionModelId !== undefined && connectionModelId !== (headless ? agent.model : (session.model ?? agent.model))
  const planModel = pinSubModelsToPrimary ? undefined : agent.planModel
  const smallModel = pinSubModelsToPrimary ? undefined : agent.smallModel
  const route = await resolveClaudeCodeRuntimeRoute(
    session.id,
    provider,
    model,
    modelId,
    baseUrl,
    planModel,
    smallModel,
    {
      type: 'agent',
      id: agent.id,
      name: agent.name ?? null,
      icon: agent.configuration?.avatar ?? null
    }
  )
  const resumeSessionId =
    (effectiveResume === undefined
      ? agentSessionMessageService.getLastRuntimeResumeToken(session.id)
      : effectiveResume) ?? undefined
  const effectiveLanguage = getEffectiveAgentLanguage(agent)
  const promptModelName = resolvePromptModelName(uniqueModelId, agent)
  const thinkingOptions =
    route.branch === 'external-cli' ? resolveClaudeCodeThinkingOptions(model, reasoningEffort) : undefined
  const baseSettings = await buildClaudeCodeSessionSettings(
    session,
    provider,
    {
      contextWindow,
      compactionPercent,
      maxOutputTokens,
      lastAgentSessionId: resumeSessionId,
      mcpServerSnapshots,
      linkedChannelSnapshot,
      notificationContext,
      knowledgeBaseIds: selectedKnowledgeBaseIds,
      supportsImages: Array.isArray(model.capabilities) && isVisionModel(model),
      thinkingOptions,
      fastMode: nativeFastMode,
      effectiveLanguage,
      promptModelName,
      effectiveModelId: uniqueModelId
    },
    agent
  )
  const baseEnv = await effectiveBaseEnvironment(agent)
  const settingsEnv = baseSettings.env
  if (settingsEnv?.CLAUDE_CODE_SUBAGENT_MODEL !== undefined)
    baseEnv.CLAUDE_CODE_SUBAGENT_MODEL = settingsEnv.CLAUDE_CODE_SUBAGENT_MODEL
  if (settingsEnv?.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL !== undefined)
    baseEnv.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL = settingsEnv.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL
  // Capture the baseline from the exact route, MCP rows, agent snapshot, and skill list that
  // materialized this request. This runs after route materialization so a first-use gateway key is
  // already persisted and the connect-time fingerprint matches later pure reconciles.
  const connectionConfig = await deriveConnectionConfigFromSnapshot(
    session,
    agent,
    uniqueModelId,
    reasoningEffort,
    fastMode,
    selectedKnowledgeBaseIds,
    {
      route: toConnectionRouteFacts(route),
      mcp: deriveMcpDefinitionFacts(agent.mcps, mcpServerSnapshots),
      skills: baseSettings.skills ?? [],
      notificationContext,
      compactionPercent,
      model,
      baseEnv,
      thinkingOptions,
      fastMode: nativeFastMode,
      proxyEnvironmentFingerprint: createAgentProxyEnvironmentFingerprint(baseSettings.env ?? {}, {
        additionalBypassRule: gatewayBypassRule(route)
      }),
      effectiveLanguage,
      promptModelName
    },
    serviceTier,
    connectionModelId,
    headless
  )
  const settings = mergeRuntimeSettings(baseSettings, route, connectionConfig.live)
  const sdkModelId = route.modelIds.primary
  const options = createClaudeCodeQueryOptions({
    modelId: sdkModelId,
    settings,
    effectiveResume: resumeSessionId ?? settings.resume
  })

  options.promptSuggestions = !headless && application.get('PreferenceService').get('agent.input.suggestions.enabled')

  return {
    connectionConfig,
    key: settings.warmQueryKey ?? session.id,
    options,
    initializeTimeoutMs: settings.warmQueryInitializeTimeoutMs,
    notificationContext,
    credentialsFingerprint: route.credentialsFingerprint,
    knowledgeBaseIds: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds),
    settings,
    sdkModelId,
    ...(route.branch === 'gateway' && contextWindow
      ? { contextWindow: { model: sdkModelId, tokens: contextWindow } }
      : {}),
    usageCapture: route.usageCapture
  }
}

/** Encode reasoning for CLI subscriptions, whose requests bypass Cherry's provider execution. */
function resolveClaudeCodeThinkingOptions(
  model: Model,
  reasoningEffort: ReasoningEffortOption
): { effort?: Options['effort']; thinking?: Options['thinking'] } {
  const profile = providerRegistryService.resolveReasoningProfile(
    {
      id: 'anthropic',
      presetProviderId: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    },
    model,
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  )
  const invocationModel = profile.support
    ? { ...model, reasoning: projectRuntimeReasoning(profile.support, profile.wire) }
    : model
  const invocation = resolveReasoningInvocation({
    selection: reasoningEffort,
    model: invocationModel,
    profile: profile.wire,
    maxTokens: model.maxOutputTokens
  })
  const encoded = encodeReasoningInvocation(invocation)
  const native = encoded.thinking as
    | { type: string; budgetTokens?: number; display?: 'summarized' | 'omitted' }
    | undefined
  let thinking: Options['thinking']
  switch (native?.type) {
    case 'disabled':
      thinking = { type: 'disabled' }
      break
    case 'adaptive':
      thinking = { type: 'adaptive', display: native.display }
      break
    case 'enabled':
      thinking = { type: 'enabled', budgetTokens: native.budgetTokens, display: native.display }
      break
  }

  return { effort: nativeEffort(encoded.effort as ReasoningEffortOption), thinking }
}

/**
 * Pure (read-only) half of the route resolution: branch decision, model-id slots, baseUrl and the
 * credentials fingerprint — everything the staleness signature needs. MUST stay side-effect free:
 * no `resolveApiKey` (advances rotation), no gateway `ensureValidApiKey` (persists a key on
 * first use) or `start()` (boots the HTTP server). Credential *values* are materialized by
 * {@link resolveClaudeCodeRuntimeRoute} only when a query (warm or live) is materialized.
 */
function deriveRouteFacts(
  primaryProvider: Provider,
  primaryModel: Model,
  primaryModelId: string,
  primaryBaseUrl: string,
  planModel: UniqueModelId | null | undefined,
  smallModel: UniqueModelId | null | undefined
): ClaudeCodeRouteFacts {
  const primaryRef: RuntimeModelRef = {
    providerId: primaryProvider.id,
    modelId: primaryModelId,
    apiModelId: primaryModel.apiModelId ?? primaryModelId,
    contextWindow: primaryModel.contextWindow,
    provider: primaryProvider,
    model: primaryModel
  }
  const opusRef = primaryRef
  // Captured turns pin background slots to their original primary; later edits cannot redirect them.
  const sonnetRef = resolveRuntimeModelRef(planModel, primaryRef)
  const haikuRef = resolveRuntimeModelRef(smallModel, primaryRef)

  // ToolSearch is gated on the *primary* model only: it is the only one that can emit ToolSearch
  // calls, and every dynamically-loaded tool declaration lands in the shared conversation the
  // primary model must parse. Sub-models are pinned to the primary whenever they differ from
  // `agent.model` (see `pinSubModelsToPrimary`), so keying on the primary never misses a
  // per-turn model override.
  const toolSearchCompatible = supportsDynamicallyLoadedTools(primaryRef.apiModelId)

  // Subscription login cannot serve another provider or authenticate against the internal gateway.
  // Pin incompatible background slots to the primary instead of exporting subscription credentials.
  if (isExternalCliProvider(primaryProvider)) {
    const pinToPrimary = (ref: RuntimeModelRef) => (ref.providerId === primaryProvider.id ? ref : primaryRef)
    const externalRefs = {
      primary: primaryRef,
      opus: primaryRef,
      sonnet: pinToPrimary(sonnetRef),
      haiku: pinToPrimary(haikuRef)
    }
    const modelIds = {
      primary: externalRefs.primary.apiModelId,
      opus: externalRefs.opus.apiModelId,
      sonnet: externalRefs.sonnet.apiModelId,
      haiku: externalRefs.haiku.apiModelId
    }
    return {
      branch: 'external-cli',
      credentialsFingerprint: 'external-cli',
      toolSearchCompatible,
      modelIds,
      usageModels: buildUsageModels([
        { sdkModelId: modelIds.primary, ref: externalRefs.primary },
        { sdkModelId: modelIds.opus, ref: externalRefs.opus },
        { sdkModelId: modelIds.sonnet, ref: externalRefs.sonnet },
        { sdkModelId: modelIds.haiku, ref: externalRefs.haiku }
      ])
    }
  }

  const slotModelId = (ref: RuntimeModelRef) =>
    toGatewayModelId(ref, isFirstPartyAnthropicSlot(ref, primaryRef, primaryBaseUrl))
  return {
    branch: 'gateway',
    baseUrl: application.get('ApiGatewayService').getInternalGatewayOrigin(),
    credentialsFingerprint: gatewayCredentialsFingerprint(),
    toolSearchCompatible,
    modelIds: {
      primary: slotModelId(primaryRef),
      opus: slotModelId(opusRef),
      sonnet: slotModelId(sonnetRef),
      haiku: slotModelId(haikuRef)
    },
    usageModels: []
  }
}

/** Effectful half: materializes the credentials for the branch {@link deriveRouteFacts} picked. */
async function resolveClaudeCodeRuntimeRoute(
  sessionId: string,
  primaryProvider: Provider,
  primaryModel: Model,
  primaryModelId: string,
  primaryBaseUrl: string,
  planModel: UniqueModelId | null | undefined,
  smallModel: UniqueModelId | null | undefined,
  source: SourceSnapshot
): Promise<ClaudeCodeRuntimeRoute> {
  const facts = deriveRouteFacts(primaryProvider, primaryModel, primaryModelId, primaryBaseUrl, planModel, smallModel)
  switch (facts.branch) {
    case 'external-cli':
      return {
        ...facts,
        usageCapture: {
          owner: 'agent-sdk',
          credentialReceipt: { attribution: 'auth', method: 'external-cli' },
          providerId: primaryProvider.id,
          providerName: primaryProvider.name ?? null,
          source,
          frozenModels: facts.usageModels
        }
      }
    case 'gateway': {
      const gateway = await resolveApiGatewayRuntime(sessionId)
      return {
        ...facts,
        baseUrl: gateway.baseUrl,
        apiKey: gateway.apiKey,
        customHeaders: gateway.usageHeaders,
        usageCapture: { owner: 'provider-calls' },
        credentialsFingerprint: gatewayCredentialsFingerprint()
      }
    }
  }
}

function toConnectionRouteFacts(route: ClaudeCodeRuntimeRoute): ClaudeCodeRouteFacts {
  return {
    branch: route.branch,
    baseUrl: route.baseUrl,
    credentialsFingerprint: route.credentialsFingerprint,
    toolSearchCompatible: route.toolSearchCompatible,
    modelIds: route.modelIds,
    usageModels: route.usageModels
  }
}

function resolveRuntimeModelRef(
  uniqueModelId: UniqueModelId | null | undefined,
  fallback: RuntimeModelRef
): RuntimeModelRef {
  if (!uniqueModelId) return fallback
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  if (providerId === fallback.providerId && modelId === fallback.modelId) return fallback

  try {
    let provider: ReturnType<typeof providerService.getByProviderId> | undefined
    try {
      provider = providerService.getByProviderId(providerId)
    } catch {
      provider = undefined
    }
    let model: ReturnType<typeof modelService.getByKey> | undefined
    try {
      model = modelService.getByKey(providerId, modelId)
    } catch {
      model = undefined
    }
    return {
      providerId,
      modelId,
      apiModelId: model?.apiModelId ?? modelId,
      contextWindow: model?.contextWindow,
      provider,
      model
    }
  } catch {
    return { providerId, modelId, apiModelId: modelId }
  }
}

/** Matches the internal gateway's endpoint preference without modifying the model catalog. */
function usesAnthropicMessagesEndpoint(ref: RuntimeModelRef): boolean {
  if (!ref.provider || !ref.model) return false
  return (
    resolveEffectiveEndpoint(ref.provider, ref.model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).endpointType ===
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  )
}

/**
 * Gateway-slotted id. Anthropic-dialect slots keep the `[1m]` marker, which raises
 * the CLI's local budget; the CLI strips it before egress and the gateway tolerates a stray marker.
 */
function toGatewayModelId(ref: RuntimeModelRef, isAnthropicNative: boolean): string {
  const apiModelId = usesAnthropicMessagesEndpoint(ref)
    ? with1mSuffix(ref.apiModelId, ref.contextWindow, isAnthropicNative)
    : ref.apiModelId
  return formatGatewayModelId(ref.providerId, apiModelId)
}

/** Each gateway slot resolves its own provider for the first-party context-window policy. */
function isFirstPartyAnthropicSlot(ref: RuntimeModelRef, primaryRef: RuntimeModelRef, primaryBaseUrl: string): boolean {
  const provider = ref.provider
  if (!provider) return false
  const baseUrl = resolveAnthropicBaseUrl(provider, ref === primaryRef ? primaryBaseUrl : '')
  return Boolean(baseUrl) && isAnthropicOfficialHost(baseUrl)
}

function resolveAnthropicBaseUrl(provider: Provider, baseUrl: string) {
  // Claude SDK manages API versioning itself — ANTHROPIC_BASE_URL must not include /v1.
  const anthropicEndpointUrl = provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl
  const rawBaseUrl = anthropicEndpointUrl || baseUrl
  return rawBaseUrl ? withoutTrailingApiVersion(formatApiHost(rawBaseUrl, false)) : undefined
}

function mergeRuntimeSettings(
  settings: ClaudeCodeSettings,
  route: ClaudeCodeRuntimeRoute,
  live: ConnectionConfig['live']
): ClaudeCodeSettings {
  const env = mergeAgentLoopbackProxyBypass(
    {
      ...settings.env,
      ...(route.branch === 'gateway'
        ? {
            API_TIMEOUT_MS: settings.env?.API_TIMEOUT_MS ?? String(DEFAULT_TIMEOUT),
            API_FORCE_IDLE_TIMEOUT: settings.env?.API_FORCE_IDLE_TIMEOUT ?? '0',
            CLAUDE_STREAM_IDLE_TIMEOUT_MS: settings.env?.CLAUDE_STREAM_IDLE_TIMEOUT_MS ?? String(DEFAULT_TIMEOUT)
          }
        : {}),
      // Auto-mode permission classifier (SDK 0.3.284+, see anthropics/claude-code#101083 and
      // CherryHQ/cherry-studio#21325): the CLI resolves it from ANTHROPIC_DEFAULT_SONNET_MODEL when set
      // (else the main model) and no longer consults ANTHROPIC_DEFAULT_HAIKU_MODEL, which only serves
      // background titles/summaries. CLAUDE_CODE_AUTO_MODE_MODEL and
      // CLAUDE_INTERNAL_FC_OVERRIDES.tengu_auto_mode_config are currently unread — re-measure on SDK upgrades.
      ...(route.apiKey ? { ANTHROPIC_API_KEY: route.apiKey, ANTHROPIC_AUTH_TOKEN: route.apiKey } : {}),
      ...(route.baseUrl ? { ANTHROPIC_BASE_URL: route.baseUrl } : {}),
      ...buildLiveFlagEnv(live.model, live.reasoning, settings.env?.ANTHROPIC_CUSTOM_HEADERS, route.customHeaders)
    },
    { additionalBypassRule: gatewayBypassRule(route) }
  )
  // `buildEnvironment` force-enables the SDK's ToolSearch via `ENABLE_TOOL_SEARCH=auto` before the
  // per-turn model is known, and the var is in the blocked list so agents cannot override it. When
  // the effective connection model rejects dynamically-loaded tool declarations (e.g. Kimi models
  // other than K3 on Moonshot's Anthropic endpoint → `400 Invalid request: tokenization failed`),
  // drop it here so the SDK falls back to loading every tool upfront.
  if (!route.toolSearchCompatible) {
    delete env.ENABLE_TOOL_SEARCH
  }
  return {
    ...settings,
    env
  }
}

export async function buildClaudeCodeWarmQueryRequestForAgentSession(
  sessionId: string
): Promise<WarmQueryRequest | undefined> {
  const session = agentSessionService.getById(sessionId)
  if (!session?.agentId) return undefined
  const agent = agentService.getAgent(session.agentId)
  if (!agent) return undefined
  // Prewarm interactive use of the agent default. Headless turns reconcile their own options.
  const request = await buildClaudeCodeQueryRequestForAgentSession(
    sessionId,
    undefined,
    agent.model ?? undefined,
    'default',
    false,
    [],
    'standard',
    false
  )
  if (!request) return undefined
  return {
    key: request.key,
    options: request.options,
    initializeTimeoutMs: request.initializeTimeoutMs,
    connectionRebuildSignature: request.connectionConfig.rebuildSignature,
    credentialsFingerprint: request.credentialsFingerprint,
    usageCapture: request.usageCapture,
    knowledgeBaseIds: request.knowledgeBaseIds,
    notificationContext: request.notificationContext
  }
}

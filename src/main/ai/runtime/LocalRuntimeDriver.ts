import type { RuntimeAccountAccess, RuntimeAccountResult } from '@cherrystudio/agent-runtime'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { CodeCliService } from '@main/services/cliHost'
import { resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import {
  authenticateViaCli,
  type CliAuthCommandSpec,
  readCliAccount,
  resolveCliAuthCommand
} from '@main/services/localRuntime'
import { replacePromptVariables } from '@main/utils/prompt'
import {
  getLocalAgentLaunchMode,
  getLocalAgentPreset,
  getLocalAgentProtocol,
  getLocalRuntimeCapabilities,
  type LocalAgentCheckResult,
  type LocalAgentConfiguration,
  type LocalAgentModelCatalog,
  type LocalAgentProtocol,
  type LocalAgentProtocolInfo,
  type LocalAgentRuntime,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import { resolveLocalLaunch, type LocalLaunchTarget } from '../agentSession/localContext'
import {
  buildCachedAcpSessionInfo,
  getCachedAcpCapabilities,
  invalidateAcpCapabilities,
  invalidateAcpCapabilitiesByPreset
} from './acp/AcpCapabilityCache'
import { buildAcpIdleSessionView } from './acp/acpPermissionPolicy'
import { prepareAgentSessionWorkspaceDirectory } from './agentSessionWorkspace'
import type { CliLaunchPolicy } from './cli/cliProgram'
import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from './fork'
import { enrichLocalAgentModels } from './localAgentModelMetadata'
import { LocalAgentSessionRestoreError } from './LocalAgentSessionRestoreError'
import {
  isHeadOnlyLocalForkCheckpoint,
  LocalForkCheckpointSchema,
  localForkNativeThreadId,
  parseLocalForkCheckpoint
} from './localFork'
import type {
  AgentRuntimeConnectInput,
  AgentSessionRuntimeDriver,
  LocalRuntimeConnectInput,
  RuntimeCommandCapabilities,
  RuntimeCommandContext
} from './types'

export type LocalAgentIdleSessionView = Pick<
  Extract<LocalAgentSessionView, { info: null }>,
  'cachedInfo' | 'connecting' | 'permissionUnavailable' | 'idleMode' | 'idleHostPermission' | 'idleLaunchPermission'
>

export type LocalAgentIdleSessionContext = {
  isOrdinaryConversation: boolean
  isConnecting: boolean
  preferredModelId?: string
}

export type ResolvedLocalTerminalAuth = Pick<
  Parameters<CodeCliService['openTerminal']>[0],
  'executable' | 'args' | 'env' | 'usesCherryExecutionEnv'
>

interface LocalRuntimeAdapter {
  commands?(context: RuntimeCommandContext): RuntimeCommandCapabilities | Promise<RuntimeCommandCapabilities>
  connect(
    input: LocalRuntimeConnectInput,
    config: LocalAgentRuntime,
    cwd: string
  ): ReturnType<AgentSessionRuntimeDriver['connect']>
  fork?(
    input: RuntimeForkInput,
    config: LocalAgentConfiguration,
    context?: { readonly systemPrompt?: string; readonly additionalDirectories?: readonly string[] }
  ): Promise<RuntimeForkResult>
  prewarm?(
    input: Pick<LocalRuntimeConnectInput, 'sessionId' | 'agentId' | 'localPermissionMode' | 'localTarget'>,
    config: LocalAgentRuntime,
    cwd: string
  ): Promise<void>
  closeWarmPools?(): Promise<void>
  listModels(config: LocalAgentConfiguration): Promise<LocalAgentModelCatalog>
  bindAccount?(config: LocalAgentConfiguration): RuntimeAccountAccess | Promise<RuntimeAccountAccess>
  check(config: LocalAgentConfiguration): Promise<LocalAgentProtocolInfo | void>
  logout?(config: LocalAgentConfiguration, signal: AbortSignal): Promise<void>
  resolveTerminalAuth?(config: LocalAgentConfiguration, methodId: string): Promise<ResolvedLocalTerminalAuth>
  resolveCliPolicy?(config: LocalAgentConfiguration): CliLaunchPolicy | undefined
  prepareCliLogin?(
    config: LocalAgentConfiguration,
    spec: CliAuthCommandSpec,
    signal: AbortSignal
  ): Promise<{ executable: string; args: string[]; env: Record<string, string> } | undefined>
}

const idleSessionViewBuilders: Record<
  LocalAgentProtocol,
  (config: LocalAgentRuntime, context: LocalAgentIdleSessionContext) => LocalAgentIdleSessionView
> = {
  acp: (config, context) => {
    const cached = getCachedAcpCapabilities(config)
    const cachedInfo = cached ? buildCachedAcpSessionInfo(cached, context.preferredModelId) : undefined
    return buildAcpIdleSessionView(config, { ...context, cachedInfo })
  },
  claude: (config) => ({ idleMode: getLocalAgentLaunchMode(config) }),
  codex: (config) => ({ idleMode: getLocalAgentLaunchMode(config) }),
  cursor: (config) => ({ idleMode: getLocalAgentLaunchMode(config) })
}

export function buildLocalIdleSessionView(
  config: LocalAgentRuntime,
  context: LocalAgentIdleSessionContext
): LocalAgentIdleSessionView {
  return idleSessionViewBuilders[getLocalAgentProtocol(config.presetId)](config, context)
}

export function invalidateLocalAgentCapabilities(config: LocalAgentConfiguration): void {
  if (getLocalAgentProtocol(config.presetId) === 'acp') {
    invalidateAcpCapabilities(config)
  }
}

export function invalidateLocalPresetCapabilities(presetId: string): void {
  if (getLocalAgentProtocol(presetId) === 'acp') {
    invalidateAcpCapabilitiesByPreset(presetId)
  }
}

export function supportsLocalInteractivePrewarm(presetId?: string): boolean {
  return getLocalAgentProtocol(presetId) === 'acp'
}

export async function prewarmLocalRuntimeSession(
  input: Pick<LocalRuntimeConnectInput, 'sessionId' | 'agentId' | 'localPermissionMode' | 'localTarget'>,
  config: LocalAgentRuntime,
  cwd: string
): Promise<void> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  await adapter.prewarm?.(input, config, cwd)
}

export async function closeLocalRuntimeWarmSession(sessionId: string, cwd?: string): Promise<void> {
  const { closeWarmSession } = await import('./acp/acpDriver')
  await closeWarmSession(sessionId, cwd)
}

export async function closeLocalRuntimeWarmPools(): Promise<void> {
  const { closeWarmPools } = await import('./acp/acpDriver')
  await closeWarmPools()
}

export async function invalidateLocalWarmAgent(agentId: string): Promise<void> {
  const { invalidateWarmAgent } = await import('./acp/acpDriver')
  await invalidateWarmAgent(agentId)
}

const localRuntimeAdapters: Record<LocalAgentProtocol, () => Promise<LocalRuntimeAdapter>> = {
  acp: () => import('./acp/acpDriver'),
  claude: () => import('./claudeCode').then(({ loadLocalClaudeDriver }) => loadLocalClaudeDriver()),
  codex: () => import('./codex/codexDriver'),
  cursor: () => import('./cursor/cursorDriver')
}

export class LocalRuntimeDriver implements AgentSessionRuntimeDriver {
  async commands(context: RuntimeCommandContext): Promise<RuntimeCommandCapabilities> {
    const launch = resolveLocalLaunch(context.session.id, context.agent.id, context.branchHead)
    if (!launch?.config.enabled) return {}
    const adapter = await localRuntimeAdapters[getLocalAgentProtocol(launch.config.presetId)]()
    return adapter.commands?.(context) ?? {}
  }

  getExecutionId(agent: AgentEntity): `runtime:${string}` | undefined {
    return agent.localRuntime?.enabled ? `runtime:${agent.id}` : undefined
  }
  readonly type = 'local'
  readonly capabilities = ['agent-session'] as const

  isForkCheckpoint(
    value: unknown,
    binding?: Pick<AgentSessionContextRow, 'durableStoreId' | 'nativeThreadId'>
  ): boolean {
    const parsed = LocalForkCheckpointSchema.safeParse(value)
    if (!parsed.success) return false
    return !binding || localForkNativeThreadId(parsed.data) === binding.nativeThreadId
  }

  isHeadOnlyForkCheckpoint(value: unknown): boolean {
    return isHeadOnlyLocalForkCheckpoint(value)
  }

  async fork(input: RuntimeForkInput): Promise<RuntimeForkResult> {
    const checkpoint = parseLocalForkCheckpoint(input.checkpoint)
    if (checkpoint.protocol === 'claude') {
      const adapter = await localRuntimeAdapters.claude()
      if (!adapter.fork) throw new AgentSessionForkError('runtime_unsupported')
      return adapter.fork(input, { env: {} } as LocalAgentConfiguration)
    }
    let providerId: string | null = null
    if (input.sourceContextId) {
      try {
        providerId = agentSessionContextService.context(input.sourceContextId).localProviderId ?? null
      } catch {
        providerId = null
      }
    }
    let session: AgentSessionEntity | undefined
    try {
      session = agentSessionService.getById(input.sourceSessionId)
    } catch {
      session = undefined
    }
    if (!providerId) {
      if (!session?.agentId) throw new AgentSessionForkError('unsupported_checkpoint')
      const binding = agentProviderService.getProjection(session.agentId)
      if (!binding?.enabled) throw new AgentSessionForkError('unsupported_checkpoint')
      providerId = binding.providerId
    }
    const provider = agentProviderService.getProviderConfiguration(providerId)
    if (!provider) throw new AgentSessionForkError('unsupported_checkpoint')
    const config: LocalAgentConfiguration = { ...resolveLocalAgentCredentials(provider), enabled: true }
    if (getLocalAgentProtocol(config.presetId) !== checkpoint.protocol) {
      throw new AgentSessionForkError('unsupported_checkpoint')
    }
    if (getLocalRuntimeCapabilities(config.presetId).fork === 'unavailable') {
      throw new AgentSessionForkError('runtime_unsupported')
    }
    const adapter = await localRuntimeAdapters[checkpoint.protocol]()
    if (!adapter.fork) throw new AgentSessionForkError('runtime_unsupported')
    const agent = session?.agentId ? agentService.getAgent(session.agentId) : undefined
    const promptModelName =
      config.sourceModelId ?? config.nativeModel ?? session?.model ?? agent?.modelName ?? undefined
    const resolvedInstructions = agent?.instructions?.trim()
      ? await replacePromptVariables(agent.instructions, promptModelName)
      : undefined
    const systemPrompt = resolvedInstructions?.trim() ? resolvedInstructions : undefined
    return adapter.fork(input, config, systemPrompt ? { systemPrompt } : undefined)
  }
  async retryWorkspaceCleanup(usageId: string): Promise<boolean> {
    const { retryWarmWorkspaceCleanup } = await import('./acp/acpDriver')
    return retryWarmWorkspaceCleanup(usageId)
  }
  validateSession(session: AgentSessionEntity) {
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    if (!agent?.localRuntime?.enabled) throw new Error('Local agent is disabled')
    if (!session.workspace?.path) throw new Error('Session has no working directory')
  }
  async connect(input: AgentRuntimeConnectInput) {
    let released = false
    const { connect, target } = await this.prepareConnection({
      ...input,
      onStartupReleased: () => {
        released = true
      }
    }).catch((error: unknown) => {
      input.onStartupReleased?.()
      throw error
    })
    try {
      try {
        return await connect(target)
      } catch (error) {
        if (target.kind !== 'resume' || !(error instanceof LocalAgentSessionRestoreError)) throw error
        released = false
        input.onConnectionStage?.({ phase: 'rebuilding', startedAt: Date.now() })
        return await connect({ ...target, kind: 'new', replaces: target.context })
      }
    } catch (error) {
      if (released) input.onStartupReleased?.()
      throw error
    }
  }

  private async prepareConnection(input: AgentRuntimeConnectInput) {
    const session = agentSessionService.getById(input.sessionId)
    this.validateSession(session)
    const launch = resolveLocalLaunch(input.sessionId, input.agentId, input.branchHead, {
      headless: Boolean(input.headless)
    })
    const context = launch?.target.kind === 'resume' ? launch.target.context : undefined
    const isCrossBackendOrigin = launch?.latestContext !== undefined && launch.latestContext.row.runtimeKind !== 'local'
    if (
      !launch ||
      (context && !context.nativeThreadId) ||
      (!context &&
        input.nativeSessionId &&
        !isCrossBackendOrigin &&
        (launch.target.kind !== 'new' ||
          (!launch.target.handoffCutoffMessageId && !launch.target.supersedesPriorSessionContexts)))
    ) {
      throw new LocalAgentSessionRestoreError(
        'The native conversation cannot be restored; create a new session to continue'
      )
    }
    const { config, target } = launch
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const promptModelName =
      config.sourceModelId ??
      config.nativeModel ??
      (!input.headless ? session.model : undefined) ??
      agent?.modelName ??
      undefined
    const [, resolvedInstructions, adapter] = await Promise.all([
      prepareAgentSessionWorkspaceDirectory(session),
      agent?.instructions?.trim()
        ? replacePromptVariables(agent.instructions, promptModelName)
        : Promise.resolve(undefined),
      localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
    ])
    const instructions = resolvedInstructions?.trim() ? resolvedInstructions : undefined
    const connect = (localTarget: LocalLaunchTarget) => {
      const saved = localTarget.kind === 'resume' ? localTarget.context : undefined
      return adapter.connect(
        {
          ...input,
          localTarget,
          ...(instructions ? { systemPrompt: instructions } : {}),
          resumeToken: saved?.status === 'active' ? (saved.nativeThreadId ?? undefined) : undefined,
          nativeSessionId: saved?.nativeThreadId ?? undefined
        },
        config,
        getSessionWorkingDirectory(session)
      )
    }
    return { connect, target }
  }
}

export async function listLocalAgentModels(config: LocalAgentConfiguration): Promise<LocalAgentModelCatalog> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  const catalog = await adapter.listModels(config)
  return { ...catalog, models: enrichLocalAgentModels(catalog.models, config.presetId) }
}

export async function checkLocalAgent(config: LocalAgentConfiguration): Promise<LocalAgentCheckResult> {
  try {
    const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
    const protocolInfo = await adapter.check(config)
    return protocolInfo ? { ok: true, status: 'ready', protocolInfo } : { ok: true, status: 'ready' }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    return {
      ok: false,
      status:
        code === 'LOCAL_AGENT_NOT_INSTALLED'
          ? 'not-installed'
          : code === -32000 || (error instanceof Error && error.name === 'AuthenticationError')
            ? 'authentication-required'
            : code === -32601 || code === -32602
              ? 'incompatible'
              : 'failed',
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function resolveLocalRuntimeAccount(config: LocalAgentConfiguration): Promise<RuntimeAccountAccess> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  const native = await adapter.bindAccount?.(config)
  const preset = getLocalAgentPreset(config.presetId)
  const hasCliLogin = preset?.cliLogin?.length || preset?.providerLogin
  return {
    ...native,
    ...(!native?.readAccount && preset?.accountProbe && { readAccount: (signal) => readCliAccount(config, signal) }),
    ...(hasCliLogin && {
      authenticate(request, host, signal) {
        const spec = resolveCliAuthCommand(config.presetId, request.methodId, request)
        if (spec) return authenticateViaCli(config, spec, host, signal)
        if (native?.authenticate) return native.authenticate(request, host, signal)
        throw new Error('Unknown authentication method')
      }
    })
  }
}

export async function readLocalAgentAccount(config: LocalAgentConfiguration): Promise<RuntimeAccountResult> {
  const access = await resolveLocalRuntimeAccount(config)
  return (
    access.readAccount?.(AbortSignal.timeout(10_000)).catch(() => ({ status: 'unknown' as const })) ?? {
      status: 'unsupported'
    }
  )
}

export async function logoutLocalAgent(
  config: LocalAgentConfiguration,
  signal = AbortSignal.timeout(30_000)
): Promise<void> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  if (!adapter.logout) throw new Error('Sign-out is not supported by this agent')
  return adapter.logout(config, signal)
}

export async function resolveLocalRuntimeTerminalAuth(
  config: LocalAgentConfiguration,
  methodId: string
): Promise<ResolvedLocalTerminalAuth> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  if (!adapter.resolveTerminalAuth) throw new Error('This agent does not support terminal login')
  return adapter.resolveTerminalAuth(config, methodId)
}

export async function resolveLocalRuntimeCliPolicy(
  config: LocalAgentConfiguration
): Promise<CliLaunchPolicy | undefined> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  return adapter.resolveCliPolicy?.(config)
}

export async function prepareLocalRuntimeCliLogin(
  config: LocalAgentConfiguration,
  spec: CliAuthCommandSpec,
  signal: AbortSignal
): Promise<{ executable: string; args: string[]; env: Record<string, string> } | undefined> {
  const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
  return adapter.prepareCliLogin?.(config, spec, signal)
}

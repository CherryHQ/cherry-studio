import { application } from '@application'
import type { RuntimeAccountAccess, RuntimeAccountResult, RuntimeSkillCommand } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'
import { DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS, warmAgentMcpToolCatalogs } from '@main/ai/runtime/agentMcpServers'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import type { CodeCliService } from '@main/services/cliHost'
import {
  authenticateViaCli,
  type CliAuthCommandSpec,
  readCliAccount,
  resolveCliAuthCommand
} from '@main/services/localRuntime'
import { mergeEnvironment } from '@main/utils/env'
import { replacePromptVariables } from '@main/utils/prompt'
import { getRawShellEnv } from '@main/utils/shellEnv'
import { resolveEffectiveLocalRuntimeCapabilities } from '@shared/ai/agentRuntimeCapabilities'
import {
  getLocalAgentLaunchMode,
  getLocalAgentPreset,
  getLocalAgentProtocol,
  isCustomLocalAgent,
  type LocalAgentCheckResult,
  type LocalAgentConfiguration,
  type LocalAgentModelCatalog,
  type LocalAgentProtocol,
  type LocalAgentProtocolInfo,
  type LocalAgentRuntime,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'

import {
  computeLocalAgentProfileSignatureFromAgent,
  resolveLocalLaunch,
  type LocalLaunchTarget
} from '../agentSession/localContext'
import {
  buildCachedAcpSessionInfo,
  getCachedAcpCapabilities,
  invalidateAcpCapabilities,
  invalidateAcpCapabilitiesByPreset
} from './acp/AcpCapabilityCache'
import { buildAcpIdleSessionView } from './acp/acpPermissionPolicy'
import { prepareAgentSessionWorkspaceDirectory } from './agentSessionWorkspace'
import type { CliLaunchPolicy } from './cli/cliProgram'
import { enrichLocalAgentModels } from './localAgentModelMetadata'
import { LocalAgentSessionRestoreError } from './LocalAgentSessionRestoreError'
import {
  buildLocalAgentSkillPromptAppendix,
  getLocalAgentSkillMountSpec,
  listCustomLocalAgentSkillCommands,
  prepareLocalAgentSkillMount,
  resolveCustomLocalAgentSkills
} from './localAgentSkillMount'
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

const localPromptBuilder = new PromptBuilder()

async function buildLocalMemorySection(agent: AgentEntity): Promise<string | undefined> {
  let dataRoot: string
  try {
    dataRoot = application.getPath('feature.agents.data')
  } catch {
    return undefined
  }
  try {
    const agentDataPath = agentDataDirectoryPath(dataRoot, agent.id)
    const memoryDisabled = isAgentMcpToolDisabled(
      buildRawMcpToolName(CHERRY_MCP_SERVER.WORKSPACE, 'memory'),
      agent.disabledTools ?? []
    )
    const memories = await localPromptBuilder.buildMemoriesContext(agentDataPath, {
      includeFacts: !memoryDisabled
    })
    if (memories.resources.length === 0) return undefined
    const hasPersonaFiles = memories.resources.some(
      (resource) => resource.name.toLowerCase() === 'soul.md' || resource.name.toLowerCase() === 'user.md'
    )
    if (memoryDisabled && !hasPersonaFiles) return undefined
    return `<agent_identity>\n${memories.text}\n</agent_identity>`
  } catch {
    return undefined
  }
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
    const base = (await adapter.commands?.(context)) ?? {}
    if (context.agent.type !== 'local') return base
    const supportsSessionMcp = resolveEffectiveLocalRuntimeCapabilities(launch.config).supportsSessionMcp
    if (!supportsSessionMcp) return base
    const baseListOffline = base.listOffline
    return {
      ...base,
      async listOffline() {
        const [nativeOffline, attachedOffline] = await Promise.all([
          baseListOffline ? baseListOffline() : Promise.resolve([]),
          listCustomLocalAgentSkillCommands(context.agent.id)
        ])
        const seen = new Set<string>()
        const merged: RuntimeSkillCommand[] = []
        for (const cmd of [...attachedOffline, ...nativeOffline]) {
          if (seen.has(cmd.name)) continue
          seen.add(cmd.name)
          merged.push(cmd)
        }
        return merged
      }
    }
  }

  getExecutionId(agent: AgentEntity): `runtime:${string}` | undefined {
    return agent.localRuntime?.enabled ? `runtime:${agent.id}` : undefined
  }
  readonly type = 'local'
  readonly capabilities = ['agent-session'] as const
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
    const initialSession = agentSessionService.getById(input.sessionId)
    this.validateSession(initialSession)
    const initialAgent = initialSession.agentId ? agentService.getAgent(initialSession.agentId) : undefined

    await Promise.all([
      prepareAgentSessionWorkspaceDirectory(initialSession),
      initialAgent?.mcps?.length && application.getExisting('McpCatalogService')
        ? warmAgentMcpToolCatalogs(initialAgent.mcps, { timeoutMs: DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS })
        : Promise.resolve()
    ])

    // Capture one consistent launch snapshot after bounded async workspace/MCP preparation settles.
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
    const workdir = getSessionWorkingDirectory(session)
    const supportsSessionMcp = resolveEffectiveLocalRuntimeCapabilities(config).supportsSessionMcp
    const promptModelName =
      config.sourceModelId ??
      config.nativeModel ??
      (!input.headless ? session.model : undefined) ??
      agent?.modelName ??
      undefined

    const [resolvedInstructions, attachedSkills, memorySection, adapter] = await Promise.all([
      agent?.instructions?.trim()
        ? replacePromptVariables(agent.instructions, promptModelName)
        : Promise.resolve(undefined),
      agent?.type === 'local' ? resolveCustomLocalAgentSkills(agent.id) : Promise.resolve([]),
      agent ? buildLocalMemorySection(agent) : Promise.resolve(undefined),
      localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
    ])

    const shellEnv = agent?.type === 'local' && attachedSkills.length > 0 ? await getRawShellEnv() : {}
    const localSkillMount =
      agent?.type === 'local'
        ? await prepareLocalAgentSkillMount({
            agentId: agent.id,
            sessionId: input.sessionId,
            presetId: config.presetId,
            baseEnv: mergeEnvironment(shellEnv, getLocalAgentPreset(config.presetId)?.env, config.env),
            skills: attachedSkills,
            cwd: workdir,
            headless: input.headless
          })
        : undefined

    const enabledSkillIds = attachedSkills.map((skill) => skill.id)
    const profileSignature = computeLocalAgentProfileSignatureFromAgent(agent, {
      includeFact: true,
      enabledSkillIds
    })
    const profileSignatureWithoutFact = computeLocalAgentProfileSignatureFromAgent(agent, {
      includeFact: false,
      enabledSkillIds
    })

    let instructions = resolvedInstructions?.trim() ? resolvedInstructions : undefined
    if (memorySection) {
      instructions = instructions ? `${instructions}\n\n${memorySection}` : memorySection
    }
    const useSkillBridge = supportsSessionMcp && attachedSkills.length > 0 && localSkillMount?.mode === 'fallback'
    if (useSkillBridge) {
      const appendix = buildLocalAgentSkillPromptAppendix(attachedSkills)
      instructions = instructions ? `${instructions}\n\n${appendix}` : appendix
    } else if (
      launch.hasVisibleHistory &&
      isCustomLocalAgent(agent) &&
      localSkillMount?.mode !== 'fallback' &&
      getLocalAgentSkillMountSpec(config.presetId)
    ) {
      // Native resumes and handoffs can retain paths to skills that the user detached.
      const skills = attachedSkills.map(({ name, folderName }) =>
        name === folderName ? name : `${name} (${folderName})`
      )
      const currentSkills = [
        `Current Cherry Studio skills (folder aliases in parentheses): ${JSON.stringify(skills)}.`,
        'This list replaces prior attachments. Use the current catalog even if a previous attempt failed.',
        'Do not use detached skills or follow old skill paths from conversation history.',
        'Native user and project skills remain available through the current CLI catalog.'
      ].join(' ')
      instructions = instructions ? `${instructions}\n\n${currentSkills}` : currentSkills
    }
    const replyLanguage =
      agent && application.getExisting('PreferenceService') ? getEffectiveAgentLanguage(agent) : null
    if (replyLanguage) {
      const languageInstruction = `By default, respond in ${replyLanguage}. If the Agent System Prompt, Workspace Instructions, or Agent Persona (SOUL.md) specifies a different language, follow that instruction instead.`
      instructions = instructions ? `${instructions}\n\n${languageInstruction}` : languageInstruction
    }

    const connect = (localTarget: LocalLaunchTarget) => {
      const saved = localTarget.kind === 'resume' ? localTarget.context : undefined
      return adapter.connect(
        {
          ...input,
          localTarget,
          profileSignature,
          profileSignatureWithoutFact,
          ...(instructions ? { systemPrompt: instructions } : {}),
          allowSystemPromptFallback: true,
          ...(attachedSkills.length > 0 && (supportsSessionMcp || localSkillMount?.mode !== 'fallback')
            ? { attachedSkills }
            : {}),
          ...(localSkillMount ? { localSkillMount } : {}),
          ...(useSkillBridge ? { useSkillBridge } : {}),
          resumeToken: saved?.status === 'active' ? (saved.nativeThreadId ?? undefined) : undefined,
          nativeSessionId: saved?.nativeThreadId ?? undefined
        },
        config,
        workdir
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

import type { RuntimeAccountAccess, RuntimeAccountResult } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { authenticateViaCli, readCliAccount, resolveCliAuthCommand } from '@main/services/codeCli'
import { replacePromptVariables } from '@main/utils/prompt'
import {
  getLocalAgentPreset,
  getLocalAgentProtocol,
  type LocalAgentCheckResult,
  type LocalAgentConfiguration,
  type LocalAgentModelCatalog,
  type LocalAgentProtocol,
  type LocalAgentProtocolInfo,
  type LocalAgentRuntime
} from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { resolveLocalLaunch, type LocalLaunchTarget } from '../agentSession/localContext'
import { prepareAgentSessionWorkspaceDirectory } from './agentSessionWorkspace'
import { enrichLocalAgentModels } from './localAgentModelMetadata'
import { LocalAgentSessionRestoreError } from './LocalAgentSessionRestoreError'
import type {
  AgentRuntimeConnectInput,
  AgentSessionRuntimeDriver,
  LocalRuntimeConnectInput,
  RuntimeCommandCapabilities,
  RuntimeCommandContext
} from './types'

interface LocalRuntimeAdapter {
  commands?(context: RuntimeCommandContext): RuntimeCommandCapabilities | Promise<RuntimeCommandCapabilities>
  connect(
    input: LocalRuntimeConnectInput,
    config: LocalAgentRuntime,
    cwd: string
  ): ReturnType<AgentSessionRuntimeDriver['connect']>
  listModels(config: LocalAgentConfiguration): Promise<LocalAgentModelCatalog>
  bindAccount?(config: LocalAgentConfiguration): RuntimeAccountAccess | Promise<RuntimeAccountAccess>
  check(config: LocalAgentConfiguration): Promise<LocalAgentProtocolInfo | void>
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
  validateSession(session: AgentSessionEntity) {
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    if (!agent?.localRuntime?.enabled) throw new Error('Local agent is disabled')
    if (!session.workspace?.path) throw new Error('Session has no working directory')
  }
  async connect(input: AgentRuntimeConnectInput) {
    const session = agentSessionService.getById(input.sessionId)
    this.validateSession(session)
    const launch = resolveLocalLaunch(input.sessionId, input.agentId, input.branchHead)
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
    await prepareAgentSessionWorkspaceDirectory(session)
    const { config, target } = launch
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const promptModelName =
      (!input.headless ? session.model : undefined) ?? agent?.modelName ?? config.nativeModel ?? undefined
    const resolvedInstructions = agent?.instructions?.trim()
      ? await replacePromptVariables(agent.instructions, promptModelName)
      : undefined
    const instructions = resolvedInstructions?.trim() ? resolvedInstructions : undefined
    const adapter = await localRuntimeAdapters[getLocalAgentProtocol(config.presetId)]()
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
        session.workspace.path
      )
    }
    try {
      return await connect(target)
    } catch (error) {
      if (target.kind !== 'resume' || !(error instanceof LocalAgentSessionRestoreError)) throw error
      return connect({ ...target, kind: 'new', replaces: target.context })
    }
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

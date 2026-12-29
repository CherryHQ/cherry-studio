import { application } from '@application'
import type { RuntimeAccountAccess } from '@cherrystudio/agent-runtime'
import {
  acpSubscriptionUsageFailure,
  readNegotiatedAcpUsage,
  type AcpForkSessionOptions,
  type AcpSubscriptionUsageReader
} from '@cherrystudio/agent-runtime-acp/v1'
import { spawnLocalAgentStdio, withStartupSignal } from '@cherrystudio/agent-runtime/stdio'
import type { CliAuthCommandSpec } from '@main/services/localRuntime'
import { mergeEnvironment } from '@main/utils/env'
import {
  getLocalPermissionChoice,
  localCliPresetById,
  usesPresetAcpLaunch,
  type LocalAgentConfiguration,
  type LocalAgentRuntime
} from '@shared/ai/localAgent'

import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from '../fork'
import { enrichLocalAgentModels } from '../localAgentModelMetadata'
import { LocalAcpForkCheckpointSchema } from '../localFork'
import type { LocalRuntimeConnectInput } from '../types'
import {
  hasCachedAcpForkUnsupported,
  hasCachedAcpLaunchBypassOnly,
  invalidateAcpCapabilities,
  invalidateAcpCapabilitiesByPreset,
  invalidateAcpCapabilitiesIfVersionChanged,
  recordAcpModelCatalog
} from './AcpCapabilityCache'
import { resolveAcpLaunch } from './acpLaunch'
import { AcpManagement, authenticateLocalAcp } from './AcpManagement'
import { ACP_LAUNCH_BYPASS_VALUE, getAcpLaunchBypassArgs } from './acpPermissionPolicy'
import { acpPreset } from './acpPresets'
import { acpCoordinatorScopeKey, acpRuntimeCoordinator } from './AcpRuntimeCoordinator'

export const commands = async () => (await import('@cherrystudio/agent-runtime-acp/v1')).acpCommandCatalog

export async function connect(input: LocalRuntimeConnectInput, config: LocalAgentRuntime, cwd: string) {
  const { AcpConnection } = await import('./AcpConnection')
  const scopeKey = acpCoordinatorScopeKey(config)
  const start = (bypass = false) => {
    const live = new AcpConnection(input.sessionId, input.agentId, config, input.localTarget, input.headless)
    return withStartupSignal(
      AbortSignal.timeout(30_000),
      () =>
        live.start(cwd, input.resumeToken, bypass, input.localPermissionMode, {
          systemPrompt: input.systemPrompt,
          additionalDirectories: input.additionalDirectories,
          onConnectionStage: input.onConnectionStage
        }),
      async () => {
        await live.close()
        input.onStartupReleased?.()
      }
    )
  }
  return acpRuntimeCoordinator.withForegroundStartup(scopeKey, async () => {
    // Skip the probe-and-restart round-trip when cached capabilities already confirm launch-only bypass.
    const startWithBypass =
      !input.headless &&
      input.localPermissionMode === 'bypassPermissions' &&
      Boolean(getAcpLaunchBypassArgs(config)) &&
      hasCachedAcpLaunchBypassOnly(config)
    const live = await start(startWithBypass)
    if (
      startWithBypass ||
      input.localPermissionMode !== 'bypassPermissions' ||
      getLocalPermissionChoice(live.localSessionInfo.launchPermission, 'bypassPermissions')?.value !==
        ACP_LAUNCH_BYPASS_VALUE
    )
      return live
    await live.close()
    return start(true)
  })
}

export async function prewarm(
  input: Pick<LocalRuntimeConnectInput, 'sessionId' | 'agentId' | 'localPermissionMode' | 'localTarget'>,
  config: LocalAgentRuntime,
  cwd: string
) {
  const { prewarmAcpConnection } = await import('./AcpConnection')
  const startWithBypass =
    input.localPermissionMode === 'bypassPermissions' &&
    Boolean(getAcpLaunchBypassArgs(config)) &&
    hasCachedAcpLaunchBypassOnly(config)
  await prewarmAcpConnection({
    sessionId: input.sessionId,
    agentId: input.agentId,
    config,
    cwd,
    launchBypass: startWithBypass,
    willResume: input.localTarget.kind === 'resume',
    permissionMode: input.localPermissionMode,
    sessionModelOverride: input.localTarget.sessionModelOverride
  })
}

export async function invalidateWarmAgent(agentId: string) {
  const { invalidateAcpWarmResources } = await import('./AcpConnection')
  await invalidateAcpWarmResources(agentId)
}

export async function closeWarmSession(sessionId: string, cwd?: string) {
  const { closeAcpWarmSession } = await import('./AcpConnection')
  await closeAcpWarmSession(sessionId, cwd)
}

export async function retryWarmWorkspaceCleanup(usageId: string): Promise<boolean> {
  const { retryAcpWarmWorkspaceCleanup } = await import('./AcpConnection')
  return retryAcpWarmWorkspaceCleanup(usageId)
}

export function invalidateAgentCapabilities(config: LocalAgentConfiguration) {
  invalidateAcpCapabilities(config)
}

export function invalidatePresetCapabilities(presetId: string) {
  invalidateAcpCapabilitiesByPreset(presetId)
}

export async function closeWarmPools() {
  const { closeAllAcpWarmResources } = await import('./AcpConnection')
  await closeAllAcpWarmResources()
}

export async function fork(
  input: RuntimeForkInput,
  config: LocalAgentConfiguration,
  context?: { readonly systemPrompt?: string; readonly additionalDirectories?: readonly string[] }
): Promise<RuntimeForkResult> {
  const checkpoint = LocalAcpForkCheckpointSchema.safeParse(input.checkpoint)
  if (!checkpoint.success) throw new AgentSessionForkError('unsupported_checkpoint')
  const isTurnBounded = Boolean(checkpoint.data.cursorId || checkpoint.data.turnForkMeta)
  if (!input.isContextHead && !isTurnBounded) throw new AgentSessionForkError('unsupported_checkpoint')
  const checkpoints = input.checkpoints.map((item) => {
    const parsed = LocalAcpForkCheckpointSchema.safeParse(item)
    if (!parsed.success) throw new AgentSessionForkError('unsupported_checkpoint')
    if (parsed.data.sessionId !== checkpoint.data.sessionId) throw new AgentSessionForkError('history_changed')
    return parsed.data
  })
  const forkOptions: AcpForkSessionOptions = {
    ...(context?.additionalDirectories?.length ? { additionalDirectories: [...context.additionalDirectories] } : {}),
    ...(context?.systemPrompt?.trim()
      ? { systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: context.systemPrompt }] } }
      : {}),
    ...(checkpoint.data.cursorId ? { cursorId: checkpoint.data.cursorId } : {}),
    ...(checkpoint.data.turnForkMeta ? { meta: checkpoint.data.turnForkMeta } : {})
  }
  const hasForkOptions = Object.keys(forkOptions).length > 0
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
  const scopeKey = acpCoordinatorScopeKey(config)
  try {
    const { tryForkLiveAcpSession } = await import('./AcpConnection')
    const liveForked = await tryForkLiveAcpSession(
      checkpoint.data.sessionId,
      input.targetCwd,
      config.presetId,
      hasForkOptions ? forkOptions : undefined,
      signal
    )
    if (!liveForked && hasCachedAcpForkUnsupported(config)) {
      throw new AgentSessionForkError('runtime_unsupported')
    }
    const forked =
      liveForked ??
      (await acpRuntimeCoordinator.withForegroundStartup(scopeKey, () =>
        withManagement(
          config,
          (access) =>
            access.forkSession(
              input.targetCwd,
              checkpoint.data.sessionId,
              hasForkOptions ? forkOptions : undefined,
              signal
            ),
          signal
        )
      ))
    if (!forked.sessionId.trim() || forked.sessionId === checkpoint.data.sessionId) {
      throw new AgentSessionForkError('history_corrupt')
    }
    return {
      resumeToken: forked.sessionId,
      checkpoints: checkpoints.map((item) =>
        LocalAcpForkCheckpointSchema.parse({
          runtime: item.runtime,
          protocol: item.protocol,
          sessionId: forked.sessionId,
          ...(item.presetId ? { presetId: item.presetId } : {})
        })
      ),
      publish: [],
      strictContextTail: !isTurnBounded
    }
  } catch (error) {
    if (input.signal.aborted) throw new AgentSessionForkError('cancelled')
    if (error instanceof AgentSessionForkError) throw error
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    const message = error instanceof Error ? error.message : String(error)
    if (code === -32601) throw new AgentSessionForkError('runtime_unsupported', message)
    if (code === -32002) throw new AgentSessionForkError('history_missing', message)
    if (code === -32602) throw new AgentSessionForkError('unsupported_checkpoint', message)
    throw new AgentSessionForkError('history_missing', message)
  }
}

export function listModels(config: LocalAgentConfiguration) {
  const cwd = application.getPath('cherry.bin')
  const scopeKey = acpCoordinatorScopeKey(config)
  return acpRuntimeCoordinator.runBackgroundProbe(scopeKey, async (signal) => {
    const rawCatalog = await withManagement(
      { ...config, nativeModel: undefined },
      (access) => access.listModels(cwd),
      AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    )
    const catalog = { ...rawCatalog, models: enrichLocalAgentModels(rawCatalog.models, config.presetId) }
    recordAcpModelCatalog(config, catalog)
    return catalog
  })
}

export async function check(config: LocalAgentConfiguration) {
  const cwd = application.getPath('cherry.bin')
  const info = await withManagement(config, (access) => access.check(cwd))
  invalidateAcpCapabilitiesIfVersionChanged(config, info.agent?.version)
  return info
}

export function resolveAcpTerminalAuth(config: LocalAgentConfiguration, methodId: string) {
  const cwd = application.getPath('cherry.bin')
  return withManagement(config, (access) => access.resolveTerminalAuth(cwd, methodId))
}

export async function logoutLocalAcp(config: LocalAgentConfiguration, signal = AbortSignal.timeout(30_000)) {
  const cwd = application.getPath('cherry.bin')
  const result = await withManagement(config, (access) => access.logout(cwd), signal)
  if (result.status === 'confirmed') {
    invalidateAcpCapabilities(config)
    return
  }
  if (result.status === 'unsupported') throw new Error('Sign-out is not supported by this agent')
  throw new Error(result.error.message)
}

export const logout = logoutLocalAcp

export async function resolveTerminalAuth(config: LocalAgentConfiguration, methodId: string) {
  const { launch, method } = await resolveAcpTerminalAuth(config, methodId)
  if (method.env && Object.keys(method.env).some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
    throw new Error('Unsupported terminal environment variable')
  }
  const preset = config.presetId ? localCliPresetById.get(config.presetId) : undefined
  const policy = config.presetId ? acpPreset(config.presetId) : undefined
  const envKeys = new Set([
    'PATH',
    ...Object.keys(mergeEnvironment(preset?.env, config.env, policy?.defaultEnv?.())),
    ...(policy?.hostBinary?.envKey ? [policy.hostBinary.envKey] : []),
    ...(preset?.windowsShell?.variable ? [preset.windowsShell.variable] : [])
  ])
  const baseEnv = Object.fromEntries(
    Object.entries(launch.env).filter(
      ([key]) => envKeys.has(key) || key.toUpperCase() === 'PATH' || key.startsWith('MISE_')
    )
  )
  return {
    executable: launch.executable,
    args: [...launch.args, ...(method.args ?? [])],
    env: method.env ? mergeEnvironment(baseEnv, method.env) : baseEnv,
    usesCherryExecutionEnv: launch.source !== 'system'
  }
}

export function resolveCliPolicy(config: LocalAgentConfiguration) {
  return acpPreset(config.presetId)
}

export async function prepareCliLogin(config: LocalAgentConfiguration, spec: CliAuthCommandSpec, signal: AbortSignal) {
  const prepareLogin = acpPreset(config.presetId)?.prepareLoginCommand
  if (!prepareLogin) return undefined
  return prepareLogin({
    ...(await resolveAcpLaunch(config, signal, 'account')),
    args: spec.args
  })
}

async function withManagement<T>(
  config: LocalAgentConfiguration,
  operation: (access: AcpManagement) => Promise<T>,
  signal = AbortSignal.timeout(30_000)
) {
  const access = new AcpManagement(config)
  try {
    return await withStartupSignal(
      signal,
      () => operation(access),
      () => access.close()
    )
  } finally {
    await access.close()
  }
}

async function readAcpSubscriptionUsage(
  config: LocalAgentConfiguration,
  cwd: string,
  reader: AcpSubscriptionUsageReader,
  signal: AbortSignal
) {
  const scopeKey = acpCoordinatorScopeKey(config)
  try {
    return await acpRuntimeCoordinator.runBackgroundProbe(
      scopeKey,
      (probeSignal) => withManagement(config, (access) => access.readSubscriptionUsage(cwd, reader), probeSignal),
      signal
    )
  } catch (error) {
    signal.throwIfAborted()
    return acpSubscriptionUsageFailure(error)
  }
}

export function bindAccount(config: LocalAgentConfiguration): RuntimeAccountAccess {
  const cwd = application.getPath('cherry.bin')
  const target = usesPresetAcpLaunch(config) ? acpPreset(config.presetId) : undefined
  const usage = target?.subscriptionUsage
  const account = target?.account
  return {
    ...(account && {
      async readAccount(signal) {
        if (account.transport === 'acp')
          return withManagement(config, (access) => access.readAccount(cwd, account.read, account.args), signal)
        const launch = await resolveAcpLaunch(config, signal, 'account')
        return account.read({ ...launch, cwd }, spawnLocalAgentStdio, signal)
      }
    }),
    async readSubscriptionUsage(signal) {
      if (config.sourceModelViaGateway) return { status: 'unsupported' }
      if (!usage || usage.transport === 'acp') {
        return readAcpSubscriptionUsage(config, cwd, usage?.read ?? readNegotiatedAcpUsage, signal)
      }
      const launch = await resolveAcpLaunch(
        config,
        signal,
        usage.transport === 'terminal' ? 'terminal-account' : 'account'
      )
      if (usage.transport === 'cli' && launch.installation?.componentId !== usage.executable)
        return readAcpSubscriptionUsage(config, cwd, readNegotiatedAcpUsage, signal)
      return usage.read(
        {
          executable: launch.executable,
          cwd,
          env: launch.env,
          args: [],
          model: config.nativeModel ?? launch.nativeModel
        },
        spawnLocalAgentStdio,
        signal
      )
    },
    authenticate: ({ methodId }, host, signal) =>
      authenticateLocalAcp(config, cwd, methodId, host.confirmBrowser, signal)
  }
}

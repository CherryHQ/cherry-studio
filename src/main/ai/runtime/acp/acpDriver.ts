import { application } from '@application'
import type { RuntimeAccountAccess } from '@cherrystudio/agent-runtime'
import {
  acpSubscriptionUsageFailure,
  readNegotiatedAcpUsage,
  type AcpSubscriptionUsageReader
} from '@cherrystudio/agent-runtime-acp/v1'
import { withStartupSignal } from '@cherrystudio/agent-runtime/stdio'
import type { CliAuthCommandSpec } from '@main/services/localRuntime'
import { mergeEnvironment } from '@main/utils/env'
import {
  getLocalPermissionChoice,
  localCliPresetById,
  usesPresetAcpLaunch,
  type LocalAgentConfiguration,
  type LocalAgentRuntime
} from '@shared/ai/localAgent'

import { spawnLocalAgentStdio } from '../stdioProcess'
import type { LocalRuntimeConnectInput } from '../types'
import { resolveAcpLaunch } from './acpLaunch'
import { AcpManagement, authenticateLocalAcp } from './AcpManagement'
import { ACP_LAUNCH_BYPASS_VALUE } from './acpPermissionPolicy'
import { acpPreset } from './acpPresets'

export const commands = async () => (await import('@cherrystudio/agent-runtime-acp/v1')).acpCommandCatalog

export async function connect(input: LocalRuntimeConnectInput, config: LocalAgentRuntime, cwd: string) {
  const { AcpConnection } = await import('./AcpConnection')
  const start = (bypass = false) => {
    const live = new AcpConnection(input.sessionId, input.agentId, config, input.localTarget, input.headless)
    return withStartupSignal(
      AbortSignal.timeout(30_000),
      () =>
        live.start(cwd, input.resumeToken, bypass, input.localPermissionMode, {
          systemPrompt: input.systemPrompt,
          additionalDirectories: input.additionalDirectories
        }),
      async () => {
        await live.close()
        input.onStartupReleased?.()
      }
    )
  }
  const live = await start()
  if (
    input.localPermissionMode !== 'bypassPermissions' ||
    getLocalPermissionChoice(live.localSessionInfo.launchPermission, 'bypassPermissions')?.value !==
      ACP_LAUNCH_BYPASS_VALUE
  )
    return live
  await live.close()
  return start(true)
}

export function listModels(config: LocalAgentConfiguration) {
  const cwd = application.getPath('cherry.bin')
  return withManagement({ ...config, nativeModel: undefined }, (access) => access.listModels(cwd))
}

export function check(config: LocalAgentConfiguration) {
  const cwd = application.getPath('cherry.bin')
  return withManagement(config, (access) => access.check(cwd))
}

export function resolveAcpTerminalAuth(config: LocalAgentConfiguration, methodId: string) {
  const cwd = application.getPath('cherry.bin')
  return withManagement(config, (access) => access.resolveTerminalAuth(cwd, methodId))
}

export async function logoutLocalAcp(config: LocalAgentConfiguration, signal = AbortSignal.timeout(30_000)) {
  const cwd = application.getPath('cherry.bin')
  const result = await withManagement(config, (access) => access.logout(cwd), signal)
  if (result.status === 'confirmed') return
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
  const access = new AcpManagement(config)
  try {
    return await withStartupSignal(
      signal,
      () => access.readSubscriptionUsage(cwd, reader),
      () => access.close()
    )
  } catch (error) {
    signal.throwIfAborted()
    return acpSubscriptionUsageFailure(error)
  } finally {
    await access.close()
  }
}

export function bindAccount(config: LocalAgentConfiguration): RuntimeAccountAccess {
  const cwd = application.getPath('cherry.bin')
  const preset = acpPreset(config.presetId)
  const usePreset = usesPresetAcpLaunch(config)
  const account = usePreset ? preset?.account : undefined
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
      const presetUsage = preset?.subscriptionUsage
      if (config.sourceModelViaGateway || presetUsage === 'unsupported') return { status: 'unsupported' }
      const usage = usePreset ? presetUsage : undefined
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

import { application } from '@application'
import { resolveCliProgram } from '@main/ai/runtime/cli/cliProgram'
import {
  getClaudeSdkFallback,
  inspectAgentInstallation,
  selectAvailableInstallation
} from '@main/ai/runtime/cli/installedCli'
import { readInstalledPackageVersion } from '@main/ai/runtime/cli/installedVersion'
import { resolveLocalRuntimeCliPolicy, resolveLocalRuntimeTerminalAuth } from '@main/ai/runtime/LocalRuntimeDriver'
import { getEnvironmentValue, mergeEnvironment } from '@main/utils/env'
import {
  LOCAL_CLI_AGENT_PRESETS,
  type LocalAgentConfiguration,
  type LocalAgentDetection,
  localCliPresetById
} from '@shared/ai/localAgent'
import type { InputFor } from '@shared/ipc/types'

export async function detectLocalAgents(): Promise<LocalAgentDetection[]> {
  const snapshots = await application
    .get('BinaryManager')
    .getToolSnapshots(
      LOCAL_CLI_AGENT_PRESETS.flatMap((preset) => [
        preset.executable,
        ...(preset.aliases ?? []),
        ...(preset.terminalCli ? [preset.terminalCli.executable] : [])
      ])
    )
  const unresolved = (command: string) => !snapshots[command] || snapshots[command].application?.status === 'unknown'
  return Promise.all(
    LOCAL_CLI_AGENT_PRESETS.map(async (preset) => {
      let inspection = await inspectAgentInstallation(preset, snapshots)
      if (inspection.unverified) {
        const { path, source } = inspection.unverified
        await application.get('LocalAgentInstallService').recheckChangedInstallation(preset.executable, path, source)
        inspection = await inspectAgentInstallation(preset, snapshots)
        if (inspection.unverified) {
          return {
            presetId: preset.id,
            source: 'none',
            unverifiedPath: path,
            unverifiedSource: source,
            verificationError: inspection.unverified.detail
          }
        }
      }
      const { available: detected, installed } = inspection
      const available = detected.source === 'none' ? (getClaudeSdkFallback(preset.executable) ?? detected) : detected
      const terminal =
        preset.terminalCli && (available.source === 'none' || available.componentId !== preset.terminalCli.executable)
          ? await selectAvailableInstallation(preset.terminalCli, snapshots)
          : available
      const commands = [preset.executable, ...(preset.aliases ?? [])]
      const uncertain =
        commands.some((name) => snapshots[name]?.application?.status === 'unknown') ||
        (installed.source === 'none' && commands.some((name) => !snapshots[name])) ||
        (preset.terminalCli?.requiredForChat && terminal.source === 'none' && unresolved(preset.terminalCli.executable))
      return {
        presetId: preset.id,
        source: available.source,
        ...(uncertain && { uncertain: true as const }),
        path: available.source === 'none' ? undefined : available.path,
        ...(available.source === 'none' && installed.source !== 'none' ? { incompatiblePath: installed.path } : {}),
        missingChatExecutable:
          preset.terminalCli?.requiredForChat && terminal.source === 'none' && available.source !== 'none'
            ? preset.terminalCli.executable
            : undefined,
        terminalPath: preset.terminalArgs && terminal.source !== 'none' ? terminal.path : undefined,
        version:
          available.source === 'bundled'
            ? available.version
            : installed.source === 'none'
              ? undefined
              : 'version' in installed
                ? installed.version
                : await readInstalledPackageVersion(installed.path)
      }
    })
  )
}

export async function resolveLocalAgentCli(config: LocalAgentConfiguration, signal?: AbortSignal, bindModel = false) {
  const policy = await resolveLocalRuntimeCliPolicy(config)
  const { executable, source, env, modelBinding } = await resolveCliProgram(config, 'cli', signal, policy, {
    bindModel
  })
  return { executable, source, env, ...(modelBinding && { modelBinding }) }
}

export async function openLocalAgentTerminal(config: InputFor<'ai.local_agents.open_terminal'>) {
  let cliOptionArgs: readonly string[] | undefined
  if (config.login) {
    switch (config.login.kind) {
      case 'terminal-method': {
        const resolved = await resolveLocalRuntimeTerminalAuth(config, config.login.methodId)
        return application.get('CodeCliService').openTerminal({
          ...resolved,
          directory: config.directory,
          terminal: config.terminal
        })
      }
      case 'cli-option': {
        const preset = config.presetId ? localCliPresetById.get(config.presetId) : undefined
        const { optionId } = config.login
        const option = preset?.cliLogin?.find((entry) => entry.kind === 'terminal' && entry.id === optionId)
        if (!option) throw new Error('This agent does not support the requested terminal login option')
        cliOptionArgs = option.args
        break
      }
      case 'provider':
      case 'default':
        break
      default: {
        const exhaustive: never = config.login
        throw new Error(`Unsupported login mode: ${String(exhaustive)}`)
      }
    }
  }
  const preset = config.presetId ? localCliPresetById.get(config.presetId) : undefined
  if (!preset || (!config.login && !preset.terminalArgs))
    throw new Error('This agent does not have a supported interactive CLI')
  let args = cliOptionArgs ?? (config.login ? preset.loginArgs : preset.terminalArgs)
  if (!args) throw new Error('This agent does not have a supported terminal login command')
  if (config.login?.kind === 'provider') {
    if (!preset.providerLogin) throw new Error('This login method does not accept a provider')
    args = [...args, config.login.provider]
  } else if (config.login?.kind === 'default' && preset.providerLogin) {
    throw new Error('Pi login requires a provider')
  }
  const [policy, launch] = await Promise.all([
    resolveLocalRuntimeCliPolicy(config),
    resolveLocalAgentCli(config, undefined, !config.login)
  ])
  const binding = launch.modelBinding
  const envKeys = new Set([
    'PATH',
    ...Object.keys(mergeEnvironment(preset.env, config.env, binding?.env)),
    ...(policy?.hostBinary?.envKey ? [policy.hostBinary.envKey] : [])
  ])
  const env = Object.fromEntries(
    Object.entries(launch.env).filter(
      ([key]) => envKeys.has(key) || key.toUpperCase() === 'PATH' || key.startsWith('MISE_')
    )
  )
  // Cherry bundles a fixed Claude binary without UI updates, so suppress self-updater banners unless overridden.
  if (
    launch.source === 'bundled' &&
    preset.executable === 'claude' &&
    getEnvironmentValue(env, 'DISABLE_AUTOUPDATER') === undefined
  ) {
    env.DISABLE_AUTOUPDATER = '1'
  }
  try {
    const result = await application.get('CodeCliService').openTerminal({
      executable: launch.executable,
      args: [...(binding?.args ?? []), ...args],
      env,
      usesCherryExecutionEnv: launch.source !== 'system',
      directory: config.directory,
      terminal: config.terminal
    })
    // Cherry cannot see the terminal exit, so its binding lives until Cherry stops.
    if (binding && result.success) application.get('LocalAgentOverlayService').retainUntilStop(binding)
    else await binding?.dispose()
    return result
  } catch (error) {
    await binding?.dispose()
    throw error
  }
}

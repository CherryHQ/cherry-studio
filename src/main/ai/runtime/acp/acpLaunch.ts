import { application } from '@application'
import { acpGatewayPath } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpLaunch, AcpModelSelection, AcpModelSelectionContext } from '@cherrystudio/agent-runtime-acp/profile'
import type { AgentPermissionMode } from '@cherrystudio/agent-runtime/cli'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { getLocalAgentPreset, type LocalAgentConfiguration } from '@shared/ai/localAgent'

import { resolveCliProgram } from '../cli/cliProgram'
import { resolveGatewayModel } from '../cli/launchBinding'
import type { LocalAgentSkillMountResult } from '../localAgentSkillMount'
import { getAcpLaunchBypassArgs } from './acpPermissionPolicy'
import { acpPreset, type AcpChatGateway } from './acpPresets'

const logger = loggerService.withContext('acpLaunch')

export function resolveAcpLaunch(
  config: LocalAgentConfiguration,
  signal?: AbortSignal,
  purpose: 'chat' | 'session' | 'models' | 'account' | 'terminal-account' = 'chat',
  options?: { sessionId?: string; bindModel?: boolean; skillMount?: LocalAgentSkillMountResult }
) {
  return resolveCliProgram(config, purpose, signal, acpPreset(config.presetId), options)
}

export function resolveAcpModelLaunch(config: LocalAgentConfiguration, signal?: AbortSignal) {
  return resolveAcpLaunch(config, signal, 'models')
}

export async function prepareAcpChatLaunch(
  config: LocalAgentConfiguration,
  sessionId: string,
  signal: AbortSignal,
  bypass = false,
  permissionMode?: AgentPermissionMode,
  sessionModelOverride?: boolean,
  skillMount?: LocalAgentSkillMountResult
) {
  const preset = acpPreset(config.presetId)
  const bypassArgs = bypass && getAcpLaunchBypassArgs(config)
  const endpoint = getLocalAgentPreset(config.presetId)?.gatewayModelEndpoint
  const agentEndpoint = config.sourceModelViaGateway && config.sourceModelId && endpoint
  const presetManagedGateway = Boolean(
    config.sourceModelViaGateway && config.sourceModelId && preset?.supportsManagedGateway
  )
  const { modelBinding, skillOverlayLease, skillMountFallback, ...launch } = await resolveAcpLaunch(
    bypassArgs ? { ...config, args: [...bypassArgs] } : config,
    signal,
    'session',
    { sessionId, bindModel: !agentEndpoint && !presetManagedGateway, skillMount }
  )
  if (agentEndpoint && config.sourceModelId) {
    if (!preset?.applyGatewayModel || config.executableOverride) {
      await skillOverlayLease?.dispose()
      throw new Error(t('code_cli.model.unsupported'))
    }
    const { model, address } = resolveGatewayModel(config.sourceModelId)
    const lease = await application.get('ApiGatewayService').createScopedCredential({
      paths: [acpGatewayPath(endpoint)],
      model: address,
      agentSessionId: sessionId
    })
    try {
      signal.throwIfAborted()
      const configured = await preset.applyGatewayModel(launch, {
        baseUrl: lease.baseUrl,
        apiKey: lease.apiKey,
        model: address
      })
      const gateway: AcpChatGateway = {
        async dispose() {
          lease.dispose()
          await Promise.allSettled([
            configured
              ?.dispose()
              .catch((error: unknown) => logger.warn('Failed to remove ACP gateway configuration', { error })),
            skillOverlayLease?.dispose()
          ])
        }
      }
      return { launch, gateway, contextWindow: model.contextWindow, skillMountFallback }
    } catch (error) {
      lease.dispose()
      await skillOverlayLease?.dispose()
      throw error
    }
  }
  const prepared = await Promise.resolve(
    preset?.prepareChat?.(config, launch, sessionId, permissionMode, sessionModelOverride)
  ).catch(async (error) => {
    await Promise.allSettled([modelBinding?.dispose(), skillOverlayLease?.dispose()])
    throw error
  })
  const leases = [prepared?.gateway, modelBinding, skillOverlayLease].filter((lease) => lease !== undefined)
  const gateway: AcpChatGateway | undefined = leases.length
    ? {
        dispose: async () => {
          await Promise.all(leases.map((lease) => lease.dispose()))
        },
        modelSwitch: prepared?.gateway?.modelSwitch
      }
    : undefined
  return {
    launch,
    gateway,
    contextWindow: prepared?.gateway?.contextWindow ?? modelBinding?.contextWindow,
    mode: prepared?.mode,
    skillMountFallback
  }
}

export function acpModelSelection(
  config: LocalAgentConfiguration,
  launch: AcpLaunch,
  context?: AcpModelSelectionContext
): AcpModelSelection {
  return (
    acpPreset(config.presetId)?.selectModel?.(config.nativeModel, launch, context) ?? {
      model: config.nativeModel ?? launch.nativeModel
    }
  )
}

/** Resolves a config-file default against the IDs advertised by the ACP session. */
export function resolveConfiguredAcpModel(presetId: string | undefined, model: string, available: string[]): string {
  if (available.includes(model)) return model
  const candidate = acpPreset(presetId)?.catalogId?.(model, available)
  return candidate && available.includes(candidate) ? candidate : model
}

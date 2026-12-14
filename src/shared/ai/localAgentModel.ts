import { dshCli, dshModelAddress } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import { qwenCli, qwenModelId } from '@cherrystudio/agent-runtime-qwen-acp/cli'
import type { CliLaunchBinding, CliModelConfig, CliModelSupport } from '@cherrystudio/agent-runtime/cli'
import type { CliConfigTarget, ModelConfiguredCli } from '@shared/cliConfig'
import { formatGatewayModelId } from '@shared/utils/apiGateway'

import { getLocalAgentPreset, getLocalAgentPresetByCliTool, LOCAL_AGENT_PRESETS } from './localAgent'

type LocalAgentModelConfigEntry = CliModelConfig<CliConfigTarget> & { tool: ModelConfiguredCli }

/** Native defaults shared by the interactive CLI and its protocol adapter, derived from preset descriptors. */
export const LOCAL_AGENT_MODEL_CONFIG: Readonly<Record<string, LocalAgentModelConfigEntry>> = Object.freeze(
  Object.fromEntries(
    LOCAL_AGENT_PRESETS.flatMap((preset) => {
      if (!preset.modelConfig?.tool) return []
      return [
        [
          preset.id,
          {
            ...preset.modelConfig,
            target: preset.modelConfig.target as CliConfigTarget,
            tool: preset.modelConfig.tool as ModelConfiguredCli
          }
        ]
      ]
    })
  )
)

export function getLocalAgentModelStorage(presetId: string | undefined) {
  const preset = getLocalAgentPreset(presetId)
  const file = preset && LOCAL_AGENT_MODEL_CONFIG[preset.id]
  if (preset && file) {
    return {
      type: 'cli',
      ...file,
      nativeSelection: preset.protocol === 'acp' ? 'agent' : file.nativeSelection
    } as const
  }
  return preset?.protocol === 'cursor' || preset?.protocol === 'acp' || presetId === undefined
    ? ({ type: 'agent', gatewayModelEndpoint: preset?.gatewayModelEndpoint } as const)
    : undefined
}

/**
 * How Main hands a Cherry model and its launch-scoped credential to a preset's process.
 * `variable` is the CLI's documented override: the generated config (`config-content`) or the
 * redirected home (`overlay-home`). Presets missing here offer no Cherry models.
 */
export type LocalAgentLaunchBinding = CliLaunchBinding

export function getLocalAgentLaunchBinding(presetId: string | undefined): LocalAgentLaunchBinding | undefined {
  const preset = getLocalAgentPreset(presetId)
  return preset && 'launchBinding' in preset ? preset.launchBinding : undefined
}

export function getLocalAgentModelSupport(idOrCliTool: string): CliModelSupport | undefined {
  const preset = getLocalAgentPresetByCliTool(idOrCliTool)
  return preset && 'modelSupport' in preset ? preset.modelSupport : undefined
}

export function formatLocalAgentGatewayModelAlias(
  presetId: string | undefined,
  providerId: string,
  modelId: string
): string | undefined {
  if (presetId !== qwenCli.id || providerId.includes(':')) return undefined
  return qwenModelId(formatGatewayModelId(providerId, modelId))
}

export function extractLocalAgentGatewayModelAddress(
  presetId: string | undefined,
  modelId: string,
  route: string
): string | undefined {
  return presetId === dshCli.id ? dshModelAddress(modelId, route) : undefined
}

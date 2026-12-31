import type { LocalLaunchTarget } from '@main/ai/agentSession/localContext'
import { getLocalAgentModelSelection, type LocalAgentConfiguration } from '@shared/ai/localAgent'

export function localLaunch(
  config: LocalAgentConfiguration & { runtimeId?: string; runtimeName?: string },
  providerId = 'test-provider',
  options?: { sessionModelOverride?: boolean; runtimeId?: string }
) {
  const runtimeId =
    options?.runtimeId ?? config.runtimeId ?? (config.presetId ? `preset:${config.presetId}` : 'test-runtime')
  return {
    config: { ...config, runtimeId, providerId },
    target: {
      kind: 'new',
      providerId,
      ...(options?.sessionModelOverride ? { sessionModelOverride: true } : {}),
      env: config.env,
      encryptedEnv: null,
      model: getLocalAgentModelSelection(config)
    } satisfies LocalLaunchTarget
  }
}

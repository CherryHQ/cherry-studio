import type { LocalChatModelFit } from '@shared/data/presets/localModel'

import type { ChatModelRuntime } from '../../catalog/types'

export interface ChatModelHost {
  availableBytes: number
  totalBytes: number
  cpu: string
  backend: 'metal' | 'cpu' | 'cuda' | 'vulkan'
  engineVersion: string
}

/** Metal estimates cover a single unified memory pool. Other backends need their own measurements. */
export function chatModelMemoryFit(runtime: ChatModelRuntime, host: ChatModelHost): LocalChatModelFit {
  const memory = runtime.memoryBytes
  if (host.backend !== 'metal' || !memory || !(host.availableBytes > 0)) return 'unverified'
  if (memory.minContext >= host.availableBytes) return 'not_recommended'
  const trial = runtime.agentTrial
  if (
    !trial ||
    trial.cpu !== host.cpu ||
    trial.memoryBytes !== host.totalBytes ||
    trial.engineVersion !== host.engineVersion ||
    trial.backend !== host.backend ||
    memory.maxContext >= host.availableBytes
  )
    return 'unverified'

  const responsive =
    trial.medianFirstTokenMs !== undefined &&
    trial.medianFirstTokenMs <= 5000 &&
    trial.medianTokensPerSecond !== undefined &&
    trial.medianTokensPerSecond >= 10
  return responsive && memory.maxContext <= host.availableBytes * 0.8 ? 'recommended' : 'runnable'
}

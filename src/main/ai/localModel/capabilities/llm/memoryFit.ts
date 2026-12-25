import type { LocalChatModelFit } from '@shared/data/presets/localModel'

import type { ChatModelRuntime } from '../../runtime/modelRuntime'

export interface ChatModelHost {
  totalBytes: number
  cpu: string
  backend: 'metal' | 'cpu' | 'cuda' | 'vulkan'
  /** Dedicated VRAM is an independent pool. Shared GPU memory is already in totalBytes. */
  gpuMemory?: { kind: 'shared' } | { kind: 'dedicated'; freeBytes?: number; totalBytes?: number }
  engineVersion: string
}

const RUNTIME_ALLOWANCE_BYTES = 2 * 1024 ** 3
const RECOMMENDED_MEMORY_FRACTION = 0.8

export function chatModelMemoryFit(
  runtime: ChatModelRuntime | undefined,
  host: ChatModelHost,
  weightBytes = 0
): LocalChatModelFit {
  if (!Number.isFinite(host.totalBytes) || host.totalBytes <= 0) return 'unverified'
  const { gpuMemory } = host
  const sharedPool = host.backend === 'cpu' || host.backend === 'metal' || gpuMemory?.kind === 'shared'
  const gpuBytes = sharedPool ? 0 : gpuMemory?.totalBytes
  if (gpuBytes !== undefined && weightBytes >= host.totalBytes + gpuBytes) return 'not_recommended'

  const memory = host.backend === 'metal' ? runtime?.memoryBytes : undefined
  if (memory && memory.minContext >= host.totalBytes) return 'not_recommended'
  const trial = runtime?.agentTrial
  if (
    memory &&
    trial &&
    trial.cpu === host.cpu &&
    trial.memoryBytes === host.totalBytes &&
    trial.engineVersion === host.engineVersion &&
    trial.backend === host.backend
  ) {
    if (memory.maxContext >= host.totalBytes) return 'unverified'
    const responsive =
      trial.medianFirstTokenMs !== undefined &&
      trial.medianFirstTokenMs <= 5000 &&
      trial.medianTokensPerSecond !== undefined &&
      trial.medianTokensPerSecond >= 10
    return responsive && memory.maxContext <= host.totalBytes * RECOMMENDED_MEMORY_FRACTION ? 'recommended' : 'runnable'
  }

  if (!memory && !(weightBytes > 0)) return 'unverified'
  // Allow for context and working buffers when the catalog has no backend-specific estimate.
  const estimatedBytes = memory?.maxContext ?? weightBytes + Math.max(RUNTIME_ALLOWANCE_BYTES, weightBytes / 2)
  if (sharedPool) {
    if (estimatedBytes > host.totalBytes) return 'unverified'
    return host.backend !== 'cpu' && estimatedBytes <= host.totalBytes * RECOMMENDED_MEMORY_FRACTION
      ? 'recommended'
      : 'runnable'
  }
  if (gpuBytes === undefined || host.totalBytes < RUNTIME_ALLOWANCE_BYTES) return 'unverified'
  if (estimatedBytes <= gpuBytes * RECOMMENDED_MEMORY_FRACTION) return 'recommended'
  return estimatedBytes <= host.totalBytes - RUNTIME_ALLOWANCE_BYTES + gpuBytes ? 'runnable' : 'unverified'
}

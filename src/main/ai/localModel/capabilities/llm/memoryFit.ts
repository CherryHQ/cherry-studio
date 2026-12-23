import type { LocalChatModelFit } from '@shared/data/presets/localModel'

import type { ChatModelRuntime } from '../../runtime/modelRuntime'

export interface ChatModelHost {
  availableBytes: number
  totalBytes: number
  cpu: string
  backend: 'metal' | 'cpu' | 'cuda' | 'vulkan'
  /** Dedicated VRAM is an independent pool. Shared GPU memory is already in availableBytes. */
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
  if (!Number.isFinite(host.availableBytes) || host.availableBytes <= 0) return 'unverified'
  const sharedPool = host.backend === 'cpu' || host.backend === 'metal' || host.gpuMemory?.kind === 'shared'
  const dedicated = !sharedPool && host.gpuMemory?.kind === 'dedicated' ? host.gpuMemory : undefined
  const gpuUpperBound = sharedPool ? 0 : (dedicated?.freeBytes ?? dedicated?.totalBytes)
  if (gpuUpperBound !== undefined && weightBytes >= host.availableBytes + gpuUpperBound) return 'not_recommended'

  const memory = host.backend === 'metal' ? runtime?.memoryBytes : undefined
  if (memory && memory.minContext >= host.availableBytes) return 'not_recommended'
  const trial = runtime?.agentTrial
  if (
    memory &&
    trial &&
    trial.cpu === host.cpu &&
    trial.memoryBytes === host.totalBytes &&
    trial.engineVersion === host.engineVersion &&
    trial.backend === host.backend
  ) {
    if (memory.maxContext >= host.availableBytes) return 'unverified'
    const responsive =
      trial.medianFirstTokenMs !== undefined &&
      trial.medianFirstTokenMs <= 5000 &&
      trial.medianTokensPerSecond !== undefined &&
      trial.medianTokensPerSecond >= 10
    return responsive && memory.maxContext <= host.availableBytes * RECOMMENDED_MEMORY_FRACTION
      ? 'recommended'
      : 'runnable'
  }

  if (!memory && !(weightBytes > 0)) return 'unverified'
  // Allow for context and working buffers when the catalog has no backend-specific estimate.
  const estimatedBytes = memory?.maxContext ?? weightBytes + Math.max(RUNTIME_ALLOWANCE_BYTES, weightBytes / 2)
  if (sharedPool) {
    if (estimatedBytes > host.availableBytes) return 'unverified'
    return host.backend !== 'cpu' && estimatedBytes <= host.availableBytes * RECOMMENDED_MEMORY_FRACTION
      ? 'recommended'
      : 'runnable'
  }
  if (dedicated?.freeBytes === undefined || host.availableBytes < RUNTIME_ALLOWANCE_BYTES) return 'unverified'
  if (estimatedBytes <= dedicated.freeBytes * RECOMMENDED_MEMORY_FRACTION) return 'recommended'
  return estimatedBytes <= host.availableBytes - RUNTIME_ALLOWANCE_BYTES + dedicated.freeBytes
    ? 'runnable'
    : 'unverified'
}

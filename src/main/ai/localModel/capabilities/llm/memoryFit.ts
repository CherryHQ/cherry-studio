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

export function assessChatMemory(
  runtime: ChatModelRuntime | undefined,
  host: ChatModelHost,
  weightBytes = 0,
  contextSize = runtime?.maxContextSize ?? 32768,
  placement?: 'gpu' | 'split'
): { fit: LocalChatModelFit; bytes?: number; pressure?: boolean } {
  if (!Number.isFinite(host.totalBytes) || host.totalBytes <= 0) return { fit: 'unverified' }
  const { gpuMemory } = host
  const shared = host.backend === 'cpu' || host.backend === 'metal' || gpuMemory?.kind === 'shared'
  const dedicated = !shared && gpuMemory?.kind === 'dedicated' ? gpuMemory : undefined
  const gpuBytes = shared ? 0 : dedicated?.totalBytes
  if (gpuBytes !== undefined && weightBytes >= host.totalBytes + gpuBytes) return { fit: 'not_recommended' }
  const memory = runtime?.memoryBytes?.backend === host.backend ? runtime.memoryBytes : undefined
  if (!memory && !weightBytes) return { fit: 'unverified' }
  if (shared && memory && memory.minContext >= host.totalBytes) return { fit: 'not_recommended' }

  // Interpolate measured budgets from 8k to the default window. Otherwise use the
  // previous 32k allowance as a baseline and scale its context-dependent portion.
  const baseline = Math.max(RUNTIME_ALLOWANCE_BYTES, weightBytes / 2)
  const bytes = Math.ceil(
    memory && runtime && runtime.maxContextSize > 8192
      ? memory.minContext +
          ((memory.maxContext - memory.minContext) * Math.max(0, contextSize - 8192)) / (runtime.maxContextSize - 8192)
      : weightBytes + baseline * (0.5 + (0.5 * contextSize) / 32768)
  )
  const pressure = dedicated?.freeBytes === undefined ? undefined : bytes > dedicated.freeBytes
  if (gpuBytes === undefined || (!shared && host.totalBytes < RUNTIME_ALLOWANCE_BYTES))
    return { fit: 'unverified', bytes, pressure }
  const budget = shared
    ? host.totalBytes
    : gpuBytes + (placement === 'gpu' ? 0 : host.totalBytes - RUNTIME_ALLOWANCE_BYTES)
  if (bytes >= budget || placement === 'split') return { fit: 'unverified', bytes, pressure }
  const trial = runtime?.agentTrial
  const verified =
    memory &&
    trial &&
    runtime.maxContextSize === contextSize &&
    trial.cpu === host.cpu &&
    trial.memoryBytes === host.totalBytes &&
    trial.engineVersion === host.engineVersion &&
    trial.backend === host.backend &&
    trial.medianFirstTokenMs !== undefined &&
    trial.medianFirstTokenMs <= 5000 &&
    trial.medianTokensPerSecond !== undefined &&
    trial.medianTokensPerSecond >= 10
  return {
    fit: verified && bytes <= budget * RECOMMENDED_MEMORY_FRACTION ? 'recommended' : 'runnable',
    bytes,
    pressure
  }
}

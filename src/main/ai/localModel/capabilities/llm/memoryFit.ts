import { type LocalMemoryMode, MIN_RECOMMENDED_AGENT_CONTEXT } from '@shared/data/presets/localLlm'
import type { LocalChatModelFit } from '@shared/data/presets/localModel'

import type { GpuMemory } from '../../acquisition/gpuHardware'
import type { ChatModelRuntime } from '../../runtime/modelRuntime'

export interface ChatModelHost {
  totalBytes: number
  availableBytes?: number
  cpu: string
  backend: 'metal' | 'cpu' | 'cuda' | 'vulkan'
  gpuMemory?: GpuMemory
  engineVersion: string
}

export interface ChatMemoryPlan {
  fit: LocalChatModelFit
  bytes?: number
  pressure?: boolean
  budgetBytes?: number
  gpuBudgetBytes?: number
  suggestedContextSize?: number
  contextSize: number
  slots: number
}

const KIB = 1024
const MIN_CONTEXT = 8192

// Cache sizes per token include both keys and values. Keep a conservative estimate for unknown architectures.
function cacheBytesPerToken(modelId: string) {
  if (/^qwen3-5-(?:4|9)b$/.test(modelId)) return 32 * KIB
  if (modelId === 'qwen3-6-35b-a3b') return 20 * KIB
  if (modelId === 'qwen3-4b-instruct-2507') return 144 * KIB
  if (modelId === 'qwen3-5-0-8b') return 24 * KIB
  return 64 * KIB
}

export function chatMemoryBudget(host: ChatModelHost, mode: LocalMemoryMode) {
  const shared = host.backend === 'cpu' || host.backend === 'metal' || host.gpuMemory?.kind === 'shared'
  const dedicated = !shared && host.gpuMemory?.kind === 'dedicated' ? host.gpuMemory : undefined
  const capacity = shared ? host.totalBytes : dedicated?.totalBytes
  const free = shared ? host.availableBytes : dedicated?.freeBytes
  if (!capacity || capacity < 0 || !Number.isFinite(capacity)) return {}
  const performance = mode === 'performance'
  const ceiling = capacity * (performance ? (shared ? 0.7 : 0.8) : 0.5)
  const limit = host.backend !== 'cpu' && host.gpuMemory?.kind === 'shared' ? host.gpuMemory.limitBytes : undefined
  const maximum = Math.min(ceiling, limit ?? Infinity)
  if (free === undefined || !Number.isFinite(free) || free < 0) return { maximum }
  return { maximum, budgetBytes: Math.floor(Math.min(maximum, free * (performance ? 0.9 : 0.75))) }
}

/** The release size includes projectors and any additional shards. llama-server allocates a context per slot. */
export function planChatMemory(
  runtime: ChatModelRuntime | undefined,
  host: ChatModelHost,
  weightBytes = 0,
  {
    modelId = '',
    contextSize = runtime?.maxContextSize ?? 32768,
    mode = 'balanced',
    parallel = false,
    allowPartialOffload = false,
    placement
  }: {
    modelId?: string
    contextSize?: number
    mode?: LocalMemoryMode
    parallel?: boolean
    allowPartialOffload?: boolean
    placement?: 'gpu' | 'split'
  } = {}
): ChatMemoryPlan {
  const { budgetBytes, maximum } = chatMemoryBudget(host, mode)
  const plan: ChatMemoryPlan = { fit: 'unverified', contextSize, slots: 1, budgetBytes }
  const memory = runtime?.memoryBytes?.backend === host.backend ? runtime.memoryBytes : undefined
  if (!memory && !(weightBytes > 0)) return plan
  const estimate = (tokens: number, slots: number) => {
    if (memory && slots === 1) {
      if (tokens === runtime?.maxContextSize) return memory.maxContext
      if (tokens === MIN_CONTEXT) return memory.minContext
    }
    return Math.ceil(weightBytes * 1.12 + tokens * slots * cacheBytesPerToken(modelId))
  }
  const bytes = estimate(contextSize, 1)
  plan.bytes = bytes
  if (host.backend !== 'cpu' && host.gpuMemory?.kind === 'dedicated' && host.gpuMemory.freeBytes !== undefined)
    plan.pressure = bytes > host.gpuMemory.freeBytes
  if (maximum === undefined) return plan
  const available = budgetBytes ?? maximum
  if (bytes > available) {
    // A shared GPU already spends host RAM. Only independent pools can cover a spill.
    if (
      allowPartialOffload &&
      (host.backend === 'cuda' || host.backend === 'vulkan') &&
      host.gpuMemory?.kind === 'dedicated' &&
      budgetBytes !== undefined &&
      budgetBytes > 0
    ) {
      const ram = chatMemoryBudget({ ...host, backend: 'cpu' }, mode).budgetBytes
      if (ram !== undefined && bytes <= budgetBytes + ram) {
        return { ...plan, gpuBudgetBytes: budgetBytes, budgetBytes: budgetBytes + ram, fit: 'runnable' }
      }
    }
    const smaller =
      weightBytes > 0
        ? [32768, 16384, MIN_CONTEXT, 4096].find((size) => size < contextSize && estimate(size, 1) <= available)
        : undefined
    return { ...plan, fit: 'not_recommended', suggestedContextSize: smaller }
  }
  if (budgetBytes === undefined || placement === 'split') return plan
  if (parallel && host.backend !== 'cpu') {
    const slots = [4, 2].find(
      (count) => contextSize * count <= 2 ** 31 - 1 && estimate(contextSize, count) <= budgetBytes
    )
    if (slots) {
      plan.slots = slots
      plan.bytes = estimate(contextSize, slots)
    }
  }
  const trial = runtime?.agentTrial
  const matched =
    trial &&
    trial.cpu === host.cpu &&
    trial.memoryBytes === host.totalBytes &&
    trial.engineVersion === host.engineVersion &&
    trial.backend === host.backend &&
    contextSize === runtime.maxContextSize
  const responsive =
    matched && (trial.medianFirstTokenMs ?? Infinity) <= 5000 && (trial.medianTokensPerSecond ?? 0) >= 10
  plan.fit =
    host.backend === 'cpu' || contextSize < MIN_RECOMMENDED_AGENT_CONTEXT || (matched && !responsive)
      ? 'runnable'
      : 'recommended'
  return plan
}

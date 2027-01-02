import os from 'node:os'

import type { LocalChatSettings } from '@shared/data/presets/localLlm'

import { readGpu, readMetalWorkingSetBytes } from '../../acquisition/gpuHardware'
import { detectLlamaAcceleration } from '../../acquisition/llamaAcceleration'
import { getSharedArtifact } from '../../acquisition/runtimeArtifacts'
import type { ChatBundle } from '../../installation/modelBundles'
import { resolveChatPlan } from '../../runtime/executionPlan'
import { requiredArtifacts } from '../../runtime/modelRuntime'
import { type ChatModelHost, planChatMemory } from './memoryFit'

type Host = Omit<ChatModelHost, 'engineVersion'>

/** Refresh the free memory counters on each catalog refresh and before a cold load. */
export async function probeChatHost(): Promise<Host & { gpu: Awaited<ReturnType<typeof readGpu>> }> {
  const preferred = await detectLlamaAcceleration()
  const metal = process.platform === 'darwin'
  const gpu = await readGpu(preferred)
  const gpuMemory = metal ? { kind: 'shared' as const, limitBytes: await readMetalWorkingSetBytes() } : gpu?.memory
  return {
    gpu,
    gpuMemory,
    totalBytes: os.totalmem(),
    availableBytes: process.availableMemory(),
    cpu: os.cpus()[0]?.model ?? '',
    backend: metal ? 'metal' : (preferred ?? 'cpu')
  }
}

export function planChatRuntime(bundle: ChatBundle, host: Host, settings: LocalChatSettings) {
  const { engine, config } = bundle.runtime
  const { target, runtime } = resolveChatPlan(bundle, settings)
  const fixed = engine === 'mlx' || engine === 'ryzen-hybrid-bridge'
  const mode = fixed && settings.memoryMode === 'cpu' ? 'balanced' : (settings.memoryMode ?? 'balanced')
  let backend = target.backend === 'auto' ? host.backend : target.backend
  // Never budget a different adapter from the selected device's counters.
  const gpuMemory = backend === host.backend ? host.gpuMemory : undefined
  const artifact = requiredArtifacts(bundle.runtime)[0]
  const engineVersion = artifact
    ? getSharedArtifact(artifact).version
    : 'runtime' in bundle.release
      ? bundle.release.runtime.version
      : ''
  const weightBytes = bundle.release.files.reduce((sum, file) => sum + file.sizeBytes, 0)
  const options = {
    modelId: bundle.release.modelId,
    contextSize: runtime.maxContextSize,
    mode,
    parallel: engine === 'llama-server',
    allowPartialOffload: engine === 'llama-server',
    placement: target.placement
  }
  let memory = planChatMemory(config, { ...host, backend, engineVersion, gpuMemory }, weightBytes, options)
  // Some drivers report only total VRAM. A measured zero still means the GPU is full.
  if (target.backend === 'auto' && (backend === 'cuda' || backend === 'vulkan') && memory.budgetBytes === undefined) {
    backend = 'cpu'
    memory = planChatMemory(config, { ...host, backend, engineVersion, gpuMemory: undefined }, weightBytes, options)
  }
  const fitTargetMiB =
    gpuMemory?.kind === 'dedicated' && gpuMemory.freeBytes !== undefined && memory.gpuBudgetBytes !== undefined
      ? Math.ceil((gpuMemory.freeBytes - memory.gpuBudgetBytes) / 1024 ** 2)
      : undefined
  return { ...memory, backend, mode, fitTargetMiB }
}

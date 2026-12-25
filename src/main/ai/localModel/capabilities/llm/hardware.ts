import os from 'node:os'

import type { LocalChatSettings } from '@shared/data/presets/localLlm'

import { detectLlamaAcceleration, readGpu, readMetalWorkingSetBytes } from '../../acquisition/llamaAcceleration'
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

export function planChatRuntime(bundle: ChatBundle, host: Host, settings: LocalChatSettings, profile: string | null) {
  const { engine, config } = bundle.runtime
  const { target, runtime } = resolveChatPlan(bundle, settings, profile)
  const fixed = engine === 'mlx' || engine === 'ryzen-hybrid-bridge'
  const mode = fixed && settings.memoryMode === 'cpu' ? 'balanced' : (settings.memoryMode ?? 'balanced')
  const backend = target.backend === 'auto' ? host.backend : target.backend
  // Never budget a different adapter from the selected device's counters.
  const gpuMemory = backend === host.backend ? host.gpuMemory : undefined
  const artifact = requiredArtifacts(bundle.runtime)[0]
  const engineVersion = artifact
    ? getSharedArtifact(artifact).version
    : 'runtime' in bundle.release
      ? bundle.release.runtime.version
      : ''
  const weightBytes = bundle.release.files.reduce((sum, file) => sum + file.sizeBytes, 0)
  const memory = planChatMemory(config, { ...host, backend, engineVersion, gpuMemory }, weightBytes, {
    modelId: bundle.release.modelId,
    contextSize: runtime.maxContextSize,
    mode,
    parallel: engine === 'llama-server',
    placement: target.placement
  })
  return { ...memory, backend, mode }
}

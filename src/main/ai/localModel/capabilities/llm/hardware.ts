import os from 'node:os'

import type { LocalChatSettings } from '@shared/data/presets/localLlm'

import {
  availableLlamaAccelerators,
  detectLlamaAcceleration,
  readLlamaGpuMemory,
  readMetalWorkingSetBytes
} from '../../acquisition/llamaAcceleration'
import { getSharedArtifact } from '../../acquisition/runtimeArtifacts'
import type { ChatBundle } from '../../installation/modelBundles'
import { requiredArtifacts } from '../../runtime/modelRuntime'
import { type ChatModelHost, planChatMemory } from './memoryFit'

type Host = Omit<ChatModelHost, 'engineVersion'>

/** Refresh the free memory counters on each catalog refresh and before a cold load. */
export async function probeChatHost(): Promise<Host> {
  const preferred = await detectLlamaAcceleration()
  const metal = process.platform === 'darwin'
  const gpuMemory = metal
    ? { kind: 'shared' as const, limitBytes: await readMetalWorkingSetBytes() }
    : await readLlamaGpuMemory(preferred)
  return {
    gpuMemory,
    totalBytes: os.totalmem(),
    availableBytes: process.availableMemory(),
    cpu: os.cpus()[0]?.model ?? '',
    backend: metal ? 'metal' : (preferred ?? 'cpu')
  }
}

export function planChatRuntime(bundle: ChatBundle, host: Host, settings: LocalChatSettings) {
  const { engine, config } = bundle.runtime
  const mode = engine === 'mlx' && settings.memoryMode === 'cpu' ? 'balanced' : (settings.memoryMode ?? 'balanced')
  const backend: Host['backend'] =
    mode === 'cpu' ? 'cpu' : host.backend === 'metal' ? 'metal' : (availableLlamaAccelerators(engine)[0] ?? 'cpu')
  // Never budget a Vulkan adapter from a different device's CUDA counters.
  const gpuMemory = backend === host.backend ? host.gpuMemory : undefined
  const engineVersion = getSharedArtifact(requiredArtifacts(bundle.runtime)[0]).version
  const weightBytes = bundle.release.files.reduce((sum, file) => sum + file.sizeBytes, 0)
  const memory = planChatMemory(config, { ...host, backend, engineVersion, gpuMemory }, weightBytes, {
    modelId: bundle.release.modelId,
    contextSize: settings.contextSize,
    mode,
    parallel: engine === 'llama-server'
  })
  return { ...memory, backend, mode }
}

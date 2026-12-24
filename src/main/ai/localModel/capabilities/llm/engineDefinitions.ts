import path from 'node:path'

import type { LocalModelRelease } from '@cherrystudio/provider-registry'
import type { LocalLlmModel } from '@shared/data/presets/localLlm'

import type { ChatBundle } from '../../installation/modelBundles'
import type { GenerationRequest, LlmGenerationRequest } from './protocol'

export type ChatArtifact = 'node-llama-cpp' | 'llama-server' | 'ffmpeg' | 'mlx-node'
type Context = {
  bundle: ChatBundle
  modelDir: string
  request: GenerationRequest
  entryPath: (id: ChatArtifact) => string
  archive: () => { runtimePath: string; runtimeHash: string; tempDir: string }
}

interface EngineDefinition {
  releaseOptions?: (release: LocalModelRelease) => unknown
  abortDisposesSession?: boolean
  artifacts: (projector?: string, video?: boolean) => readonly ChatArtifact[]
  capabilities?: (release: LocalModelRelease) => Partial<LocalLlmModel>
  profile?: (backend: () => Promise<string | false>) => Promise<string>
  prepare: (context: Context) => LlmGenerationRequest
}
export const engineDefinitions: Record<LocalModelRelease['engine'], EngineDefinition> = {
  'node-llama-cpp': {
    artifacts: () => ['node-llama-cpp'],
    profile: async (backend) => (await backend()) || 'cpu',
    prepare: ({ request }) => ({ ...request, engine: 'node-llama-cpp' })
  },
  mlx: {
    artifacts: () => ['mlx-node'],
    prepare: ({ request, entryPath }) => ({ ...request, engine: 'mlx', bindingPath: entryPath('mlx-node') })
  },
  'llama-server': {
    artifacts: (projector, video) => (projector && video ? ['llama-server', 'ffmpeg'] : ['llama-server']),
    prepare: ({ bundle, modelDir, request, entryPath }) => {
      const { projector } = bundle.runtime
      return {
        ...request,
        engine: 'llama-server',
        executable: entryPath('llama-server'),
        ...(projector && { projector: path.join(modelDir, projector), ffmpegDir: path.dirname(entryPath('ffmpeg')) })
      }
    }
  },
  'ryzen-hybrid-bridge': {
    artifacts: () => [],
    abortDisposesSession: true,
    releaseOptions: (release) =>
      release.engine === 'ryzen-hybrid-bridge'
        ? { template: release.template ?? 'qwen3.5', xclbin: release.xclbin }
        : undefined,
    capabilities: (release) => {
      if (release.engine !== 'ryzen-hybrid-bridge') throw new Error('Invalid Ryzen release')
      const tools = release.template === 'qwen3.5' || ['qwen3-5-4b', 'qwen3-5-9b'].includes(release.modelId)
      return {
        functionCall: release.functionCall ?? tools,
        ...(tools && { supportsToolChoice: true }),
        ...(!['0.1.0', '0.1.1', '0.1.2'].includes(release.runtime.version) && { supportsGenerationControls: true })
      }
    },
    prepare: ({ bundle, request, archive }) => {
      const release = bundle.release
      if (release.engine !== 'ryzen-hybrid-bridge') throw new Error('Invalid Ryzen release')
      return {
        ...request,
        engine: release.engine,
        ...archive(),
        template: release.template ?? 'qwen3.5',
        xclbin: release.xclbin
      }
    }
  }
}

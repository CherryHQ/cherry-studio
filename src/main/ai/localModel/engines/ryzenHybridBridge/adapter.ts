import path from 'node:path'

import type { GenerationRequest } from '../../capabilities/llm/protocol'
import type { EngineDefinition } from '../types'

export interface RyzenGenerationRequest extends GenerationRequest {
  engine: 'ryzen-hybrid-bridge'
  template: 'qwen3.5'
  runtimePath: string
  runtimeHash: string
  placement: { mode: 'gpu' } | { mode: 'split'; xclbin: string; npuPath: string }
  tempDir: string
}

export default {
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
  prepare: ({ bundle, request, archive }): RyzenGenerationRequest => {
    const release = bundle.release
    if (release.engine !== 'ryzen-hybrid-bridge') throw new Error('Invalid Ryzen release')
    return {
      ...request,
      engine: release.engine,
      ...archive(),
      template: release.template ?? 'qwen3.5',
      placement: release.xclbin
        ? { mode: 'split', xclbin: release.xclbin, npuPath: path.join(path.dirname(request.modelPath), 'npu') }
        : { mode: 'gpu' }
    }
  }
} satisfies EngineDefinition<RyzenGenerationRequest>

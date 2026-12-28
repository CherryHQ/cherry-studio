import path from 'node:path'

import type { LocalModelRelease } from '@cherrystudio/provider-registry'

import type { EngineDefinition, GenerationRequest } from '../types'

const id = 'ryzen-hybrid-bridge'

declare module '../registry' {
  interface RequestByEngine {
    [id]: RyzenGenerationRequest
  }
}

export interface RyzenGenerationRequest extends GenerationRequest {
  engine: typeof id
  template: Extract<LocalModelRelease, { engine: typeof id }>['template']
  nativeThinkingBudget?: boolean
  runtimePath: string
  runtimeHash: string
  placement: { mode: 'gpu' } | { mode: 'split'; xclbin: string; npuPath: string }
  tempDir: string
}

function supportsGenerationControls(version: string) {
  return !['0.1.0', '0.1.1', '0.1.2'].includes(version)
}

export default {
  id,
  target: (release) => ({ backend: 'vulkan', placement: release.engine === id && release.xclbin ? 'split' : 'gpu' }),
  artifacts: () => [],
  abortDisposesSession: true,
  releaseOptions: (release) =>
    release.engine === id ? { template: release.template, xclbin: release.xclbin } : undefined,
  capabilities: (release) => {
    if (release.engine !== id) throw new Error('Invalid Ryzen release')
    return {
      supportsToolChoice: release.functionCall,
      ...(supportsGenerationControls(release.runtime.version) && { supportsGenerationControls: true })
    }
  },
  prepare: ({ bundle, request, archive, target }): RyzenGenerationRequest => {
    const release = bundle.release
    if (release.engine !== id) throw new Error('Invalid Ryzen release')
    return {
      ...request,
      engine: release.engine,
      ...archive(),
      template: release.template,
      nativeThinkingBudget: supportsGenerationControls(release.runtime.version),
      placement:
        target.placement === 'split' && release.xclbin
          ? { mode: 'split', xclbin: release.xclbin, npuPath: path.join(path.dirname(request.modelPath), 'npu') }
          : { mode: 'gpu' }
    }
  }
} satisfies EngineDefinition<RyzenGenerationRequest>

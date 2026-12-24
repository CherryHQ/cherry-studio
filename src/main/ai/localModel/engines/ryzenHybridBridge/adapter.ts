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
  runtimePath: string
  runtimeHash: string
  placement: { mode: 'gpu' } | { mode: 'split'; xclbin: string; npuPath: string }
  tempDir: string
}

export default {
  id,
  artifacts: () => [],
  abortDisposesSession: true,
  previousRelease: (release, original) => {
    if (release.engine !== id) return
    const { runtime, xclbin, template, functionCall, ...base } = release
    // Only fields inferred by the Registry for preview installations may be absent.
    const metadata = {
      ...base,
      ...(Object.hasOwn(original, 'template') && { template }),
      ...(Object.hasOwn(original, 'functionCall') && { functionCall })
    }
    if (!Object.hasOwn(original, 'plugin')) return { ...metadata, runtime, ...(xclbin && { xclbin }) }
    const { version, target, sizeBytes, sha256 } = runtime
    return {
      ...metadata,
      format: 'engine-v1',
      engine: 'external',
      plugin: { id: 'ryzen', version, target, sizeBytes, sha256, ...(xclbin && { xclbin }) }
    }
  },
  releaseOptions: (release) =>
    release.engine === id ? { template: release.template, xclbin: release.xclbin } : undefined,
  capabilities: (release) => {
    if (release.engine !== id) throw new Error('Invalid Ryzen release')
    return {
      supportsToolChoice: release.functionCall,
      ...(!['0.1.0', '0.1.1', '0.1.2'].includes(release.runtime.version) && { supportsGenerationControls: true })
    }
  },
  prepare: ({ bundle, request, archive }): RyzenGenerationRequest => {
    const release = bundle.release
    if (release.engine !== id) throw new Error('Invalid Ryzen release')
    return {
      ...request,
      engine: release.engine,
      ...archive(),
      template: release.template,
      placement: release.xclbin
        ? { mode: 'split', xclbin: release.xclbin, npuPath: path.join(path.dirname(request.modelPath), 'npu') }
        : { mode: 'gpu' }
    }
  }
} satisfies EngineDefinition<RyzenGenerationRequest>

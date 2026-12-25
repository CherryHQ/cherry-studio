import { totalmem } from 'node:os'

import type { EngineDefinition, GenerationRequest } from '../types'

const id = 'strata'
const GiB = 1024 ** 3
// Strata's Q2_0 Mac profile keeps the PLE shard on disk and streams experts below 96 GiB.
const residentThreshold = 96 * GiB
declare module '../registry' {
  interface RequestByEngine {
    [id]: StrataRequest
  }
}

export interface StrataRequest extends GenerationRequest {
  engine: typeof id
  runtimePath: string
  runtimeHash: string
  tempDir: string
  preparerHash: string
  streamExperts: boolean
  legacyMetal: boolean
}

export default {
  id,
  target: () => ({ backend: 'metal', placement: 'gpu' }),
  minimumMacOS: '15',
  assessMemory: (_, host) => {
    if (!host.totalBytes) return { fit: 'unverified' }
    if (host.totalBytes < 16 * GiB) return { fit: 'not_recommended' }
    if (host.totalBytes < 32 * GiB) return { fit: 'unverified' }
    return { fit: 'runnable' }
  },
  artifacts: () => [],
  abortDisposesSession: true,
  capabilities: (release) => ({ supportsToolChoice: release.functionCall, supportsGenerationControls: true }),
  prepare: ({ request, archive, bundle }) => {
    if (bundle.release.engine !== id) throw new Error('Invalid Strata release')
    return {
      ...request,
      ...archive(),
      engine: id,
      preparerHash: bundle.release.runtime.preparer.sha256,
      streamExperts: totalmem() < residentThreshold,
      legacyMetal: Number.parseInt(process.getSystemVersion?.() ?? '0', 10) < 26
    }
  }
} satisfies EngineDefinition<StrataRequest>

import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { LOCAL_MODEL_BUNDLES } from '../../installation/modelBundles'
import { type EmbeddingInferenceContract, embeddingInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { requiredArtifacts } from '../../runtime/modelRuntime'

/** Local text-embedding inference (transformers.js / Qwen3-Embedding) in its own utility process. */
@Injectable('EmbeddingInferenceService')
@ServicePhase(Phase.WhenReady)
export class EmbeddingInferenceService extends InferenceServiceBase<EmbeddingInferenceContract> {
  constructor() {
    super(embeddingInferenceProcess, 'embedding')
  }

  /** Embed texts off the main thread, loading the installed model when it is not cached in memory. */
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    return this.run('qwen3-embedding-0.6b', 'embed', () => ({ ...this.resolveModel(), texts }), { signal })
  }

  /** Count tokens via the pipeline's own tokenizer, off the main thread — the main
   * process must never import `@huggingface/transformers` itself (see
   * localEmbeddingTokenLimit.ts, which transitively requires onnxruntime-node). */
  async countTokens(texts: string[], signal?: AbortSignal): Promise<number[]> {
    return this.run('qwen3-embedding-0.6b', 'countTokens', () => ({ ...this.resolveModel(), texts }), { signal })
  }

  private resolveModel(): { modelDir: string; dtype: string } {
    const bundle = LOCAL_MODEL_BUNDLES['qwen3-embedding-0.6b']
    const modelDir = localModelStorageService.resolveInstalledDir(bundle)
    const artifactsReady = requiredArtifacts(bundle.runtime).every((id) => localModelStorageService.isArtifactReady(id))
    if (!modelDir || !artifactsReady) throw new Error('the local embedding model is not fully downloaded')
    return { modelDir, dtype: bundle.runtime.dtype }
  }
}

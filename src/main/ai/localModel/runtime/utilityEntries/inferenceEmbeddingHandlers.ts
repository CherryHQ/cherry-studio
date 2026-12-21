/**
 * Embedding request handlers (transformers.js / Qwen3-Embedding), split from the entry
 * module so they can be exercised in-process against a fake transformers package —
 * `inferenceEmbedding.ts` only wires them to the parent port.
 */

import {
  EMBEDDING_INPUT_TOO_LONG_CODE,
  LOCAL_EMBEDDING_MAX_CONTEXT_TOKENS
} from '@main/ai/localModel/capabilities/embedding/limits'
import { l2normalize } from '@main/ai/localModel/capabilities/embedding/pooling'
import type { EmbeddingModelDir, EmbeddingEmbedPayload } from '@main/ai/localModel/capabilities/embedding/protocol'
import type { EmbeddingInferenceContract } from '@main/ai/localModel/runtime/inferenceProcess'
import type {
  UtilityProcessHandlers,
  UtilityProcessLogger
} from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { cacheResource, currentRuntimeProfile, getTransformers, withHardwareFallback } from './inferenceRuntime'

/**
 * Load the cached model straight off disk. The model id is an absolute directory, which
 * transformers.js rejects as a repo id (isValidHfModelId) — and every remote branch in its
 * resolver is gated on that check, so file discovery cannot reach the network no matter
 * what `revision`/`local_files_only` its internal stages default to. That matters because
 * 4.2.0 drops both options before discovery (get_pipeline_files -> get_files -> get_config /
 * get_tokenizer_files), which is what made a ModelScope-only cache unusable offline.
 */
function getLocalPipeline(modelDir: EmbeddingModelDir, dtype: string, logger: { info: (m: string) => void }) {
  return cacheResource(`${modelDir}|${dtype}`, async () => {
    const { pipeline } = getTransformers()
    const profile = currentRuntimeProfile()
    const extractor = await pipeline('feature-extraction', modelDir, {
      dtype,
      device: profile.transformersDevice,
      session_options: profile.embeddingSessionOptions || profile.sessionOptions
    })
    if (profile.id !== 'cpu') logger.info(`hardware provider active provider=${profile.id} runtime=embedding`)
    return extractor
  })
}

function resolveMaxContextTokens(extractor: Awaited<ReturnType<typeof getLocalPipeline>>): number {
  const limits = [
    LOCAL_EMBEDDING_MAX_CONTEXT_TOKENS,
    extractor.model?.config?.max_position_embeddings,
    extractor.tokenizer?.model_max_length
  ]
  return Math.min(...limits.filter((limit) => Number.isFinite(limit) && limit > 0))
}

async function runEmbedding({ modelDir, dtype, texts }: EmbeddingEmbedPayload, logger: UtilityProcessLogger) {
  const context = { logger, describeRequest: () => `request=embedding.embed modelDir=${JSON.stringify(modelDir)}` }
  const extractor = await withHardwareFallback(() => getLocalPipeline(modelDir, dtype, logger), context)

  // Validate the whole batch outside hardware fallback so invalid input cannot disable acceleration.
  const maxTokens = resolveMaxContextTokens(extractor)
  for (const [index, text] of texts.entries()) {
    const tokenCount = extractor.tokenizer.encode(text, { add_special_tokens: true }).length
    if (tokenCount > maxTokens) {
      throw Object.assign(
        new Error(
          `Input at index ${index} has ${tokenCount} tokens, exceeding the maximum context length of ${maxTokens} tokens.`
        ),
        { code: EMBEDDING_INPUT_TOO_LONG_CODE }
      )
    }
  }

  return withHardwareFallback(async () => {
    const activeExtractor = await getLocalPipeline(modelDir, dtype, logger)
    const embeddings: number[][] = []
    let promptTokens = 0
    for (const text of texts) {
      // pooling:'none' -> tensor of shape [batch=1, sequence, hidden].
      const output = await activeExtractor(text, { pooling: 'none', normalize: false })
      const sequenceLength = output.dims[1]
      if (!sequenceLength) throw new Error('Embedding returned an empty sequence')
      promptTokens += sequenceLength
      const tokens = output.tolist()[0]
      embeddings.push(l2normalize(tokens[sequenceLength - 1]))
    }
    return { embeddings, promptTokens }
  }, context)
}

export const embeddingHandlers: UtilityProcessHandlers<EmbeddingInferenceContract> = {
  embed: async (input, { logger }) => (await runEmbedding(input, logger)).embeddings,
  embedWithUsage: (input, { logger }) => runEmbedding(input, logger),
  countTokens: ({ modelDir, dtype, texts }, { logger }) =>
    withHardwareFallback(
      async () => {
        const extractor = await getLocalPipeline(modelDir, dtype, logger)
        return texts.map((text) => extractor.tokenizer.encode(text, { add_special_tokens: true }).length)
      },
      { logger, describeRequest: () => `request=embedding.countTokens modelDir=${JSON.stringify(modelDir)}` }
    )
}

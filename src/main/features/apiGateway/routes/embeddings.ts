import { Elysia } from 'elysia'

import { application } from '@application'
import { EMBEDDING_INPUT_TOO_LONG_CODE } from '@main/ai/localModel'
import { isUtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { LOCAL_EMBEDDING_MODEL_ID, LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'

import { openaiEnvelope } from '../errors'
import { DOC_DESCRIPTIONS, DOC_TAGS } from '../openapiDocs'
import { EmbeddingsBodySchema } from './schemas'

const model = LOCAL_EMBEDDING_MODEL_ID
const unavailable = openaiEnvelope(
  'server_error',
  'Download the embedding model in Settings → Local Models before use.',
  'model_not_ready'
)

export const embeddingsRoutes = new Elysia().post(
  '/embeddings',
  async ({ body, request, status }) => {
    if (body.model !== model && body.model !== `${LOCAL_EMBEDDING_PROVIDER_ID}:${model}`) {
      return status(
        404,
        openaiEnvelope('invalid_request_error', `Only ${model} is available for local embeddings.`, 'model_not_found')
      )
    }
    const models = application.get('LocalModelService')
    const state = models.refreshStatus(model)
    if (state.status === 'unsupported') {
      return status(
        503,
        openaiEnvelope('server_error', 'Local embeddings are unsupported on this platform.', 'unsupported_platform')
      )
    }
    if (state.status !== 'ready') return status(503, unavailable)

    const texts = typeof body.input === 'string' ? [body.input] : body.input
    try {
      const { embeddings, promptTokens } = await application
        .get('EmbeddingInferenceService')
        .embedWithUsage(texts, request.signal)
      return {
        object: 'list',
        model,
        data: embeddings.map((vector, index) => ({
          object: 'embedding',
          index,
          embedding:
            body.encoding_format === 'base64' ? Buffer.from(new Float32Array(vector).buffer).toString('base64') : vector
        })),
        usage: { prompt_tokens: promptTokens, total_tokens: promptTokens }
      }
    } catch (error) {
      request.signal.throwIfAborted()
      if (error instanceof Error && 'code' in error && error.code === EMBEDDING_INPUT_TOO_LONG_CODE) {
        return status(400, openaiEnvelope('invalid_request_error', error.message, 'context_length_exceeded'))
      }
      if (
        isUtilityProcessError(error, 'PROCESS_BLOCKED') ||
        (isUtilityProcessError(error, 'PROCESS_EXITED') && error.intentional === true) ||
        !models.isModelReady(model)
      ) {
        return status(503, unavailable)
      }
      throw error
    }
  },
  {
    body: EmbeddingsBodySchema,
    detail: { tags: [DOC_TAGS.openai], summary: 'Embeddings', description: DOC_DESCRIPTIONS.embeddings }
  }
)

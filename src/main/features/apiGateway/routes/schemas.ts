/**
 * Shared request/response schemas for the API gateway routes.
 *
 * The proxy bodies (OpenAI / Anthropic shapes) are validated *loosely*: only the
 * fields the gateway itself requires are enforced; everything else passes through
 * (`z.looseObject`) untouched so the converters receive the full upstream payload
 * and new SDK fields never get rejected. Handlers read the typed required fields
 * and cast once to the SDK type at the `processMessage` boundary.
 *
 * Attached to routes via Elysia's Standard Schema support (Zod validates natively
 * and feeds the `@elysia/openapi` plugin).
 */

import * as z from 'zod'

import { LOCAL_EMBEDDING_DIMENSIONS } from '@shared/data/presets/localEmbedding'

const embeddingText = z.string().min(1, 'Input must not be empty')
export const EmbeddingsBodySchema = z.looseObject({
  model: z.string().min(1, 'Model is required'),
  input: z.union([embeddingText, z.array(embeddingText).min(1).max(2048)]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.literal(LOCAL_EMBEDDING_DIMENSIONS).optional()
})

/**
 * A chat/message entry. `role` (and, for the estimator, `content`) is validated so
 * the entries carry real types; the rest of each message stays loose and the
 * converters parse the full shape.
 */
const MessageEntry = z.looseObject({ role: z.string() })

/** Anthropic message entry: `content` is required by the Messages protocol and must be a string or a block array. */
const AnthropicMessageEntry = z.looseObject({
  role: z.string(),
  content: z.union([z.string(), z.array(z.unknown())], {
    error: 'content is required and must be a string or an array of content blocks'
  })
})

/**
 * Responses API `input` items are heterogeneous (messages, `function_call`,
 * `function_call_output`, …) and don't share a `role`, so they stay fully loose.
 */
const InputItem = z.looseObject({})

/** `POST /v1/chat/completions` body (OpenAI Chat Completions). */
export const ChatCompletionBodySchema = z.looseObject({
  model: z.string().min(1, 'Model is required'),
  messages: z.array(MessageEntry).min(1, 'Messages are required'),
  stream: z.boolean().optional()
})

/** `POST /v1/responses` body (OpenAI Responses). `input` is required and non-null. */
export const ResponsesBodySchema = z.looseObject({
  model: z.string().min(1, 'Model is required'),
  input: z.union([z.string(), z.array(InputItem)]),
  stream: z.boolean().optional()
})

/** `POST /v1/messages` body (Anthropic). Loose by design — the converters parse the full payload. */
export const MessagesBodySchema = z.looseObject({
  model: z.string().min(1, 'Model is required'),
  messages: z.array(AnthropicMessageEntry).min(1, 'Messages are required'),
  stream: z.boolean().optional()
})

/**
 * `POST /v1/messages/count_tokens` body. Estimation is local, EXCEPT for anthropic-dialect
 * endpoints: to return the provider's authoritative count the request (system + messages +
 * tools) is forwarded to the provider's own `/v1/messages/count_tokens` through the same
 * proxy/auth transport as a real call. Other dialects never leave the app.
 */
export const CountTokensBodySchema = z.looseObject({
  messages: z.array(AnthropicMessageEntry).min(1, 'messages parameter is required'),
  model: z.string().optional(),
  system: z.unknown().optional()
})

/**
 * `POST /v1beta/models/{model}:{generateContent|streamGenerateContent|countTokens}`
 * body (Gemini). The model + method live in the URL, not the body. Loose by
 * design — `GeminiMessageConverter` parses the full `contents` payload.
 */
export const GeminiGenerateContentBodySchema = z.looseObject({
  contents: z.array(z.looseObject({})).min(1, 'contents are required')
})

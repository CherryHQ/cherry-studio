import { APICallError, type ImageModelV3, type ImageModelV3CallOptions, type SharedV3Warning } from '@ai-sdk/provider'
import { type FetchFunction } from '@ai-sdk/provider-utils'

import { mergeHeaders } from '@main/utils/http'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'

import { fileToDataUrl } from '../transportUtils'

/**
 * SenseNova-style JSON image-edit model (`/v1/images/edits` with
 * `images: [{ image_url }]`).
 *
 * The generic `@ai-sdk/openai-compatible` image model POSTs OpenAI standard
 * multipart/form-data (`image` file fields) for edits. Several vendors —
 * SenseNova (`https://token.sensenova.cn/v1`), and others using the JSON
 * `images`/`image_url` array shape — reject that with `400 invalid arguments`.
 * This model POSTs JSON instead:
 *
 * ```json
 * { "model": "...", "prompt": "...", "images": [{ "image_url": "data:..." }], "n": 1, ... }
 * ```
 *
 * Text-to-image (no `files`) stays on `/images/generations` JSON, byte-identical
 * to the OpenAI-compatible default path.
 *
 * Explicit opt-in only: `AiService` selects this model when the provider's
 * `OPENAI_IMAGE_EDIT` endpoint dialect is `json-images`. No blind 400 retry —
 * a paid edit has ambiguous outcome across two payload shapes.
 *
 * @see https://github.com/CherryHQ/cherry-studio/issues/21316
 */

export const MAX_JSON_IMAGE_EDIT_INPUT_IMAGES = 5

export interface JsonImageEditModelConfig {
  provider: string
  url: (options: { modelId: string; path: string }) => string
  headers: () => Record<string, string | undefined>
  fetch?: FetchFunction
  _internal?: {
    currentDate?: () => Date
  }
}

type ImageItem = { url?: string; b64_json?: string }
type ImageResponseBody = {
  data?: ImageItem[]
  usage?: unknown
}

const DEFAULT_RESPONSE_FORMAT_PREFIXES = [
  'chatgpt-image-',
  'gpt-image-1-mini',
  'gpt-image-1.5',
  'gpt-image-1',
  'gpt-image-2'
]

function hasDefaultResponseFormat(modelId: string): boolean {
  return DEFAULT_RESPONSE_FORMAT_PREFIXES.some((prefix) => modelId.startsWith(prefix))
}

/**
 * Only a rejection that actually implicates `response_format` may be retried
 * without it. A bare 400/422 usually means invalid size, oversized input, a
 * moderation refusal, or a malformed vendor parameter — resubmitting the same
 * paid edit in a second shape could double-charge for an ambiguous outcome.
 * Match against the extracted provider message only: a raw body echoing the
 * request would contain `response_format` regardless of the real cause. The
 * message here is `getSafeProviderErrorMessage` output (see `postJson`).
 */
function isResponseFormatRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('statusCode' in error)) return false
  const { statusCode } = error as { statusCode?: unknown }
  if (statusCode !== 400 && statusCode !== 422) return false
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return /response[_\s-]?format/i.test(message)
}

function imageUsageMetadata(raw: unknown): Record<string, unknown> {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return { providerMetadata: { openaiCompatible: { images: [], usage: raw } } }
}

/**
 * Canonical `paramValues` keys AiService forwards verbatim (WireProfile
 * passthrough) → their JSON wire names. The fallback diffusion profile does
 * not map these, so without this the body would carry `addWatermark` /
 * `promptExtend` instead of SenseNova's `watermark` / `prompt_extend`.
 * Already-wire keys (`watermark`, `prompt_extend`) pass through untouched.
 */
const CANONICAL_TO_JSON_WIRE: Record<string, string> = {
  addWatermark: 'watermark',
  promptExtend: 'prompt_extend'
}

function toJsonWireArgs(bag: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  // Explicit wire-ready keys win over a canonical alias of the same field.
  for (const [key, value] of Object.entries(bag)) {
    if (!(key in CANONICAL_TO_JSON_WIRE)) args[key] = value
  }
  for (const [key, value] of Object.entries(bag)) {
    const wireKey = CANONICAL_TO_JSON_WIRE[key]
    if (wireKey && !(wireKey in args)) args[wireKey] = value
  }
  return args
}

export class JsonImageEditModel implements ImageModelV3 {
  readonly specificationVersion = 'v3'
  readonly maxImagesPerCall = 1

  get provider(): string {
    return this.config.provider
  }

  constructor(
    readonly modelId: string,
    private readonly config: JsonImageEditModelConfig
  ) {}

  async doGenerate(options: ImageModelV3CallOptions): Promise<Awaited<ReturnType<ImageModelV3['doGenerate']>>> {
    const { prompt, n, size, providerOptions, headers, abortSignal, files, mask } = options
    const warnings: SharedV3Warning[] = []

    // The JSON dialect has no mask field: silently dropping it would turn a
    // masked edit into an unrestricted paid edit. Reject before any request.
    if (mask != null) {
      throw new Error(
        'JSON image edits do not support masked edits; remove the mask or use the OpenAI multipart dialect'
      )
    }

    const filesList = files ?? []
    if (filesList.length > MAX_JSON_IMAGE_EDIT_INPUT_IMAGES) {
      throw new Error(
        `Too many reference images for JSON image edits (got ${filesList.length}, max ${MAX_JSON_IMAGE_EDIT_INPUT_IMAGES})`
      )
    }
    if (typeof n === 'number' && n !== 1) {
      throw new Error(`JSON image edits only support n=1 (got n=${n})`)
    }

    const bag = (providerOptions?.[this.config.provider] ?? providerOptions?.openai ?? {}) as Record<string, unknown>
    // `response_format` is an explicit user/provider choice when present in the
    // bag; otherwise default to `b64_json` like the OpenAI-compatible patch.
    const explicitResponseFormat = typeof bag.response_format === 'string' ? bag.response_format : undefined
    const bagWithoutResponseFormat = { ...bag }
    delete bagWithoutResponseFormat.response_format
    const args = toJsonWireArgs(bagWithoutResponseFormat)

    const isEdit = filesList.length > 0
    const path = isEdit ? '/images/edits' : '/images/generations'
    const url = this.config.url({ modelId: this.modelId, path })

    const buildBody = (responseFormat: string | null): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: this.modelId,
        prompt: prompt ?? '',
        ...(typeof n === 'number' ? { n } : {}),
        ...(typeof size === 'string' ? { size } : {}),
        ...args,
        ...(responseFormat != null ? { response_format: responseFormat } : {})
      }
      if (isEdit) {
        body.images = filesList.map((file) => ({ image_url: fileToDataUrl(file) }))
      }
      return body
    }

    const postJson = async (responseFormat: string | null) => {
      const body = buildBody(responseFormat)
      const fetchFn = this.config.fetch ?? globalThis.fetch
      const response = await fetchFn(url, {
        method: 'POST',
        headers: mergeHeaders(this.config.headers(), headers, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
        signal: abortSignal
      })

      const responseHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value
      })
      const responseBody = await response.text()

      if (!response.ok) {
        // Never put the raw body in `message`: its stack reaches the logs, and a
        // vendor echoing the rejected `image_url` would persist reference-image
        // bytes there. Extract the provider message (like the frozen SDK);
        // `responseBody` stays on the error for code-based classification and
        // is nulled by the serializer.
        const safeMessage = getSafeProviderErrorMessage({ responseBody })
        throw new APICallError({
          message: safeMessage || response.statusText || `HTTP ${response.status}`,
          url,
          requestBodyValues: body,
          statusCode: response.status,
          responseHeaders,
          responseBody
        })
      }

      let parsed: ImageResponseBody
      try {
        parsed = JSON.parse(responseBody) as ImageResponseBody
      } catch (cause) {
        throw new APICallError({
          message: 'Invalid JSON response',
          cause,
          url,
          requestBodyValues: body,
          statusCode: response.status,
          responseHeaders,
          responseBody
        })
      }
      return { parsed, responseHeaders }
    }

    const defaultResponseFormat =
      hasDefaultResponseFormat(this.modelId) || explicitResponseFormat !== undefined
        ? (explicitResponseFormat ?? null)
        : 'b64_json'

    let posted: Awaited<ReturnType<typeof postJson>>
    try {
      posted = await postJson(defaultResponseFormat)
    } catch (error) {
      // No blind retry: only resubmit when the rejection itself names
      // `response_format` (unknown/unsupported parameter). Any other 400/422
      // surfaces immediately instead of submitting a second paid request.
      if (defaultResponseFormat == null || !isResponseFormatRejection(error)) throw error
      try {
        posted = await postJson(null)
      } catch {
        throw error
      }
    }

    const items = posted.parsed.data ?? []
    const images: string[] = items.flatMap((item) => {
      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) return [item.b64_json]
      if (typeof item.url === 'string' && item.url.length > 0) return [item.url]
      return []
    })

    return {
      images,
      warnings,
      ...imageUsageMetadata(posted.parsed.usage),
      response: {
        timestamp: this.config._internal?.currentDate?.() ?? new Date(),
        modelId: this.modelId,
        headers: posted.responseHeaders
      }
    }
  }
}

export function createJsonImageEditModel(modelId: string, config: JsonImageEditModelConfig): JsonImageEditModel {
  return new JsonImageEditModel(modelId, config)
}

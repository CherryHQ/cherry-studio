import { APICallError, type ImageModelV3, type ImageModelV3CallOptions, type SharedV3Warning } from '@ai-sdk/provider'
import { type FetchFunction } from '@ai-sdk/provider-utils'

import { IMAGE_PARAM_CATALOG_KEYS, wireName, type CanonicalParamKey } from '@cherrystudio/provider-registry'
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
 *
 * Edits are stricter than generations: the message must say the parameter
 * itself is unknown/unsupported, with the qualifier *adjacent* to
 * `response_format` (an unknown/unsupported *parameter* naming it, or it being
 * called not supported/unsupported) — not merely mention it, and not carry an
 * unrelated "unsupported" elsewhere in the message (e.g. an invalid-value
 * safety refusal, or `Unsupported field 'watermark' (received
 * response_format=…)` where the qualifier belongs to `watermark`). Adjacency
 * is enforced per occurrence: only punctuation/quotes and the linking words
 * (`named`/`called` before the name; `is`/`was`/`an`/`a`/`the` after it) may
 * sit between the qualifier and the parameter, so a rejected sibling field
 * named in between breaks the tie. A message echoing an `image_url` data URL
 * never qualifies — the safe message has data URLs stripped, so the raw
 * `responseBody` is checked too. A vendor that rejects the parameter as
 * unknown/unsupported refused the request at validation, before any edit ran,
 * so resubmitting without our own injected default cannot double-charge.
 */
const QUOTE_CHARS = String.raw`'"` + '\u2018\u2019\u201c\u201d'
const BRIDGE_PUNCT = String.raw`[\s:'"` + '\u2018\u2019\u201c\u201d' + String.raw`=\-]`
const PARAM_NOUN = String.raw`(?:parameter|field|key|argument|property)`
const PARAM_QUALIFIER = String.raw`(?:unknown|unrecognized|unexpected|unsupported)`
// `… unknown parameter: 'response_format` / `… unsupported response_format`
const QUALIFIED_PARAMETER_BEFORE = new RegExp(
  String.raw`\b${PARAM_QUALIFIER}\s+${PARAM_NOUN}(?:${BRIDGE_PUNCT}|\bnamed\b|\bcalled\b)*$`,
  'i'
)
const QUALIFIER_BEFORE_NAME = new RegExp(
  String.raw`\b(?:unsupported|unknown|unrecognized)\s*[${QUOTE_CHARS}]?\s*$`,
  'i'
)
// `response_format' is not supported` / `response_format: unsupported`
const SUPPORT_STATE_AFTER = new RegExp(
  String.raw`^[${QUOTE_CHARS}]?\s*(?::|=)?\s*(?:is\s+)?(?:not\s+(?:supported|allowed)|unsupported|unknown|unrecognized)\b`,
  'i'
)
// `'response_format' is an unknown parameter` / `response_format: unknown parameter`
const QUALIFIED_PARAMETER_AFTER = new RegExp(
  String.raw`^(?:${BRIDGE_PUNCT}|\b(?:is|was|were|an|a|the)\b)*${PARAM_QUALIFIER}\s+${PARAM_NOUN}\b`,
  'i'
)
// `response_format parameter is unsupported`
const PARAMETER_STATE_AFTER = new RegExp(
  String.raw`^[${QUOTE_CHARS}]?\s+${PARAM_NOUN}\s+(?:(?:is|was|were)\s+)?(?:not\s+(?:supported|allowed)|unsupported|unknown|unrecognized)\b`,
  'i'
)
const RESPONSE_FORMAT_OCCURRENCE = /response[_\s-]?format/gi
const DATA_URL_PATTERN = /\bdata:[^\s'"<>\])}]+/i

function containsDataUrl(value: unknown): boolean {
  return typeof value === 'string' && DATA_URL_PATTERN.test(value)
}

function isResponseFormatRejection(error: unknown, isEdit: boolean): boolean {
  if (!error || typeof error !== 'object' || !('statusCode' in error)) return false
  const { statusCode } = error as { statusCode?: unknown }
  if (statusCode !== 400 && statusCode !== 422) return false
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  if (!/response[_\s-]?format/i.test(message)) return false
  if (!isEdit) return true
  // The safe message already has data URLs stripped; an echoed reference
  // image survives only in the raw body, which must disqualify just the same.
  const record = error as { responseBody?: unknown; data?: unknown }
  if (containsDataUrl(message) || containsDataUrl(record.responseBody) || containsDataUrl(record.data)) return false
  for (const match of message.matchAll(RESPONSE_FORMAT_OCCURRENCE)) {
    const start = match.index
    const before = message.slice(Math.max(0, start - 80), start)
    const after = message.slice(start + match[0].length, start + match[0].length + 80)
    if (
      QUALIFIED_PARAMETER_BEFORE.test(before) ||
      QUALIFIER_BEFORE_NAME.test(before) ||
      SUPPORT_STATE_AFTER.test(after) ||
      QUALIFIED_PARAMETER_AFTER.test(after) ||
      PARAMETER_STATE_AFTER.test(after)
    ) {
      return true
    }
  }
  return false
}

function imageUsageMetadata(raw: unknown): Record<string, unknown> {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return { providerMetadata: { openaiCompatible: { images: [], usage: raw } } }
}

/**
 * AiService forwards the vendor bag verbatim (WireProfile passthrough): the
 * fallback diffusion profile only wire-names its `forward` list, so any other
 * canonical key (`addWatermark`, `promptExtend`, `outputFormat`, …) would leak
 * camelCase onto the JSON wire. Rename every catalog key through the single
 * canonical→wire mapping (`wireName`: `addWatermark` → `watermark`,
 * `promptExtend` → `prompt_extend`, `imageResolution` → `size`, plain
 * camelCase → snake_case). Already-wire keys (`watermark`, `prompt_extend`)
 * pass through untouched, and an explicit wire-ready key wins over a canonical
 * alias of the same field. `numImages` is excluded: it is the native SDK `n`
 * option, never a body field of its own.
 */
const CATALOG_PARAM_KEYS: ReadonlySet<string> = new Set(IMAGE_PARAM_CATALOG_KEYS)

function toJsonWireKey(key: string): string {
  if (key === 'numImages' || !CATALOG_PARAM_KEYS.has(key)) return key
  return wireName(key as CanonicalParamKey)
}

function toJsonWireArgs(bag: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  // Explicit wire-ready keys win over a canonical alias of the same field.
  for (const [key, value] of Object.entries(bag)) {
    if (toJsonWireKey(key) === key) args[key] = value
  }
  for (const [key, value] of Object.entries(bag)) {
    const wireKey = toJsonWireKey(key)
    if (wireKey !== key && !(wireKey in args)) args[wireKey] = value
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
    const isEdit = filesList.length > 0
    if (filesList.length > MAX_JSON_IMAGE_EDIT_INPUT_IMAGES) {
      throw new Error(
        `Too many reference images for JSON image edits (got ${filesList.length}, max ${MAX_JSON_IMAGE_EDIT_INPUT_IMAGES})`
      )
    }
    // The `n=1` limit is edit-specific (SenseNova's `/images/edits` schema);
    // text-to-image forwards `n` to `/images/generations` like the
    // OpenAI-compatible default model.
    if (isEdit && typeof n === 'number' && n !== 1) {
      throw new Error(`JSON image edits only support n=1 (got n=${n})`)
    }

    const bag = (providerOptions?.[this.config.provider] ?? providerOptions?.openai ?? {}) as Record<string, unknown>
    // `response_format` is an explicit user/provider choice when present in the
    // bag; otherwise default to `b64_json` like the OpenAI-compatible patch.
    const explicitResponseFormat = typeof bag.response_format === 'string' ? bag.response_format : undefined
    const bagWithoutResponseFormat = { ...bag }
    delete bagWithoutResponseFormat.response_format
    const args = toJsonWireArgs(bagWithoutResponseFormat)

    const path = isEdit ? '/images/edits' : '/images/generations'
    const url = this.config.url({ modelId: this.modelId, path })

    const buildBody = (responseFormat: string | null): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: this.modelId,
        prompt: prompt ?? '',
        ...(typeof n === 'number' ? { n } : {}),
        ...args,
        // The native SDK `size` wins over a bag-derived `size` (e.g. the
        // `imageResolution` canonical alias mapped above).
        ...(typeof size === 'string' ? { size } : {}),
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
      // `response_format` (unknown/unsupported parameter) AND that field was
      // our own `b64_json` default — an explicit user/provider
      // `response_format` is never retried away (the OpenAI-compatible
      // patch's contract), and models with a default format send none to
      // retry away. Any other 400/422 surfaces immediately instead of
      // submitting a second paid request.
      const responseFormatWasDefaulted = explicitResponseFormat === undefined && !hasDefaultResponseFormat(this.modelId)
      if (!responseFormatWasDefaulted || defaultResponseFormat == null || !isResponseFormatRejection(error, isEdit)) {
        throw error
      }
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

import { formatApiHost, withoutTrailingApiVersion } from '@shared/utils/api'
import { parseDataUrl } from '@shared/utils/dataUrl'

import { DEFAULT_MAX_TOKENS, MIN_INPUT_ROOM_RATIO } from '../../constants'

export interface LmStudioLoadedInstance {
  readonly id: string
  readonly config?: { readonly context_length?: number | null } | null
}

export interface LmStudioModelEntry {
  readonly key: string
  readonly max_context_length?: number | null
  readonly loaded_instances?: readonly LmStudioLoadedInstance[] | null
}

export interface LmStudioAnthropicRequestNeedsMaxTokens {
  readonly body: Record<string, unknown>
  readonly wireModelId: string | undefined
  readonly thinkingBudgetTokens: number | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Normalize an endpoint URL to the LM Studio server root hosting `/api/v1/models`. */
export function resolveLmStudioServerRoot(baseUrl: string): string {
  return withoutTrailingApiVersion(formatApiHost(baseUrl, false).replace(/\/api\/v[01]$/, ''))
}

/**
 * Resolve a model's context window from LM Studio `/api/v1/models` entries.
 * Exact loaded instance IDs win; model-key requests use the smallest loaded window,
 * falling back to `max_context_length` when unloaded or instance metadata omits it.
 */
export function matchLmStudioContextWindow(
  models: readonly LmStudioModelEntry[],
  wireModelId: string
): number | undefined {
  for (const entry of models) {
    const exact = entry.loaded_instances?.find((instance) => instance.id === wireModelId)
    if (exact) {
      return readPositiveInt(exact.config?.context_length) ?? readPositiveInt(entry.max_context_length)
    }
  }

  const entry = models.find((item) => item.key === wireModelId)
  if (!entry) return undefined

  const lengths = (entry.loaded_instances ?? [])
    .map((instance) => readPositiveInt(instance.config?.context_length))
    .filter((value): value is number => value !== undefined)
  if (lengths.length > 0) return Math.min(...lengths)

  return readPositiveInt(entry.max_context_length)
}

/**
 * Compute an 80% output budget from a known context window (falling back to
 * `DEFAULT_MAX_TOKENS` only when no window is known), bounded above any
 * explicit Anthropic thinking budget so `max_tokens > thinking.budget_tokens`.
 */
export function resolveLmStudioAnthropicMaxTokens(
  contextWindow: number | undefined,
  thinkingBudgetTokens?: number
): number {
  const base =
    typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.max(1, Math.floor(contextWindow * (1 - MIN_INPUT_ROOM_RATIO)))
      : DEFAULT_MAX_TOKENS

  if (typeof thinkingBudgetTokens === 'number' && Number.isFinite(thinkingBudgetTokens) && thinkingBudgetTokens > 0) {
    return Math.max(base, Math.floor(thinkingBudgetTokens) + 1)
  }
  return base
}

/** Return true when the request targets an Anthropic Messages `/messages` endpoint. */
export function isAnthropicMessagesUrl(input: RequestInfo | URL): boolean {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  try {
    return new URL(target).pathname.replace(/\/+$/, '').endsWith('/messages')
  } catch {
    return false
  }
}

/**
 * Extract an outgoing `/messages` JSON POST body that omits `max_tokens`,
 * or return `null` when the request already specifies `max_tokens` or targets another route.
 */
export function parseLmStudioAnthropicRequestWithoutMaxTokens(
  input: RequestInfo | URL,
  init?: RequestInit
): LmStudioAnthropicRequestNeedsMaxTokens | null {
  const method = (init?.method ?? (input instanceof Request ? input.method : undefined))?.toUpperCase()
  if (method !== 'POST' || !isAnthropicMessagesUrl(input) || typeof init?.body !== 'string') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(init.body)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.max_tokens != null) return null

  const wireModelId = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model : undefined
  const thinkingBudgetTokens =
    isRecord(parsed.thinking) && typeof parsed.thinking.budget_tokens === 'number'
      ? parsed.thinking.budget_tokens
      : undefined

  return { body: parsed, wireModelId, thinkingBudgetTokens }
}

/**
 * LM Studio's OpenAI-compatible endpoint expects image data as bare base64 when
 * more than one image is present in a message, while the OpenAI format uses a
 * data URI. Keep the workaround scoped to multi-image messages so single-image
 * requests retain their existing wire format.
 */
export function transformLmStudioRequestBody(args: Record<string, any>): Record<string, any> {
  if (!Array.isArray(args.messages)) return args

  let changed = false
  const messages = args.messages.map((message: any) => {
    if (!Array.isArray(message?.content)) return message

    const imageCount = message.content.filter((part: any) => part?.type === 'image_url').length
    if (imageCount < 2) return message

    let messageChanged = false
    const content = message.content.map((part: any) => {
      const url = part?.image_url?.url
      if (part?.type !== 'image_url' || typeof url !== 'string') return part

      const parsed = parseDataUrl(url)
      if (!parsed?.isBase64 || !parsed.mediaType?.toLowerCase().startsWith('image/')) return part

      messageChanged = true
      changed = true
      return { ...part, image_url: { ...part.image_url, url: parsed.data } }
    })

    return messageChanged ? { ...message, content } : message
  })

  return changed ? { ...args, messages } : args
}

import { normalizeImageUrlForOpenAIWire } from '../utils/imageUrl'

/**
 * Text note replacing an `image_url` part the provider would reject. Kept as
 * a same-role text part (never a deletion) so the message stays non-empty
 * and the model sees that an image was omitted rather than a dangling
 * "attached in the following message" placeholder with no image.
 */
export const DROPPED_IMAGE_URL_NOTE =
  '[image omitted: the image reference was not a usable http(s), data, or file URL]'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Last-line normalization for generic OpenAI-compatible chat bodies (vLLM and
 * other strict servers 400 on any `image_url` whose scheme is not http(s),
 * data or file). Runs on the serialized request, so it covers every runtime
 * and producer — including bad references already persisted in history:
 *
 * - http(s)/data/file URLs pass through untouched;
 * - scheme-less base64 image bytes are wrapped as `data:` URLs (the same
 *   shape read-tool attachments use);
 * - anything else (empty strings, `cherry-media:`/other app-internal refs,
 *   bare paths, non-image base64) becomes a text note instead of 400ing
 *   this and every replayed turn.
 */
export function normalizeOpenAICompatibleImageUrls<T>(body: T): T {
  if (!isRecord(body) || !Array.isArray(body.messages)) return body
  let changed = false
  const messages = body.messages.map((message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message
    let contentChanged = false
    const content = message.content.map((part) => {
      if (!isRecord(part) || part.type !== 'image_url') return part
      const imageUrl = isRecord(part.image_url) ? part.image_url : undefined
      // A malformed part with no usable URL would 400 the whole request.
      if (typeof imageUrl?.url !== 'string') {
        contentChanged = true
        changed = true
        return { type: 'text', text: DROPPED_IMAGE_URL_NOTE }
      }
      const normalized = normalizeImageUrlForOpenAIWire(imageUrl.url)
      if (normalized.kind === 'keep') return part
      contentChanged = true
      changed = true
      if (normalized.kind === 'dataUrl') return { ...part, image_url: { ...imageUrl, url: normalized.url } }
      return { type: 'text', text: DROPPED_IMAGE_URL_NOTE }
    })
    return contentChanged ? { ...message, content } : message
  })
  return changed ? { ...body, messages } : body
}

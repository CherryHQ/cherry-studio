/**
 * Wire safety for image references heading to OpenAI-compatible vision endpoints.
 *
 * Strict servers (vLLM, LM Studio, …) only accept `image_url` values whose
 * scheme is http(s), data or file — anything else fails the whole request
 * with HTTP 400 (vLLM: "The URL must be either a HTTP, data or file URL").
 * A single bad reference is then replayed from persisted history on every
 * later turn, bricking the conversation (see #21191 for the same stickiness
 * class). These helpers let every layer normalize-or-drop instead:
 *
 * - message layer (`routeToolResultMedia`): validate tool-result `image-data`
 *   before relocating it into a synthetic user message;
 * - provider layer (`buildOpenAICompatibleConfig.transformRequestBody`):
 *   normalize the serialized OpenAI request body as a last line of defense,
 *   so persisted bad references from any runtime/producer are neutralized on
 *   every request instead of 400ing it.
 *
 * `data:` URLs are passed through untouched except for one cheap head
 * check: when the declared media type is a format whose magic bytes we can
 * sniff (PNG/JPEG/…), the payload head must sniff as *some* recognized
 * image, or the URL is dropped. That catches bytes a producer merely
 * labeled as an image (e.g. an MCP resource claiming `image/png` over the
 * literal bytes `hello`) without re-decoding multi-megabyte payloads per
 * request, and without touching exotic declared formats we cannot sniff.
 * Unknown-but-valid base64 is deliberately NOT normalized: without
 * recognizable image magic bytes it cannot be proven readable, and
 * emitting it would trade a scheme 400 for a decode 400 with the same
 * sticky outcome.
 */

import { parseDataUrl } from '@shared/utils/dataUrl'

/** Schemes an OpenAI-compatible vision endpoint accepts for `image_url`. */
const ACCEPTED_IMAGE_URL_SCHEMES = new Set(['http:', 'https:', 'data:', 'file:'])

const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/** Base64 sniffing needs whole quanta; 16 chars decode to 12 bytes (covers WebP's WEBP tag at offset 8). */
const MAGIC_SNIFF_BASE64_CHARS = 16

/** PNG, JPEG, GIF, WebP, BMP, TIFF magic bytes — the formats screenshots actually arrive in. */
function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  )
    return 'image/tiff'
  // ISO-BMFF still images: `....ftyp<brand>` (avif/avis, heic family, mif1…).
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (['heic', 'heix', 'hevc', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif'].includes(brand))
      return 'image/heic'
  }
  // ICO/CUR: reserved 0x0000, type 1 (icon) or 2 (cursor), count follows.
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00
  )
    return 'image/x-icon'
  return undefined
}

/** Lower-cased `scheme:` prefix, or undefined when the value carries no scheme. */
export function imageUrlScheme(url: string): string | undefined {
  const match = SCHEME_PATTERN.exec(url.trimStart())
  return match ? match[0].toLowerCase() : undefined
}

/** True for the URL shapes an OpenAI-compatible server accepts verbatim. */
export function isWireReadyImageUrl(url: unknown): url is string {
  return typeof url === 'string' && ACCEPTED_IMAGE_URL_SCHEMES.has(imageUrlScheme(url) ?? '')
}

function decodeBase64Head(value: string): Uint8Array | undefined {
  try {
    const head = value.slice(0, MAGIC_SNIFF_BASE64_CHARS)
    // `Buffer.from` is intentionally lenient; strictness is enforced by the
    // alphabet/length gate in `sniffBase64ImageMime`, not by the decoder.
    return new Uint8Array(Buffer.from(head, 'base64'))
  } catch {
    return undefined
  }
}

/** Base64 alphabet (whitespace already stripped); padding-insensitive on purpose:
 * the AI SDK decoders tolerate missing padding, so the message layer must not
 * reject what the wire layer can still normalize. */
function isBase64Alphabet(value: string): boolean {
  return value.length > 0 && STRICT_BASE64_PATTERN.test(value)
}

/** Strict base64: alphabet plus valid padding, as vLLM's decoder requires. */
function isStrictBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && STRICT_BASE64_PATTERN.test(value)
}

/**
 * Best-effort mime for a scheme-less value that must be base64 image bytes.
 * Returns undefined unless the value is strict base64 AND decodes to
 * recognizable image magic — anything else stays unprovable and must be
 * dropped rather than emitted.
 */
export function sniffBase64ImageMime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const compact = value.replace(/\s+/g, '')
  if (!isStrictBase64(compact)) return undefined
  const bytes = decodeBase64Head(compact)
  return bytes ? sniffImageMime(bytes) : undefined
}

/** Declared media types whose payload head we can magic-sniff (see `sniffImageMime`). */
const MAGIC_CHECKED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/x-icon',
  'image/vnd.microsoft.icon'
])

/**
 * Whether a base64 payload is usable under its declared media type. When the
 * declared type is magic-checkable, the payload head must sniff as *some*
 * recognized image — a producer that merely labels arbitrary bytes (an MCP
 * resource claiming `image/png` over `hello`) fails here, while a mislabeled
 * real image (JPEG bytes under `image/png`) still passes because servers
 * decode by bytes, not by label. Declared types we cannot sniff (exotic
 * formats), and undeclared payloads, keep the previous pass-through
 * behavior. Only the head is decoded, so this stays cheap on
 * multi-megabyte payloads, and padding is ignored because the head decode
 * does not depend on it.
 */
export function isUsableDeclaredBase64Image(value: unknown, declaredMime: string | undefined): boolean {
  const mime = declaredMime?.split(';')[0].trim().toLowerCase()
  if (!mime || !MAGIC_CHECKED_IMAGE_MIMES.has(mime)) return true
  if (typeof value !== 'string') return false
  const compact = value.replace(/\s+/g, '')
  if (!isBase64Alphabet(compact)) return false
  const bytes = decodeBase64Head(compact)
  return bytes !== undefined && sniffImageMime(bytes) !== undefined
}

/**
 * Whether tool-result image data is safe to forward as an AI-SDK `image`
 * part. Accepts http(s) URLs (the SDK downloads those) and well-formed
 * `data:` URLs plus non-empty base64; rejects everything that would throw
 * during prompt preparation or that the wire layer would have to drop —
 * empty strings, paths, app-internal references (`cherry-media:`), `file:`
 * URLs (the SDK download validator only allows http(s)/data:, so a `file:`
 * reference would throw before the wire transform ever runs), malformed
 * `data:` URLs without a comma (the SDK throws `InvalidDataContentError`),
 * non-base64 garbage, and base64 payloads whose declared image media type
 * is magic-checkable but whose head sniffs as no recognized image.
 */
export function isUsableToolResultImageData(data: unknown): data is string {
  if (typeof data !== 'string' || data.trim().length === 0) return false
  const compact = data.replace(/\s+/g, '')
  const scheme = imageUrlScheme(compact) ?? ''
  // `data:` URLs must at least be structurally valid: the SDK throws
  // `InvalidDataContentError` when the comma is missing, before the wire
  // transform runs. Base64 payloads only need alphabet validity here —
  // the wire layer re-checks strictly (strict base64 + image magic).
  if (scheme === 'data:') {
    const parsed = parseDataUrl(compact)
    if (!parsed) return false
    if (!parsed.isBase64) return true
    return isBase64Alphabet(parsed.data) && isUsableDeclaredBase64Image(parsed.data, parsed.mediaType)
  }
  // `file:` image strings cannot be supplied by the SDK prompt pipeline
  // (`validateDownloadUrl` rejects non-http(s)/data schemes), so flag them
  // in place instead of relocating them into a user message that would
  // throw on every replay.
  if (scheme === 'file:') return false
  if (scheme === 'http:' || scheme === 'https:') return true
  if (scheme) return false
  return isBase64Alphabet(compact)
}

export type NormalizedImageUrl =
  | { readonly kind: 'keep' }
  | { readonly kind: 'dataUrl'; readonly url: string }
  | { readonly kind: 'drop' }

/**
 * Classify a serialized `image_url.url` for an OpenAI-compatible wire body.
 * `keep` passes http(s)/file URLs and well-formed base64 `data:` URLs through
 * untouched; `dataUrl` carries a normalized `data:` URL for scheme-less
 * base64 image bytes (and for whitespace-canonicalized `data:` URLs, since
 * strict vLLM decoders reject the original spaced payload); `drop` marks
 * everything else (empty, foreign schemes, paths, non-image base64 —
 * including non-image bytes under a magic-checkable image media type —
 * malformed `data:` payloads such as double-prefixed
 * `data:…;base64,data:…` artifacts) for replacement with a text note so one
 * bad part cannot 400 the request — and, because this runs per request,
 * cannot poison later turns either.
 */
export function normalizeImageUrlForOpenAIWire(url: unknown): NormalizedImageUrl {
  if (typeof url !== 'string') return { kind: 'drop' }
  const compact = url.replace(/\s+/g, '')
  if (compact.length === 0) return { kind: 'drop' }
  const scheme = imageUrlScheme(compact) ?? ''
  if (scheme === 'data:') {
    const parsed = parseDataUrl(compact)
    // Non-base64 data URLs (e.g. inline SVG/XML) are left alone: payload
    // validation only applies to base64-declared payloads, whose alphabet can
    // be checked without decoding megabytes per request. Canonicalize
    // whitespace so a spaced payload does not reach a strict decoder.
    if (!parsed?.isBase64) {
      if (!parsed) return { kind: 'drop' }
      return compact !== url ? { kind: 'dataUrl', url: compact } : { kind: 'keep' }
    }
    if (!isStrictBase64(parsed.data)) return { kind: 'drop' }
    // A producer can label arbitrary bytes as an image (an MCP resource
    // claiming `image/png` over `hello`): the SDK serializes that to a
    // well-formed `data:` URL strict decoders then reject on every replay.
    // When the declared type is magic-checkable, require the payload head
    // to sniff as some recognized image; exotic declared types pass
    // through as before. Only the head is decoded, never the full payload.
    if (!isUsableDeclaredBase64Image(parsed.data, parsed.mediaType)) return { kind: 'drop' }
    // Emit the compact (whitespace-free) payload the check validated:
    // strict decoders reject interior spaces, so `keep` must not send the
    // original spaced string. LM Studio multi-image bare-base64 behavior
    // is preserved (see `lmstudio.test.ts`).
    if (compact !== url) return { kind: 'dataUrl', url: compact }
    return { kind: 'keep' }
  }
  if (ACCEPTED_IMAGE_URL_SCHEMES.has(scheme)) return { kind: 'keep' }
  const mime = sniffBase64ImageMime(compact)
  if (!mime) return { kind: 'drop' }
  return { kind: 'dataUrl', url: `data:${mime};base64,${compact}` }
}

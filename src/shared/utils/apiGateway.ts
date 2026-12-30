import { isManagedCherryAiDefaultModel } from '@shared/data/presets/cherryai'

/** Base for Grok's auxiliary Chat Completions client, relative to the authenticated /v1 API. */
export const GROK_SESSION_SUMMARY_PATH = '/agents/grok-build/session-summary'

/** Prefix of every internal and scoped gateway credential; never a user-facing key. */
export const INTERNAL_CREDENTIAL_PREFIX = 'cs-internal-'

/**
 * The origin a client uses to reach the gateway, derived from its bind host.
 * A bind host is not a connect target: `0.0.0.0`/`::` mean "every interface" and must become a
 * loopback address, and an IPv6 literal needs brackets or the URL is malformed.
 */
export function gatewayClientOrigin(host: string, port: number): string {
  const reachable = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return `http://${reachable.includes(':') ? `[${reachable}]` : reachable}:${port}`
}

/**
 * Whether a provider id is an opaque generated identifier (UUID v4 from the
 * custom-provider creation flow) rather than a human-readable registry id.
 * UUID ids are the ones that render as opaque gateway prefixes (`fae1d752-…:model`)
 * and motivate the readable alias below.
 */
export function isUuidLikeProviderId(providerId: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(providerId.trim())
}

/**
 * Separator between the readable name and the owner suffix in a gateway
 * provider slug (`work~fae1d752…`). Reserved: provider ids may not contain
 * it (enforced when a provider is created), so a readable slug can never be
 * claimed as another provider's raw id or force the advertised address to
 * move to a new owner when providers are added.
 */
export const GATEWAY_PROVIDER_SLUG_SEPARATOR = '~'

/**
 * Whether a gateway provider segment is a readable slug (contains the
 * reserved {@link GATEWAY_PROVIDER_SLUG_SEPARATOR}) rather than a raw
 * provider id. The resolver dispatches on this marker so marked segments
 * resolve only through the current slug-map allocation, never exact lookup.
 */
export function isGatewayReadableProviderSegment(segment: string): boolean {
  return segment.includes(GATEWAY_PROVIDER_SLUG_SEPARATOR)
}

/**
 * Slugify a provider display name into a gateway-safe segment: lowercase,
 * non-alphanumeric runs to `-`, no leading/trailing dashes, max 64 chars.
 * Unicode letters/numbers are kept verbatim, so a non-Latin display name
 * (e.g. Chinese) stays human-readable in third-party pickers instead of
 * collapsing every such provider onto the same generic `provider` segment.
 * Never emits `:` or `@`, so the result always round-trips through the
 * first-`:` split and never leaks a hostname-like `@host` suffix.
 */
export function slugifyGatewayProviderSegment(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  // Truncate by code point so a surrogate pair is never split in half.
  const truncated = Array.from(slug).slice(0, 64).join('')
  return truncated || 'provider'
}

/**
 * Human-readable gateway provider segment for a provider record. Stable
 * registry ids (non-UUID, e.g. `openai`, `anthropic`) are returned verbatim so
 * built-in addresses never churn. Opaque UUID ids (manually added providers)
 * resolve to the slugified provider name, the reserved
 * {@link GATEWAY_PROVIDER_SLUG_SEPARATOR}, and the provider's full id without
 * dashes (e.g. `Work Provider` → `work~fae1d7524c88412092424968c74847b2`).
 * The suffix is a pure function of the owner, so adding, disabling, or
 * renaming a sibling never reassigns the address, and no two UUID providers
 * can collide. Renaming the provider itself changes the name part; the
 * legacy raw `providerId:apiModelId` address is the rename-invariant form
 * that keeps routing regardless. A readable segment no provider currently
 * allocates does not resolve by guessing from its owner suffix: ownership
 * of a stale segment cannot be recovered from the current provider
 * population (a segment saved before a rename is indistinguishable from a
 * deleted restored provider's raw address), so it fails closed instead of
 * risking a silent switch to the suffix owner.
 */
export function getGatewayProviderSlug(provider: {
  id: string
  name?: string | null
  presetProviderId?: string | null
}): string {
  if (!isUuidLikeProviderId(provider.id)) return provider.id
  const base = provider.name?.trim() || provider.presetProviderId?.trim() || provider.id
  const slugBase =
    Array.from(slugifyGatewayProviderSegment(base)).slice(0, 31).join('').replace(/-+$/g, '') || 'provider'
  // Preserve the id's case: ids differing only by case are distinct providers
  // (the providers table primary key is case-sensitive), so their suffixes
  // must stay distinct for the suffix lookup to identify exactly one owner.
  const ownerSuffix = provider.id.replace(/-/g, '')
  return `${slugBase}${GATEWAY_PROVIDER_SLUG_SEPARATOR}${ownerSuffix}`
}

/**
 * Deterministic `providerId → slug` map for a provider list. Sorted by id so
 * every process allocates the same way. Allocation is case-sensitive and no
 * allocated slug ever equals another provider's raw id. Raw ids are senior:
 * they were routable before readable slugs existed, so a generated slug that
 * would collide with one is suffixed instead of stealing the raw address.
 * That collision can only involve a raw id containing `~` in a restored
 * pre-validation database (creation rejects `~`). Raw seniority is
 * unconditional — a raw id keeps its exact segment in every snapshot,
 * including after the suffix owner's rename — so neither its legacy address
 * nor its catalog address can change owners on rename. (Reserving a renamed
 * owner's former segment for that owner, by contrast, suffixed the raw-id
 * claimant onto the owner's own previously advertised suffixed variant and
 * swapped the two saved addresses.) The renamed owner's previously
 * advertised suffixed variant is allocated to nobody in the new snapshot
 * and does not resolve: the current population cannot distinguish that
 * history from a deleted raw-id claimant of the same segment, so resolvers
 * fail closed on unallocated readable segments instead of guessing an
 * owner from the suffix. Suffix candidates likewise skip every raw id, so
 * an allocated slug can never be a later-sorting provider's exact raw
 * address either. Allocation also guarantees every provider's raw id
 * resolves to itself (its own allocated slug, or exact lookup), so the
 * legacy segment of a provider is always its raw id.
 */
export function buildGatewayProviderSlugMap(
  providers: Array<{ id: string; name?: string | null; presetProviderId?: string | null }>
): Map<string, string> {
  const sorted = [...providers].sort((a, b) => a.id.localeCompare(b.id))
  const rawIds = new Set(sorted.map((provider) => provider.id))
  const used = new Set<string>()
  const claim = (desired: string, ownId: string): string => {
    let slug = desired
    let counter = 2
    while (used.has(slug) || (rawIds.has(slug) && slug !== ownId)) {
      slug = `${desired}-${counter}`
      counter += 1
    }
    used.add(slug)
    return slug
  }
  const map = new Map<string, string>()
  for (const provider of sorted) {
    if (isUuidLikeProviderId(provider.id)) map.set(provider.id, claim(getGatewayProviderSlug(provider), provider.id))
  }
  for (const provider of sorted) {
    if (!isUuidLikeProviderId(provider.id)) {
      map.set(provider.id, claim(provider.id, provider.id))
    }
  }
  return map
}

/**
 * Split a gateway model address on the first `:` into its provider segment and
 * api model id. Returns `null` when the address has no usable separator.
 * Both the legacy `providerId:apiModelId` and the readable `slug:apiModelId`
 * share this shape; callers map the segment back to a real provider id.
 */
export function parseGatewayModelAddress(address: string): {
  providerSegment: string
  apiModelId: string
} | null {
  const sepIdx = address.indexOf(':')
  if (sepIdx <= 0 || sepIdx >= address.length - 1) return null
  return { providerSegment: address.slice(0, sepIdx), apiModelId: address.slice(sepIdx + 1) }
}

/**
 * Build the gateway-addressable model id the gateway routes expect: `providerId:apiModelId`
 * (single colon, `apiModelId` — NOT the `::`-separated internal `UniqueModelId`). The gateway
 * splits on the first `:` (see `apiGateway/proxyStream.ts`) and advertises the same shape from
 * `/v1/models` (see `apiGateway/utils/models.ts`), so both the CLI-config writer and the in-app
 * Claude Code runtime must format ids identically. CherryAI managed default models are not
 * routable through the gateway and throw, mirroring the gateway's own guard.
 */
export function formatGatewayModelId(providerId: string, apiModelId: string): string {
  // The single-colon format cannot round-trip a provider id that itself contains ':' —
  // the gateway would split "corp:west:model" at the first ':' and route to "corp".
  // Fail loudly rather than emit an address that silently targets the wrong provider.
  if (providerId.includes(':')) {
    throw new Error(`Provider id "${providerId}" contains ":" and cannot be addressed through the API gateway`)
  }
  if (isManagedCherryAiDefaultModel(providerId, apiModelId)) {
    throw new Error('CherryAI managed default model is not available through the API gateway')
  }
  return `${providerId}:${apiModelId}`
}

/**
 * Sentinel suffix on the gateway model id handed to gemini-cli (`--model` and
 * `settings.model.name`). gemini-cli normalizes model names it thinks are its own:
 * its `resolveModel` rewrites anything satisfying `endsWith("flash")` (or equal to
 * aliases like `flash`/`auto`) to a default Gemini model, which corrupts any
 * `providerId:apiModelId` address whose model happens to end in "flash" (e.g.
 * `agent/deepseek-v4-flash` → sent as `gemini-3.5-flash`). The suffix makes the
 * string unrecognizable to those checks and rides along verbatim in the request
 * URL; the gateway's Gemini route (and the CLI-config connection readback) strip
 * exactly one trailing sentinel via {@link stripGeminiGatewayModelSuffix}.
 *
 * The suffix is RESERVED: a real gateway model id may not end with it (see
 * {@link isReservedGeminiGatewayModelId}). The gemini `/v1beta/models` list omits
 * such ids and the route rejects them, so a listed model always round-trips to the
 * same address once the suffix is stripped.
 */
export const GEMINI_GATEWAY_MODEL_SUFFIX = '@cherry'

/** {@link formatGatewayModelId} plus the gemini-cli sentinel suffix (see above). */
export function formatGeminiGatewayModelId(providerId: string, apiModelId: string): string {
  return `${formatGatewayModelId(providerId, apiModelId)}${GEMINI_GATEWAY_MODEL_SUFFIX}`
}

/** Undo {@link formatGeminiGatewayModelId}: strip one trailing sentinel, if present. */
export function stripGeminiGatewayModelSuffix(model: string): string {
  return model.endsWith(GEMINI_GATEWAY_MODEL_SUFFIX) ? model.slice(0, -GEMINI_GATEWAY_MODEL_SUFFIX.length) : model
}

/**
 * A gateway model id is RESERVED — not routable through the Gemini `/v1beta` dialect —
 * when it ends with {@link GEMINI_GATEWAY_MODEL_SUFFIX}: the route strips exactly one
 * such suffix, so it cannot tell Cherry's sentinel apart from a real id that happens to
 * end in `@cherry`. The models list omits these and the route rejects them, keeping
 * list→request round-trips unambiguous. No real provider model ends in this marker.
 */
export function isReservedGeminiGatewayModelId(id: string): boolean {
  return id.endsWith(GEMINI_GATEWAY_MODEL_SUFFIX)
}

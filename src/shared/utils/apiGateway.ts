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
 * resolve through the slug map before any exact raw-id lookup.
 */
export function isGatewayReadableProviderSegment(segment: string): boolean {
  return segment.includes(GATEWAY_PROVIDER_SLUG_SEPARATOR)
}

/**
 * Slugify a provider display name into a gateway-safe segment: lowercase,
 * non-alphanumerics to `-`, no leading/trailing dashes, max 64 chars. Never
 * emits `:` or `@`, so the result always round-trips through the first-`:`
 * split and never leaks a hostname-like `@host` suffix.
 */
export function slugifyGatewayProviderSegment(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'provider'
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
 * legacy raw `providerId:apiModelId` address keeps routing regardless, and
 * resolvers additionally accept a stale name prefix via
 * {@link findGatewayProviderIdByReadableSegmentOwner}.
 */
export function getGatewayProviderSlug(provider: {
  id: string
  name?: string | null
  presetProviderId?: string | null
}): string {
  if (!isUuidLikeProviderId(provider.id)) return provider.id
  const base = provider.name?.trim() || provider.presetProviderId?.trim() || provider.id
  const slugBase = slugifyGatewayProviderSegment(base).slice(0, 31).replace(/-+$/g, '') || 'provider'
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
 * advertised suffixed variant is allocated to nobody in the new snapshot;
 * resolvers recover it through the owner-suffix fallback after stripping
 * the allocation counter, which is permitted only while the unsuffixed
 * base remains a current raw id (see
 * {@link findGatewayProviderIdByReadableSegmentOwner}). Suffix candidates
 * likewise skip every raw id, so an allocated slug can never be a
 * later-sorting provider's exact raw address either.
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
 * Find the provider id encoded by a readable segment's owner suffix — the
 * part after the last {@link GATEWAY_PROVIDER_SLUG_SEPARATOR}, which
 * {@link getGatewayProviderSlug} emits as the owner's full id without
 * dashes. The name prefix before it is advisory only in the sense that it
 * may be stale after the owner is renamed, but it must still be in the form
 * slug generation emits (a slugified name piece): a prefix slug generation
 * could never produce (e.g. containing `_` or uppercase) was never an
 * advertised readable segment, so a restored raw id with such a prefix is
 * not stolen by suffix resemblance. The suffix match is case-exact: ids
 * differing only by case are distinct providers, and folding case here
 * could hand a renamed provider's saved address to its case-variant
 * sibling. Callers combine this with the slug-map allocation: an allocated
 * slug owner always wins first; this suffix owner applies only when no
 * provider currently allocates the segment (a stale pre-rename spelling).
 * A segment allocated under a collision counter (`<base>-2`) carries the
 * counter after the owner suffix; stripping it recovers the owner of the
 * suffixed variant a provider advertised before a rename freed it — while a
 * provider whose raw id is that suffixed variant still wins through its
 * allocation, which callers check first. Stripping is allowed only while
 * the unsuffixed base segment is still some current provider's raw id:
 * allocation only ever produces a counter variant when the base collides
 * with a raw id (natural slugs are unique per owner), so a suffixed segment
 * whose base no current provider owns as a raw id was never this owner's
 * allocation — it may have been a since-deleted provider's own raw address,
 * and handing it to the suffix owner would silently switch endpoints.
 * Returns `undefined` rather than guessing when the segment does not carry
 * a plausible slugified prefix plus a full dashless-UUID suffix matching
 * exactly one stored id spelling.
 */
export function findGatewayProviderIdByReadableSegmentOwner(
  segment: string,
  providerIds: Iterable<string>
): string | undefined {
  const sepIdx = segment.lastIndexOf(GATEWAY_PROVIDER_SLUG_SEPARATOR)
  if (sepIdx <= 0) return undefined
  const prefix = segment.slice(0, sepIdx)
  if (prefix !== slugifyGatewayProviderSegment(prefix).slice(0, 31).replace(/-+$/g, '')) return undefined
  const ids = [...providerIds]
  const rawSuffix = segment.slice(sepIdx + 1)
  const suffixed = rawSuffix.match(/^([0-9a-fA-F]{32})-(\d+)$/)
  let ownerSuffix = rawSuffix
  if (suffixed) {
    // Allocation counters start at 2, and the unsuffixed base must still be
    // a current raw id (see above) for this segment to have ever been the
    // suffix owner's allocated variant.
    if (Number(suffixed[2]) < 2) return undefined
    if (!ids.includes(`${prefix}${GATEWAY_PROVIDER_SLUG_SEPARATOR}${suffixed[1]}`)) return undefined
    ownerSuffix = suffixed[1]
  }
  if (!/^[0-9a-fA-F]{32}$/.test(ownerSuffix)) return undefined
  for (const providerId of ids) {
    if (isUuidLikeProviderId(providerId) && providerId.replace(/-/g, '') === ownerSuffix) {
      return providerId
    }
  }
  return undefined
}

/**
 * Provider segment for the legacy (rename-invariant) gateway address of a
 * provider, given the current slug allocation. Normally the raw provider
 * id itself. The exceptions mirror the catalog's `legacyId` rule: when the
 * raw segment would resolve to another provider — because another
 * provider's allocated slug equals it, or because its full-id owner suffix
 * names a different provider (a restored pre-validation raw id colliding
 * with a readable slug) — the provider's own allocated slug is used
 * instead, which for such a raw id is its exact segment under unconditional
 * raw seniority. Long-lived
 * internal consumers (DeepSeek Harness sessions) address models through
 * this segment so a provider rename can never strand a running session on
 * an address nobody advertises anymore.
 */
export function getGatewayLegacyProviderSegment(providerId: string, slugMap: Map<string, string>): string {
  const suffixOwnerId = findGatewayProviderIdByReadableSegmentOwner(providerId, slugMap.keys())
  if (suffixOwnerId && suffixOwnerId !== providerId) return slugMap.get(providerId) ?? providerId
  // Case-sensitive, like the providers table key: another provider's slug
  // equal to this raw id (exact spelling) would win resolution for it.
  for (const [ownerId, slug] of slugMap) {
    if (slug === providerId && ownerId !== providerId) {
      return slugMap.get(providerId) ?? providerId
    }
  }
  return providerId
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

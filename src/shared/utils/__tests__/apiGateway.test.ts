import { describe, expect, it } from 'vitest'

import {
  antigravityGatewayModel,
  normalizeAntigravityModelPath
} from '@cherrystudio/agent-runtime-antigravity-acp/terminal'
import { CHERRYAI_DEFAULT_MODEL_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import {
  buildGatewayProviderSlugMap,
  formatGatewayModelId,
  gatewayClientOrigin,
  getGatewayProviderSlug,
  isGatewayReadableProviderSegment,
  isUuidLikeProviderId,
  parseGatewayModelAddress,
  slugifyGatewayProviderSegment
} from '@shared/utils/apiGateway'

/** The gateway proxy's parse side (proxyStream.ts): split on the FIRST ':'. */
function parseByFirstColon(gatewayModelId: string): { providerId: string; modelId: string } {
  const sepIdx = gatewayModelId.indexOf(':')
  return { providerId: gatewayModelId.slice(0, sepIdx), modelId: gatewayModelId.slice(sepIdx + 1) }
}

describe('formatGatewayModelId', () => {
  it('formats "providerId:apiModelId" and round-trips through the first-colon split', () => {
    const id = formatGatewayModelId('deepseek', 'deepseek-chat')
    expect(id).toBe('deepseek:deepseek-chat')
    expect(parseByFirstColon(id)).toEqual({ providerId: 'deepseek', modelId: 'deepseek-chat' })
  })

  it('round-trips an apiModelId that itself contains ":"', () => {
    const id = formatGatewayModelId('vertexai', 'publishers/google:gemini-2.5-pro')
    expect(parseByFirstColon(id)).toEqual({ providerId: 'vertexai', modelId: 'publishers/google:gemini-2.5-pro' })
  })

  it('rejects a provider id containing ":" — the first-colon split would route it to the wrong provider', () => {
    // "corp:west" + "model" would format to "corp:west:model" and parse back as provider "corp".
    expect(() => formatGatewayModelId('corp:west', 'model')).toThrow(/cannot be addressed/)
  })

  it('rejects the CherryAI managed default model (mirrors the gateway guard)', () => {
    expect(() => formatGatewayModelId(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID)).toThrow(/CherryAI/)
  })

  it('formats a colon address for a provider id containing the Antigravity separator', () => {
    // That separator only makes an address ambiguous in Antigravity's path form, so the
    // constraint belongs to that producer — the colon address here round-trips fine.
    const id = formatGatewayModelId('team/models/west', 'gemini-2.5-pro')
    expect(parseByFirstColon(id)).toEqual({ providerId: 'team/models/west', modelId: 'gemini-2.5-pro' })
  })

  it('round-trips an apiModelId that itself contains the Antigravity separator', () => {
    const id = formatGatewayModelId('provider-a', 'models/gemini-flash')
    const native = antigravityGatewayModel(id)
    expect(native).toBe('gemini-api://provider-a/models/models/gemini-flash')
    expect(normalizeAntigravityModelPath(native.slice('gemini-api://'.length))).toBe(id)
  })
})

describe('gatewayClientOrigin', () => {
  it('maps wildcard binds to a reachable loopback address', () => {
    // A bind host is not a connect target: a CLI subprocess handed 0.0.0.0 has no host to dial.
    expect(gatewayClientOrigin('0.0.0.0', 23333)).toBe('http://127.0.0.1:23333')
    expect(gatewayClientOrigin('::', 23333)).toBe('http://[::1]:23333')
  })

  it('brackets an IPv6 literal so the URL parses', () => {
    expect(() => new URL(gatewayClientOrigin('fe80::1', 23333))).not.toThrow()
    expect(gatewayClientOrigin('fe80::1', 23333)).toBe('http://[fe80::1]:23333')
  })

  it('leaves an ordinary host untouched', () => {
    expect(gatewayClientOrigin('127.0.0.1', 23333)).toBe('http://127.0.0.1:23333')
    expect(gatewayClientOrigin('localhost', 8080)).toBe('http://localhost:8080')
  })
})

describe('gateway provider slugs (#27432)', () => {
  it('detects opaque UUID provider ids', () => {
    expect(isUuidLikeProviderId('fae1d752-4c88-4120-9242-4968c74847b2')).toBe(true)
    expect(isUuidLikeProviderId('openai')).toBe(false)
    expect(isUuidLikeProviderId('cherryai-subscription')).toBe(false)
  })

  it('slugifies display names into gateway-safe segments without ":" or "@"', () => {
    expect(slugifyGatewayProviderSegment('Work Provider')).toBe('work-provider')
    expect(slugifyGatewayProviderSegment('mlx-serve')).toBe('mlx-serve')
    const slug = slugifyGatewayProviderSegment('My Provider @home!')
    expect(slug).not.toContain(':')
    expect(slug).not.toContain('@')
    expect(slug).toBe('my-provider-home')
  })

  // Fault evidence: an ASCII-only slugifier reduces an entirely Chinese
  // display name to the generic `provider` fallback, so every such provider
  // advertises `provider~<uuid>:<model>` — the raw UUID (as suffix) is again
  // the only distinguishing text in a third-party picker (#27432 AC1).
  it('keeps non-Latin display names readable instead of collapsing to the generic fallback', () => {
    expect(slugifyGatewayProviderSegment('本地工作室')).toBe('本地工作室')
    expect(slugifyGatewayProviderSegment('我的 Provider @home')).toBe('我的-provider-home')
    expect(slugifyGatewayProviderSegment('Café Déjà')).toBe('café-déjà')
    // Decomposed accents keep their combining mark instead of losing it.
    expect(slugifyGatewayProviderSegment('Café')).toBe('café')
    expect(getGatewayProviderSlug({ id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: '本地工作室' })).toBe(
      '本地工作室~fae1d7524c88412092424968c74847b2'
    )
  })

  it('gives two Chinese-named UUID providers distinct readable segments', () => {
    const map = buildGatewayProviderSlugMap([
      { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: '本地工作室' },
      { id: '0ae1d752-4c88-4120-9242-4968c74847b2', name: '云端工作室' }
    ])
    expect(map.get('fae1d752-4c88-4120-9242-4968c74847b2')).toBe('本地工作室~fae1d7524c88412092424968c74847b2')
    expect(map.get('0ae1d752-4c88-4120-9242-4968c74847b2')).toBe('云端工作室~0ae1d7524c88412092424968c74847b2')
  })

  it('keeps stable registry ids verbatim and binds UUID slugs to their owner', () => {
    expect(getGatewayProviderSlug({ id: 'openai', name: 'OpenAI' })).toBe('openai')
    expect(getGatewayProviderSlug({ id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work Provider' })).toBe(
      'work-provider~fae1d7524c88412092424968c74847b2'
    )
  })

  it('never shadows a raw id: a custom "OpenAI" keeps its owner suffix', () => {
    const map = buildGatewayProviderSlugMap([
      { id: 'openai', name: 'OpenAI' },
      { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'OpenAI' }
    ])
    expect(map.get('openai')).toBe('openai')
    expect(map.get('fae1d752-4c88-4120-9242-4968c74847b2')).toBe('openai~fae1d7524c88412092424968c74847b2')
  })

  it('reserves UUID-form raw ids before assigning readable aliases', () => {
    const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const map = buildGatewayProviderSlugMap([
      { id: otherId, name: 'Other', presetProviderId: null },
      { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: otherId }
    ])
    expect(map.get('fae1d752-4c88-4120-9242-4968c74847b2')).not.toBe(otherId)
  })

  it('detects readable segments by the reserved separator', () => {
    expect(isGatewayReadableProviderSegment('work~fae1d7524c88412092424968c74847b2')).toBe(true)
    expect(isGatewayReadableProviderSegment('openai')).toBe(false)
    expect(isGatewayReadableProviderSegment('fae1d752-4c88-4120-9242-4968c74847b2')).toBe(false)
  })

  // Raw ids are senior to generated slugs: a restored pre-validation raw id
  // equal to a UUID provider's would-be slug was routable as an exact raw
  // address before readable slugs existed, so the generated slug is suffixed
  // instead of stealing that address. (Creation rejects `~`, so this only
  // arises when both providers coexist in a restored database.)
  it('suffixes a generated slug that collides with a restored raw id', () => {
    const owner = { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work' }
    const advertised = 'work~fae1d7524c88412092424968c74847b2'
    expect(buildGatewayProviderSlugMap([owner]).get(owner.id)).toBe(advertised)

    const claimant = { id: advertised, name: 'Claimant' }
    const map = buildGatewayProviderSlugMap([owner, claimant])
    expect(map.get(owner.id)).toBe(`${advertised}-2`)
    expect(map.get(claimant.id)).toBe(advertised)
  })

  it('never moves an existing slug when an earlier-sorting sibling is added', () => {
    const existing = { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work' }
    const before = buildGatewayProviderSlugMap([existing]).get(existing.id)
    const earlierSibling = { id: '0ae1d752-4c88-4120-9242-4968c74847b2', name: 'Work' }
    const map = buildGatewayProviderSlugMap([existing, earlierSibling])
    expect(map.get(existing.id)).toBe(before)
    // Same name and same first UUID segment still produce distinct slugs:
    // the suffix is the owner's full id, not a short prefix.
    expect(map.get(earlierSibling.id)).toBe('work~0ae1d7524c88412092424968c74847b2')
    expect(map.get(earlierSibling.id)).not.toBe(before)
  })

  // Fault evidence: with a restored claimant present before the rename, the
  // catalog advertises the claimant at its raw segment and the owner at the
  // suffixed variant. Reserving the owner's former segment for the owner
  // after the rename (suffixed claimant) swapped both saved addresses.
  // Raw seniority is unconditional instead — the claimant keeps its exact
  // segment in every snapshot. The owner's previously advertised suffixed
  // variant is allocated to nobody after the rename and must not resolve by
  // owner suffix: the same segment could be a deleted provider's raw id
  // (see the chain test below), so it fails closed and clients use the
  // legacy raw-id address or re-copy the current catalog address.
  it('keeps the claimant segment on rename and leaves the freed owner variant unallocated', () => {
    const ownerId = 'fae1d752-4c88-4120-9242-4968c74847b2'
    const claimantSegment = 'work~fae1d7524c88412092424968c74847b2'
    const before = buildGatewayProviderSlugMap([
      { id: ownerId, name: 'Work' },
      { id: claimantSegment, name: 'Claimant' },
      { id: 'openai' }
    ])
    const savedOwnerSegment = before.get(ownerId)
    const savedClaimantSegment = before.get(claimantSegment)
    expect(savedClaimantSegment).toBe(claimantSegment)
    expect(savedOwnerSegment).toBe(`${claimantSegment}-2`)

    const after = buildGatewayProviderSlugMap([
      { id: ownerId, name: 'Studio' },
      { id: claimantSegment, name: 'Claimant' },
      { id: 'openai' }
    ])
    expect(after.get(ownerId)).toBe('studio~fae1d7524c88412092424968c74847b2')
    // The claimant's saved segment is still allocated to the claimant; the
    // owner's saved suffixed variant is allocated to nobody after the rename.
    expect(after.get(claimantSegment)).toBe(claimantSegment)
    expect([...after].find(([, slug]) => slug === savedOwnerSegment)).toBeUndefined()
  })

  // Same rename replay with the suffixed variant also claimed as a raw id:
  // the owner is advertised at `-3`, and after the rename `-2` stays with
  // its raw claimant while `-3` is allocated to nobody (fail closed).
  it('keeps a chain of restored claimants stable across an owner rename', () => {
    const ownerId = 'fae1d752-4c88-4120-9242-4968c74847b2'
    const base = 'work~fae1d7524c88412092424968c74847b2'
    const providersFor = (ownerName: string) => [
      { id: ownerId, name: ownerName },
      { id: base, name: 'Claimant' },
      { id: `${base}-2`, name: 'Claimant Two' }
    ]
    const before = buildGatewayProviderSlugMap(providersFor('Work'))
    expect(before.get(ownerId)).toBe(`${base}-3`)
    expect(before.get(base)).toBe(base)
    expect(before.get(`${base}-2`)).toBe(`${base}-2`)

    const after = buildGatewayProviderSlugMap(providersFor('Studio'))
    expect(after.get(ownerId)).toBe('studio~fae1d7524c88412092424968c74847b2')
    expect(after.get(base)).toBe(base)
    expect(after.get(`${base}-2`)).toBe(`${base}-2`)
    expect([...after].find(([, slug]) => slug === `${base}-3`)).toBeUndefined()
  })

  // Fault evidence: a restored claimant whose raw id is the suffixed variant
  // (`work~<studio's full id>-2`) advertises that segment itself. Deleting
  // the claimant must make its saved address fail, not silently switch to
  // the suffix owner (Studio): the segment becomes unallocated and no
  // suffix guessing may hand it to Studio, which never allocated it.
  it('does not hand a deleted claimant suffixed address to the suffix owner', () => {
    const ownerId = 'fae1d752-4c88-4120-9242-4968c74847b2'
    const claimantId = 'work~fae1d7524c88412092424968c74847b2-2'
    const before = buildGatewayProviderSlugMap([
      { id: ownerId, name: 'Studio' },
      { id: claimantId, name: 'Claimant' }
    ])
    expect(before.get(claimantId)).toBe(claimantId)
    const savedClaimantSegment = before.get(claimantId) as string

    const after = buildGatewayProviderSlugMap([{ id: ownerId, name: 'Studio' }])
    expect(after.get(ownerId)).toBe('studio~fae1d7524c88412092424968c74847b2')
    expect([...after].find(([, slug]) => slug === savedClaimantSegment)).toBeUndefined()
  })

  // Provider ids are case-sensitive distinct records, so allocation and
  // suffix matching are case-exact: a case-variant claimant id (restored
  // database) keeps its exact raw segment and never resolves by suffix
  // resemblance to the lowercase owner. Its uppercase prefix is also not a
  // form slug generation emits, so the suffix fallback refuses it.
  it('keeps a case-variant claimant on its exact raw segment', () => {
    const owner = { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work' }
    const claimantId = 'WORK~FAE1D7524C88412092424968C74847B2'
    const map = buildGatewayProviderSlugMap([owner, { id: claimantId, name: 'Claimant' }])
    expect(map.get(owner.id)).toBe('work~fae1d7524c88412092424968c74847b2')
    expect(map.get(claimantId)).toBe(claimantId)
  })

  // A restored raw id whose suffix matches a UUID owner but whose prefix
  // slug generation could never emit (`qa_team` — slugification produces
  // `qa-team`) was never that owner's advertised segment. It keeps its exact
  // raw allocation instead of being reserved for / routed to the suffix owner.
  it('keeps a raw id with a non-slugified prefix on its exact segment', () => {
    const owner = { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'QA Team' }
    const claimantId = 'qa_team~fae1d7524c88412092424968c74847b2'
    const map = buildGatewayProviderSlugMap([owner, { id: claimantId, name: 'Claimant' }])
    expect(map.get(owner.id)).toBe('qa-team~fae1d7524c88412092424968c74847b2')
    expect(map.get(claimantId)).toBe(claimantId)
  })

  // Two UUID providers whose ids differ only by case are distinct records.
  // The suffix keeps the id's case, so their allocated slugs stay distinct;
  // after the uppercase provider is renamed, its previous segment is
  // allocated to nobody rather than resolving by suffix to either sibling.
  it('keeps case-variant UUID owners on distinct exact-case slugs', () => {
    const lower = { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Alpha' }
    const upper = { id: 'FAE1D752-4C88-4120-9242-4968C74847B2', name: 'Beta' }
    const before = buildGatewayProviderSlugMap([lower, upper])
    expect(before.get(lower.id)).toBe('alpha~fae1d7524c88412092424968c74847b2')
    expect(before.get(upper.id)).toBe('beta~FAE1D7524C88412092424968C74847B2')
    const savedUpperAddress = before.get(upper.id) as string

    const renamedUpper = { ...upper, name: 'Alpha' }
    const after = buildGatewayProviderSlugMap([lower, renamedUpper])
    expect(after.get(upper.id)).toBe('alpha~FAE1D7524C88412092424968C74847B2')
    expect(after.get(lower.id)).toBe('alpha~fae1d7524c88412092424968c74847b2')
    expect([...after].find(([, slug]) => slug === savedUpperAddress)).toBeUndefined()
  })

  // Allocation is case-sensitive and raw-senior in the suffix step too: no
  // provider's allocated or legacy segment may equal another provider's raw
  // id, even when a `-2` claim suffix would land on one.
  it('never allocates a segment equal to another provider raw id (corp case variants)', () => {
    const providers = [
      { id: 'corp', name: 'corp' },
      { id: 'Corp', name: 'Corp' },
      { id: 'Corp-2', name: 'Corp-2' }
    ]
    const map = buildGatewayProviderSlugMap(providers)
    expect(map.get('corp')).toBe('corp')
    expect(map.get('Corp')).toBe('Corp')
    expect(map.get('Corp-2')).toBe('Corp-2')
  })

  it('parses a gateway address on the first colon', () => {
    expect(parseGatewayModelAddress('work-provider:Qwen3-32B')).toEqual({
      providerSegment: 'work-provider',
      apiModelId: 'Qwen3-32B'
    })
    expect(parseGatewayModelAddress('vertexai:publishers/google:gemini-2.5-pro')).toEqual({
      providerSegment: 'vertexai',
      apiModelId: 'publishers/google:gemini-2.5-pro'
    })
    expect(parseGatewayModelAddress('no-separator')).toBeNull()
  })
})

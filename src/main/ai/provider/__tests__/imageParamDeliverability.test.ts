import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { CANONICAL_PARAM_KEY, resolveImageGenerationSupport, wireName } from '@cherrystudio/provider-registry'
import {
  readModelRegistry,
  readProviderModelRegistry,
  readProviderRegistry
} from '@cherrystudio/provider-registry/node'
import { MODEL_CAPABILITY } from '@shared/data/types/model'
import type { AuthConfig } from '@shared/data/types/provider'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { nativeBindingFor, type NativeParamKey } from '../../utils/aiSdkNativeBindings'
import { bindNativeImageTarget, createNativeImageTransport } from '../custom/imageTransportRegistry'
import type { WireProfile } from '../custom/wire/wireProfile'
import { resolveImageExecutionTarget } from '../imageExecutionTarget'
import { resolveSdkImageConfig } from '../imageSdk'
import { imageCapabilityCases } from './imageCatalogFixtures'

// This is adapter reachability, not field consumption: passthrough and a transport bag can still drop parameters.
// Actual HTTP encoding and response acceptance belong to the source-cited protocol tests.

// providerToAiSdkConfig reads the rotated API key (and Vertex/Bedrock auth) off the
// direct-import ProviderService singleton; mock it so the builders run without a DB.
const { resolveApiKeyMock, getAuthConfigMock, getByProviderIdMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(() => ({ value: 'sk-test', apiKeySelection: { attribution: 'unknown' as const } })),
  // Vertex refuses to build without iam-gcp credentials; supply a stub so its rows run.
  getAuthConfigMock: vi.fn<(providerId: string) => AuthConfig | null>(() => ({
    type: 'iam-gcp',
    project: 'p',
    location: 'us-central1'
  })),
  getByProviderIdMock: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getAuthConfig: getAuthConfigMock,
    getByProviderId: getByProviderIdMock
  }
}))

// ── Registry data (the declaration layer) ──

const dataDir = resolve(process.cwd(), 'packages/provider-registry/data')
const providers = readProviderRegistry(resolve(dataDir, 'providers.json')).providers
const presetModels = readModelRegistry(resolve(dataDir, 'models.json')).models
const overrides = readProviderModelRegistry(resolve(dataDir, 'provider-models.json')).overrides

const providerById = new Map(providers.map((p) => [p.id, p]))
const presetById = new Map(presetModels.map((m) => [m.id, m]))

const declarations = overrides.flatMap((override) => {
  if (override.disabled) return []
  const support = resolveImageGenerationSupport(presetById.get(override.modelId) ?? null, override)
  const provider = providerById.get(override.providerId)
  if (!support || !provider) return []
  return imageCapabilityCases(support).map(({ operation, hasImages, capability }) => ({
    override,
    provider,
    operation,
    hasImages,
    support,
    capability,
    keys: Object.values(CANONICAL_PARAM_KEY).filter((key) => capability.supports[key] !== undefined)
  }))
})

// ── Deliverability ──

/** Canonical keys the renderer resolves before the request reaches main. */
const RENDERER_ONLY_KEYS = new Set([
  // A width/height pair the paintings form folds into the native `size` (`WxH`)
  // before dispatching — see renderer `canonicalGenerate.ts`.
  'customSize'
])

function profileCovers(profile: WireProfile, key: string): boolean {
  return (profile.forward ?? []).includes(key as never) || key in (profile.fields ?? {})
}

/** Resolve a declaration through the real production path — no resolution logic here. */
async function resolveSdkConfig({ override, provider, support, operation, capability }: (typeof declarations)[number]) {
  const connection = makeProvider({
    id: provider.id,
    defaultChatEndpoint: provider.defaultChatEndpoint ?? undefined,
    endpointConfigs: provider.endpointConfigs
  })
  const model = makeModel({
    id: `${override.providerId}::${override.modelId}`,
    apiModelId: override.apiModelId ?? override.modelId,
    providerId: override.providerId,
    capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
    endpointTypes: override.endpointTypes,
    imageGeneration: support
  })
  const target = resolveImageExecutionTarget(connection, model, operation, { kind: 'supported', capability })
  if (target.kind === 'unavailable') throw new Error(target.message)
  const { sdkConfig } = await resolveSdkImageConfig(connection, model, target, undefined)
  return { sdkConfig, target }
}

describe('served registry image params reach an adapter input', () => {
  it.each(declarations)(
    '$override.providerId / $override.modelId ($operation, images=$hasImages)',
    async (declaration) => {
      const { keys } = declaration
      const { sdkConfig, target } = await resolveSdkConfig(declaration)

      // Receiving a bag proves reachability only; it does not prove that the terminal builder reads each key.
      const registration = sdkConfig.imageWireRegistration
      const hasTransport = target.scheduling === 'job'
      if (target.scheduling === 'job') {
        await createNativeImageTransport(bindNativeImageTarget(target.protocol, sdkConfig))
      }
      const profiles = [registration.profile, ...(registration.also ?? []).map((a) => a.profile)]

      const undeliverable = keys.filter(
        (key) =>
          !RENDERER_ONLY_KEYS.has(key) &&
          !hasTransport &&
          !registration.passthrough &&
          !nativeBindingFor(key) &&
          !profiles.some((profile) => profileCovers(profile, key))
      )

      expect(undeliverable, `no wire route for SDK provider ${sdkConfig.providerId}`).toEqual([])
    }
  )
})

/**
 * Fields `@ai-sdk/openai-compatible` writes into the image body itself, BEFORE spreading
 * the passthrough bag: `{ model, prompt, n, size, ...args }` — args last, so it wins.
 */
const OPENAI_COMPAT_OWNED_BODY_FIELDS = new Set(['model', 'prompt', 'n', 'size'])

/** The canonical key `AI_SDK_NATIVE_BINDINGS` routes into each owned field. */
const NATIVE_KEY_BY_OWNED_FIELD: Record<string, NativeParamKey | undefined> = { n: 'numImages', size: 'size' }

/**
 * The other half of the contract: a `passthrough: 'wire'` body IS the HTTP body, so a
 * declared key whose catalog wire name collides with a field the SDK already wrote
 * OVERWRITES it rather than adding to it — the control silently wins over the native
 * param, which is the #17394 failure mode with the arrow reversed.
 *
 * `imageResolution` is the live hazard (catalog wire name `size`). No model declares it
 * alongside the native `size` today, so this passes; it fails the day one does.
 */
describe('wire-passthrough bodies do not shadow a native AI SDK field', () => {
  it('no declared key overwrites a body field the SDK writes itself', async () => {
    const offenders: string[] = []

    for (const declaration of declarations) {
      const { sdkConfig } = await resolveSdkConfig(declaration)
      if (sdkConfig.imageWireRegistration.passthrough !== 'wire') continue

      const { keys } = declaration
      const shadowing = keys.filter((key) => {
        if (nativeBindingFor(key)) return false // native keys are routed, never in the bag
        const field = wireName(key)
        if (!OPENAI_COMPAT_OWNED_BODY_FIELDS.has(field)) return false
        // `model`/`prompt` are always written, so any collision is real; `n`/`size` only
        // carry a value when the model also declares the native key.
        const nativeKey = NATIVE_KEY_BY_OWNED_FIELD[field]
        return nativeKey === undefined || keys.includes(nativeKey)
      })

      if (shadowing.length > 0) {
        const { override, operation, hasImages } = declaration
        offenders.push(
          `${override.providerId}/${override.modelId} (${operation}, images=${hasImages}): ${shadowing.join(', ')}`
        )
      }
    }

    expect(offenders).toEqual([])
  })
})

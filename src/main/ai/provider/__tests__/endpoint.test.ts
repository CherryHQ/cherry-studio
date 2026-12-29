import { describe, expect, it } from 'vitest'

import { appProviderIds } from '@main/ai/types'
import {
  materializeGatewayModel,
  readGatewayRequest,
  resolveGatewayRequest
} from '@main/features/apiGateway/gatewayRequest'
import { createUniqueModelId, ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveModalityEndpoint,
  resolveProviderOptionsKey,
  resolveProviderVariant,
  resolveWireModelId
} from '../endpoint'

const ENDPOINT_TYPES_USED = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
] as const

describe('resolveWireModelId', () => {
  // `@ai-sdk/google` matches its feature allowlists (googleSearch, urlContext, …)
  // against the exact id, so a `models/`-prefixed id — how Gemini's /models listing
  // names them, still present on rows synced before ingestion stripped it — silently
  // drops every provider-native tool from the request.
  it('strips the Gemini listing prefix on the google endpoint', () => {
    const model = makeModel({
      id: 'gemini::models/gemini-flash-latest',
      providerId: 'gemini',
      apiModelId: 'models/gemini-flash-latest'
    })
    expect(resolveWireModelId(model, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).toBe('gemini-flash-latest')
  })

  it('leaves other endpoints and unprefixed ids untouched', () => {
    const prefixed = makeModel({
      id: 'custom::models/foo',
      providerId: 'custom',
      apiModelId: 'models/foo'
    })
    expect(resolveWireModelId(prefixed, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('models/foo')

    const plain = makeModel({ id: 'gemini::gemini-3-pro', providerId: 'gemini', apiModelId: 'gemini-3-pro' })
    expect(resolveWireModelId(plain, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).toBe('gemini-3-pro')
  })

  it('falls back to the unique-id suffix when apiModelId is absent', () => {
    const model = makeModel({ id: 'gemini::gemini-flash-latest', providerId: 'gemini' })
    expect(resolveWireModelId(model, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).toBe('gemini-flash-latest')
  })
})

describe('resolveProviderOptionsKey', () => {
  it.each(['google-vertex', 'google-vertex-anthropic', 'google-vertex-maas'])(
    'maps the %s runtime adapter to the Vertex provider-options namespace',
    (providerId) => {
      expect(resolveProviderOptionsKey(providerId)).toBe('vertex')
    }
  )

  it('preserves provider ids whose runtime namespace matches their registration', () => {
    expect(resolveProviderOptionsKey('openai')).toBe('openai')
  })

  it('uses the resolved gateway route instead of re-detecting the model in the encoder', () => {
    expect(
      resolveProviderOptionsKey('aihubmix', {
        actualProviderId: 'aihubmix',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        gatewayProviderOptionsKey: 'google'
      })
    ).toBe('google')
  })

  it('uses the concrete provider namespace for openai-compatible adapters', () => {
    expect(
      resolveProviderOptionsKey('openai-compatible', {
        actualProviderId: 'custom-relay',
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
    ).toBe('custom-relay')
  })
})

describe('resolveAiSdkProviderId', () => {
  describe('Catalog adapterFamily (highest priority)', () => {
    it('uses adapterFamily on the selected endpoint, overriding provider.id heuristics', () => {
      const provider = makeProvider({
        id: 'silicon',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.siliconflow.cn/v1',
            adapterFamily: 'openai-compatible'
          },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://api.siliconflow.cn',
            adapterFamily: 'anthropic'
          }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('openai-compatible')
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('anthropic')
    })

    it('applies variant suffix on top of a base adapterFamily', () => {
      // Catalog stores `openai` for openai-responses endpoint; variant
      // resolution should still upgrade it to `openai-responses`.
      const provider = makeProvider({
        id: 'openai',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://api.openai.com/v1',
            adapterFamily: 'openai'
          }
        }
      })
      // Note: appProviderIds maps `openai-responses` to `openai` (aliased)
      // — verify the value either way is in the openai family.
      const resolved = resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_RESPONSES)
      expect(['openai', 'openai-responses']).toContain(resolved)
    })

    it('passes already-variant adapterFamily through idempotently', () => {
      // Azure's openai-responses endpoint stores `azure-responses` directly.
      const provider = makeProvider({
        id: 'azure-openai',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://x.openai.azure.com',
            adapterFamily: 'azure-responses'
          }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('azure-responses')
    })

    it('ignores adapterFamily when endpointType is undefined', () => {
      // No endpoint selected → no per-endpoint config to read; falls through
      // to the unspecified-endpoint terminal branches (openai-compatible).
      const provider = makeProvider({
        id: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' }
        }
      })
      expect(resolveAiSdkProviderId(provider, undefined)).toBe('openai-compatible')
    })

    it('returns openai-compatible when adapterFamily is unknown', () => {
      // Garbage adapterFamily that doesn't exist in appProviderIds. Resolver
      // makes no attempt to recover — UI/migrator owns adapterFamily quality.
      const provider = makeProvider({
        id: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'totally-not-a-real-family' }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('openai-compatible')
    })

    it.each(['constructor', 'toString', '__proto__'])(
      'returns openai-compatible when adapterFamily is an inherited object key (%s)',
      (adapterFamily) => {
        const provider = makeProvider({
          id: 'anthropic',
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily }
          }
        })
        expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('openai-compatible')
      }
    )

    it('returns openai-compatible when adapterFamily is missing entirely', () => {
      // Hand-rolled DataApi insert or test fixture without adapterFamily.
      // Resolver doesn't infer from provider.id or baseUrl — migration/seeder
      // is responsible for setting adapterFamily at write time.
      const provider = makeProvider({
        id: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('openai-compatible')
    })

    it('uses the generic Responses adapter when a custom provider configures Responses without an adapterFamily', () => {
      const provider = makeProvider({
        id: 'custom-provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: 'https://express-ent-admin.cherryin.net/v1'
          }
        }
      })
      const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
      const resolvedEndpoint = resolveEffectiveEndpoint(provider, model)

      expect(resolvedEndpoint).toEqual({
        endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
        baseUrl: 'https://express-ent-admin.cherryin.net/v1',
        providerOptionsKey: undefined
      })
      expect(resolveAiSdkProviderId(provider, resolvedEndpoint.endpointType)).toBe('open-responses')
    })
  })

  describe('Azure (catalog-driven)', () => {
    // azure-openai's catalog entry maps OPENAI_RESPONSES → 'azure-responses'
    // (already a variant id) and OPENAI_CHAT_COMPLETIONS → 'azure' (base id;
    // variant suffix is a no-op here since azure has no -chat variant).
    it('routes openai-responses endpoint to azure-responses via adapterFamily', () => {
      const provider = makeProvider({
        id: 'azure-openai',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'azure-responses' }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('azure-responses')
    })

    it('routes openai-chat-completions endpoint to azure via adapterFamily', () => {
      const provider = makeProvider({
        id: 'azure-openai',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'azure' }
        }
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('azure')
    })
  })

  describe('Catalog-backed registered extensions', () => {
    // Post-backfill, every seeded/migrated catalog provider arrives with
    // `endpointConfigs[ep].adapterFamily` set. Fixtures mirror that shape.
    const catalogProvider = (id: string, endpointType: EndpointType, adapterFamily: string) =>
      makeProvider({ id, endpointConfigs: { [endpointType]: { adapterFamily } } })

    it('routes anthropic provider to anthropic adapter', () => {
      expect(
        resolveAiSdkProviderId(
          catalogProvider('anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic'),
          ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        )
      ).toBe('anthropic')
    })

    it('routes openai provider + chat endpoint to openai-chat variant', () => {
      expect(
        resolveAiSdkProviderId(
          catalogProvider('openai', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openai'),
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        )
      ).toBe('openai-chat')
    })

    it('routes openai provider + responses endpoint to base openai (alias-resolved)', () => {
      // ai-core registers `openai-response` as an ALIAS of `openai` (not a
      // separate variant). The resolver returns the base id, which ai-core
      // then maps internally. Feature gates whitelist both `openai` and
      // `openai-response` so either side of the alias matches.
      expect(
        resolveAiSdkProviderId(
          catalogProvider('openai', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai'),
          ENDPOINT_TYPE.OPENAI_RESPONSES
        )
      ).toBe('openai')
    })

    it('routes deepseek provider unchanged (no variants registered)', () => {
      expect(
        resolveAiSdkProviderId(
          catalogProvider('deepseek', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'deepseek'),
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        )
      ).toBe('deepseek')
    })

    it('routes openrouter to openrouter adapter regardless of endpoint', () => {
      expect(
        resolveAiSdkProviderId(
          catalogProvider('openrouter', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openrouter'),
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        )
      ).toBe('openrouter')
    })
  })

  describe('Relay-style multi-endpoint provider (post-migration shape)', () => {
    // MiniMax is a registered catalog provider, but the same shape applies to
    // any v1-migrated relay where the migrator writes adapterFamily per
    // endpoint (catalog hit OR type-inferred OR ANTHROPIC_MESSAGES default).
    function makeMiniMaxLike(): Provider {
      return makeProvider({
        id: 'minimax',
        presetProviderId: 'minimax',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.minimax.io/v1/',
            adapterFamily: 'openai-compatible'
          },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://api.minimax.io/anthropic',
            adapterFamily: 'anthropic'
          }
        }
      })
    }

    it('routes anthropic-messages endpoint to the anthropic adapter (REGRESSION)', () => {
      // Original bug: endpoint-blind resolver sent openai-format requests to
      // anthropic-protocol endpoints. Fix: every endpoint carries its own
      // adapterFamily, populated by seeder/migrator from catalog or inferred
      // from ANTHROPIC_MESSAGES → 'anthropic'.
      expect(resolveAiSdkProviderId(makeMiniMaxLike(), ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('anthropic')
    })

    it('routes openai-chat-completions endpoint to openai-compatible adapter (REGRESSION)', () => {
      expect(resolveAiSdkProviderId(makeMiniMaxLike(), ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('openai-compatible')
    })

    it('falls through to openai-compatible when endpointType is undefined', () => {
      const provider = makeProvider({ id: 'someUnknownProvider' })
      expect(resolveAiSdkProviderId(provider, undefined)).toBe('openai-compatible')
    })
  })
})

describe('resolveProviderVariant', () => {
  it('appends -chat for openai-chat-completions on bases with a chat variant', () => {
    expect(resolveProviderVariant('openai', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('openai-chat')
  })

  it('returns the base id for openai-responses on bases without a -responses variant', () => {
    // Azure has a real `responses` variant (suffix-based, key `azure-responses`).
    // OpenAI only has an `openai-response` ALIAS pointing back to `openai` —
    // no plural-suffix variant — so the resolver falls back to the base.
    expect(resolveProviderVariant('openai', ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('openai')
  })

  it('appends -responses for azure base (real variant)', () => {
    expect(resolveProviderVariant('azure', ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('azure-responses')
  })

  it('returns the base id unchanged when no variant is registered', () => {
    expect(resolveProviderVariant('deepseek', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe('deepseek')
  })

  it('returns the base id unchanged when endpointType is undefined', () => {
    expect(resolveProviderVariant('openai', undefined)).toBe('openai')
  })
})

describe('resolveEffectiveEndpoint', () => {
  it('prefers model.endpointTypes[0] over provider.defaultChatEndpoint', () => {
    const provider = makeProvider({
      id: 'minimax',
      presetProviderId: 'minimax',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.minimax.io/v1/' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.minimax.io/anthropic' }
      }
    })
    const model = { id: 'm', endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as never
    const { endpointType, baseUrl } = resolveEffectiveEndpoint(provider, model)
    expect(endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(baseUrl).toBe('https://api.minimax.io/anthropic')
  })

  it('prefers an explicit single-dialect preference over a supported default (CherryIN #27513)', () => {
    // CherryIN `anthropic/claude-sonnet-4.6` declares Anthropic first and Chat
    // second with a Chat default. Pi explicitly selects Anthropic; the gateway
    // collapses the materialized model to `[anthropic]` so a later resolution
    // without the preference (e.g. `buildAgentParams`) must stay on Anthropic
    // and compute the same replay route id instead of throwing
    // `ToolContinuationRouteError`.
    const cherryin = makeProvider({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.cherryin.com/v1',
          adapterFamily: 'cherryin'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.cherryin.com', adapterFamily: 'cherryin' }
      }
    })
    const model = makeModel({
      id: 'cherryin::anthropic/claude-sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const elected = resolveEffectiveEndpoint(cherryin, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(elected.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const materialized = materializeGatewayModel(model, elected.endpointType)
    expect(resolveEffectiveEndpoint(cherryin, materialized).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('keeps a Pi-elected Anthropic transport for built-in minimax-global through materialization (#27513)', () => {
    // MiniMax Global `DeepSeek-Flash` declares Chat first and Anthropic
    // second. Pi explicitly selects Anthropic; the gateway projects
    // `[anthropic]` via `materializeGatewayModel`. Re-resolution without the
    // preference (e.g. `buildAgentParams`) must stay on Anthropic: the
    // built-in variant (id `minimax-global`, preset `minimax`) is not a user
    // relay, so `shouldUseRelayDefault` must not collapse it onto Chat.
    const minimaxGlobal = makeProvider({
      id: 'minimax-global',
      presetProviderId: 'minimax',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.minimax.io/v1/' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.minimax.io/anthropic' }
      }
    })
    const model = makeModel({
      id: 'minimax-global::DeepSeek-Flash',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    const elected = resolveEffectiveEndpoint(minimaxGlobal, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(elected.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const materialized = materializeGatewayModel(model, elected.endpointType)
    expect(resolveEffectiveEndpoint(minimaxGlobal, materialized).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('keeps a Pi-elected Anthropic transport for a duplicated Poe provider through materialization (#27513)', () => {
    // Duplicating Poe for a second account keeps presetProviderId 'poe' under
    // a fresh UUID, so the provider is relay-eligible. Claude-Sonnet-4.6
    // declares [anthropic, chat] with a Responses default, and both
    // per-protocol routes are established on one origin (api.poe.com):
    // neither generic resolution nor re-resolution after gateway
    // materialization may collapse Pi's explicit Anthropic election onto
    // Responses — that route-id mismatch throws ToolContinuationRouteError.
    const poeDuplicateId = '3f8a2c1e-0000-4000-8000-000000000001'
    const poeDuplicate = makeProvider({
      id: poeDuplicateId,
      presetProviderId: 'poe',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai'
        },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai-compatible'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.poe.com', adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: `${poeDuplicateId}::Claude-Sonnet-4.6`,
      providerId: poeDuplicateId,
      apiModelId: 'Claude-Sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    expect(resolveEffectiveEndpoint(poeDuplicate, model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const elected = resolveEffectiveEndpoint(poeDuplicate, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(elected.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const materialized = materializeGatewayModel(model, elected.endpointType)
    expect(resolveEffectiveEndpoint(poeDuplicate, materialized).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('routes a Poe-duplicated Pi request through resolveGatewayRequest without losing Anthropic (#27513)', async () => {
    // Production gateway path (not the materialize helper in isolation):
    // deleting the `materializeGatewayModel` call in `resolveGatewayRequest`
    // must fail this test, because the returned model is what
    // `buildAgentParams` re-resolves without the single-dialect preference.
    const poeDuplicateId = '3f8a2c1e-0000-4000-8000-000000000002'
    const poeDuplicate = makeProvider({
      id: poeDuplicateId,
      presetProviderId: 'poe',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai'
        },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai-compatible'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.poe.com', adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: `${poeDuplicateId}::Claude-Sonnet-4.6`,
      providerId: poeDuplicateId,
      apiModelId: 'Claude-Sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const incoming = readGatewayRequest({
      params: { model: `${poeDuplicateId}:Claude-Sonnet-4.6` },
      agentContext: {
        agentSessionId: 'agent-session',
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const resolved = await resolveGatewayRequest({ params: {} }, incoming, undefined, {
      providerId: poeDuplicateId,
      apiModelId: 'Claude-Sonnet-4.6',
      uniqueModelId: createUniqueModelId(poeDuplicateId, 'Claude-Sonnet-4.6'),
      provider: poeDuplicate,
      model
    })
    expect(resolved.endpoint.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolved.model.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(resolveEffectiveEndpoint(poeDuplicate, resolved.model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('routes a Poe duplicate retargeted at duplication through resolveGatewayRequest without losing Anthropic (#27513)', async () => {
    // Duplicating Poe and entering a different OpenAI relay URL in the
    // duplication dialog writes that URL only into Poe's default Responses
    // endpoint (marked customized at read-time merge); Anthropic and Chat
    // keep their preset Poe URLs. Pi elects Anthropic, and the gateway
    // materializes `[anthropic]`. Preference-less re-resolution must stay on
    // Anthropic: the collapsed model is indistinguishable from a genuine
    // native-only relay model, so only the gateway election carried on the
    // materialized model can keep the relay override from collapsing the
    // Pi-elected transport onto the customized Responses default (which
    // differs in origin and is not same-origin-guarded).
    const poeDuplicateId = '3f8a2c1e-0000-4000-8000-000000000003'
    const poeRetargeted = makeProvider({
      id: poeDuplicateId,
      presetProviderId: 'poe',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://relay.example.com/v1/',
          baseUrlCustomized: true,
          adapterFamily: 'openai'
        },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai-compatible'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.poe.com', adapterFamily: 'anthropic' }
      }
    })
    const model = makeModel({
      id: `${poeDuplicateId}::Claude-Sonnet-4.6`,
      providerId: poeDuplicateId,
      apiModelId: 'Claude-Sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    // Preference-less resolution on the original model keeps Anthropic
    // (first declared; the model also declares Chat, so no relay override).
    expect(resolveEffectiveEndpoint(poeRetargeted, model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const incoming = readGatewayRequest({
      params: { model: `${poeDuplicateId}:Claude-Sonnet-4.6` },
      agentContext: {
        agentSessionId: 'agent-session',
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const resolved = await resolveGatewayRequest({ params: {} }, incoming, undefined, {
      providerId: poeDuplicateId,
      apiModelId: 'Claude-Sonnet-4.6',
      uniqueModelId: createUniqueModelId(poeDuplicateId, 'Claude-Sonnet-4.6'),
      provider: poeRetargeted,
      model
    })
    expect(resolved.endpoint.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolved.model.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(resolved.model.gatewayElectedEndpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolveEffectiveEndpoint(poeRetargeted, resolved.model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    // The same collapsed shape WITHOUT a gateway election is a genuine
    // native-only relay model on this provider and still relays (#25759):
    // only the carried election distinguishes the gateway case.
    expect(
      resolveEffectiveEndpoint(poeRetargeted, { ...model, endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
        .endpointType
    ).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
  })

  it('ignores a gateway election the model does not declare (#27513)', () => {
    // The carried election is only meaningful together with the collapse
    // `materializeGatewayModel` performs: a stray `gatewayElectedEndpointType`
    // on a model that does not declare that endpoint (fresh/manual rows)
    // must not override the normal precedence. Here the undeclared Google
    // election is ignored and declaration order (Anthropic first; the model
    // also declares Chat, so no relay override) wins.
    const poeRetargeted = makeProvider({
      id: '3f8a2c1e-0000-4000-8000-000000000004',
      presetProviderId: 'poe',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://relay.example.com/v1/',
          baseUrlCustomized: true,
          adapterFamily: 'openai'
        },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.poe.com/v1/',
          adapterFamily: 'openai-compatible'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.poe.com', adapterFamily: 'anthropic' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
          baseUrl: 'https://generative.example.com',
          adapterFamily: 'google'
        }
      }
    })
    const model = makeModel({
      id: '3f8a2c1e-0000-4000-8000-000000000004::Claude-Sonnet-4.6',
      apiModelId: 'Claude-Sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      gatewayElectedEndpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    expect(resolveEffectiveEndpoint(poeRetargeted, model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('drops a stale gateway election when materializing without an elected endpoint (#27513)', () => {
    const stale = makeModel({
      id: 'cherryin::anthropic/claude-sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
      gatewayElectedEndpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })
    const rematerialized = materializeGatewayModel(stale, undefined)
    expect(rematerialized.gatewayElectedEndpointType).toBeUndefined()
    expect(rematerialized.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    // A fresh model without an election is returned untouched.
    const fresh = makeModel({ id: 'cherryin::anthropic/claude-sonnet-4.6' })
    expect(materializeGatewayModel(fresh, undefined)).toBe(fresh)
  })

  it('routes a CherryIN Pi request through resolveGatewayRequest without losing Anthropic (#27513)', async () => {
    // Production gateway path for the declaration order the helper-only tests
    // cannot pin: CherryIN `anthropic/claude-sonnet-4.6` declares Anthropic
    // first and Chat second with a Chat default, so preference-less
    // resolution elects Chat while Pi's internal Anthropic request elects
    // Anthropic. Deleting the `materializeGatewayModel` call in
    // `resolveGatewayRequest` must fail this test (the returned model is
    // what `buildAgentParams` re-resolves without the preference).
    const cherryin = makeProvider({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.cherryin.com/v1',
          adapterFamily: 'cherryin'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.cherryin.com', adapterFamily: 'cherryin' }
      }
    })
    const model = makeModel({
      id: 'cherryin::anthropic/claude-sonnet-4.6',
      providerId: 'cherryin',
      apiModelId: 'anthropic/claude-sonnet-4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    // The supported Chat default flips preference-less resolution onto Chat;
    // that flip is exactly what materialization must protect against.
    expect(resolveEffectiveEndpoint(cherryin, model).endpointType).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const incoming = readGatewayRequest({
      params: { model: 'cherryin:anthropic/claude-sonnet-4.6' },
      agentContext: {
        agentSessionId: 'agent-session',
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const resolved = await resolveGatewayRequest({ params: {} }, incoming, undefined, {
      providerId: 'cherryin',
      apiModelId: 'anthropic/claude-sonnet-4.6',
      uniqueModelId: createUniqueModelId('cherryin', 'anthropic/claude-sonnet-4.6'),
      provider: cherryin,
      model
    })
    expect(resolved.endpoint.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolved.model.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(resolveEffectiveEndpoint(cherryin, resolved.model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('routes a MiniMax Global Pi request through resolveGatewayRequest without losing Anthropic (#27513)', async () => {
    // Production gateway path for the registry-variant order: MiniMax Global
    // `DeepSeek-Flash` declares Chat first and Anthropic second under the
    // `minimax` preset. Pi elects Anthropic; deleting the materialization
    // call (or making the built-in variant relay-eligible) must fail here.
    const minimaxGlobal = makeProvider({
      id: 'minimax-global',
      presetProviderId: 'minimax',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.minimax.io/v1/' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.minimax.io/anthropic' }
      }
    })
    const model = makeModel({
      id: 'minimax-global::DeepSeek-Flash',
      providerId: 'minimax-global',
      apiModelId: 'DeepSeek-Flash',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    const incoming = readGatewayRequest({
      params: { model: 'minimax-global:DeepSeek-Flash' },
      agentContext: {
        agentSessionId: 'agent-session',
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const resolved = await resolveGatewayRequest({ params: {} }, incoming, undefined, {
      providerId: 'minimax-global',
      apiModelId: 'DeepSeek-Flash',
      uniqueModelId: createUniqueModelId('minimax-global', 'DeepSeek-Flash'),
      provider: minimaxGlobal,
      model
    })
    expect(resolved.endpoint.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolved.model.endpointTypes).toEqual([ENDPOINT_TYPE.ANTHROPIC_MESSAGES])
    expect(resolveEffectiveEndpoint(minimaxGlobal, resolved.model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('honours a supported provider default over declaration order (#19688)', () => {
    const provider = makeProvider({
      id: 'deepseek',
      presetProviderId: 'deepseek',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.deepseek.com' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.deepseek.com' }
      }
    })
    const model = {
      id: 'deepseek-v4-flash',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    } as never
    expect(resolveEffectiveEndpoint(provider, model).endpointType).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  })

  it('routes relay-station models through the edited default URL (#25759)', () => {
    // User-duplicated preset retargeted at a relay: stale per-protocol URLs
    // must not win over the edited OpenAI default, even though the Gemini
    // model does not declare OpenAI support.
    const relay = makeProvider({
      id: 'my-relay',
      presetProviderId: 'gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://generativelanguage.googleapis.com' }
      }
    })
    const gemini = { id: 'm', endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] } as never
    expect(resolveEffectiveEndpoint(relay, gemini)).toMatchObject({
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      baseUrl: 'https://relay.example.com/v1'
    })

    // Custom single-host relay without a preset behaves the same.
    const customRelay = makeProvider({
      id: 'custom-relay',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
      }
    })
    const claude = { id: 'm', endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as never
    expect(resolveEffectiveEndpoint(customRelay, claude).endpointType).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  })

  it('keeps a deliberately customized native URL on the native protocol (#25759 guard)', () => {
    // The read-time merge marks a row baseUrl that differs from the preset
    // (or any row URL on a preset-less custom provider) as customized. Such
    // a native route was configured on purpose — distinct Chat/Anthropic
    // hosts on a custom provider, or a duplicated provider whose Anthropic
    // URL was edited away from its preset — so the relay must not collapse
    // the model onto the Chat default. Unmarked stale preset URLs still
    // relay (previous test).
    const customDeliberate = makeProvider({
      id: 'custom-deliberate',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example', baseUrlCustomized: true }
      }
    })
    const claude = { id: 'm', endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as never
    expect(resolveEffectiveEndpoint(customDeliberate, claude)).toMatchObject({
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      baseUrl: 'https://anthropic.example'
    })

    const duplicatedCustomized = makeProvider({
      id: 'duplicated-anthropic-customized',
      presetProviderId: 'anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example', baseUrlCustomized: true }
      }
    })
    expect(resolveEffectiveEndpoint(duplicatedCustomized, claude).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('keeps native multi-protocol providers on the model endpoint', () => {
    // Canonical Minimax (id == preset) is not relay-eligible: an Anthropic
    // model stays on Anthropic even though the default is OpenAI chat.
    const provider = makeProvider({
      id: 'minimax',
      presetProviderId: 'minimax',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.minimax.io/v1/' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.minimax.io/anthropic' }
      }
    })
    const model = { id: 'm', endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as never
    expect(resolveEffectiveEndpoint(provider, model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  })

  it('falls back to provider.defaultChatEndpoint when model has no endpointTypes hint', () => {
    const provider = makeProvider({
      id: 'minimax',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.minimax.io/v1/' }
      }
    })
    const model = { id: 'm' } as never
    const { endpointType } = resolveEffectiveEndpoint(provider, model)
    expect(endpointType).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  })

  it('returns undefined endpointType when neither model nor provider declare one', () => {
    const provider = makeProvider({ id: 'minimax' })
    const model = { id: 'm' } as never
    const { endpointType, baseUrl } = resolveEffectiveEndpoint(provider, model)
    expect(endpointType).toBeUndefined()
    expect(baseUrl).toBe('')
  })

  describe('preferredEndpointType', () => {
    // DeepSeek V4 Flash: `openai-responses` leads because it routes in-app chat, but the model also
    // serves Anthropic Messages — which is the only dialect the Claude Agent SDK can speak.
    // The provider default (chat-completions) outranks declaration order when the model
    // declares it (#19688), so unpreferred resolution is chat-completions here.
    const deepseek = makeProvider({
      id: 'deepseek',
      presetProviderId: 'deepseek',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.deepseek.com' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.deepseek.com' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.deepseek.com/anthropic' }
      }
    })
    const flash = {
      id: 'deepseek-v4-flash',
      endpointTypes: [
        ENDPOINT_TYPE.OPENAI_RESPONSES,
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      ]
    } as never

    it('wins over model.endpointTypes[0] when the model declares it', () => {
      expect(resolveEffectiveEndpoint(deepseek, flash, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toMatchObject({
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        baseUrl: 'https://api.deepseek.com/anthropic'
      })
      expect(resolveEffectiveEndpoint(deepseek, flash).endpointType).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    })

    it('is declined when the model does not declare it', () => {
      const chatOnly = { id: 'deepseek-chat', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] } as never
      expect(resolveEffectiveEndpoint(deepseek, chatOnly, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).endpointType).toBe(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    })

    it('is declined when the provider configures no base URL for it', () => {
      // `getBaseUrl` cascades, so honouring the preference here would hand back the OpenAI host.
      const relay = makeProvider({
        id: 'relay',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com' } }
      })
      const model = {
        id: 'm',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      } as never
      expect(resolveEffectiveEndpoint(relay, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        baseUrl: 'https://relay.example.com'
      })
    })

    it('leaves the gateway route untouched for models that declare no endpoints', () => {
      const model = { id: 'm' } as never
      expect(resolveEffectiveEndpoint(deepseek, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).endpointType).toBe(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    })
  })

  describe('multi-backend gateway per-model routing (AiHubMix)', () => {
    // AiHubMix models carry no `endpointTypes` (its /models list has no `supported_endpoint_types`),
    // so the endpoint must be resolved from the model id — otherwise every route collapses onto the
    // default openai-chat endpoint and the reasoning namespace/dialect is wrong for claude/gemini/gpt.
    const aihubmix = makeProvider({
      id: 'aihubmix',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://aihubmix.com/v1', adapterFamily: 'aihubmix' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://aihubmix.com', adapterFamily: 'aihubmix' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://aihubmix.com/v1', adapterFamily: 'aihubmix' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
          baseUrl: 'https://aihubmix.com/gemini/v1beta',
          adapterFamily: 'aihubmix'
        }
      }
    })

    it.each([
      ['claude-opus-4-6', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic'],
      ['gemini-2.5-pro', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'google'],
      ['gpt-4o', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai'],
      ['glm-5', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'aihubmix']
    ] as const)('resolves %s → %s / %s from the model id', (id, endpointType, providerOptionsKey) => {
      expect(resolveEffectiveEndpoint(aihubmix, { id } as never)).toMatchObject({
        endpointType,
        providerOptionsKey
      })
    })

    it('routes by apiModelId when present (renamed/user-added ids)', () => {
      const model = { id: 'my-alias', apiModelId: 'claude-sonnet-4-5' } as never
      expect(resolveEffectiveEndpoint(aihubmix, model).endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    })

    it('lets an explicit model.endpointTypes hint win over the gateway route', () => {
      const model = { id: 'claude-opus-4-6', endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] } as never
      expect(resolveEffectiveEndpoint(aihubmix, model)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: undefined
      })
    })

    it('does NOT route to an endpoint the provider row does not declare (stale insert-only seed)', () => {
      // A row seeded before google/responses were added to the catalog only has the original two
      // endpoints. Routing gemini/gpt to the undeclared endpoint would drop aiSdkProviderId off the
      // `aihubmix` family and hand the model to the generic openai-compatible client. Fall through to
      // the default instead — no regression until the row is reconciled.
      const staleAihubmix = makeProvider({
        id: 'aihubmix',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://aihubmix.com/v1', adapterFamily: 'aihubmix' },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://aihubmix.com', adapterFamily: 'aihubmix' }
        }
      })
      // gemini/gpt endpoints are undeclared → fall back to the default; claude is declared → still routes.
      expect(resolveEffectiveEndpoint(staleAihubmix, { id: 'gemini-2.5-pro' } as never).endpointType).toBe(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
      expect(
        resolveEffectiveEndpoint(staleAihubmix, { id: 'gemini-2.5-pro' } as never).providerOptionsKey
      ).toBeUndefined()
      expect(resolveEffectiveEndpoint(staleAihubmix, { id: 'gpt-4o' } as never).endpointType).toBe(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
      expect(resolveEffectiveEndpoint(staleAihubmix, { id: 'claude-opus-4-6' } as never).endpointType).toBe(
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      )
    })
  })

  describe('multi-backend gateway per-model routing (DMXAPI)', () => {
    const dmxapi = makeProvider({
      id: 'dmxapi',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://www.dmxapi.cn',
          adapterFamily: 'dmxapi'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://www.dmxapi.cn',
          adapterFamily: 'dmxapi'
        },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
          baseUrl: 'https://www.dmxapi.cn/v1beta/',
          adapterFamily: 'dmxapi'
        }
      }
    })

    it.each([
      ['claude-opus-4-6', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'anthropic'],
      ['gemini-2.5-pro', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'google'],
      ['gpt-5', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'openai'],
      ['qwen3.5-plus', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'dmxapi']
    ] as const)('resolves %s → %s / %s from the model id', (id, endpointType, providerOptionsKey) => {
      expect(resolveEffectiveEndpoint(dmxapi, { id } as never)).toMatchObject({
        endpointType,
        providerOptionsKey
      })
    })

    it('keeps a stale row without the Google endpoint on its existing chat route', () => {
      const staleDmxapi = makeProvider({
        id: 'dmxapi',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://www.dmxapi.cn',
            adapterFamily: 'openai-compatible'
          },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://www.dmxapi.cn',
            adapterFamily: 'anthropic'
          }
        }
      })

      expect(resolveEffectiveEndpoint(staleDmxapi, { id: 'gemini-2.5-pro' } as never).endpointType).toBe(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
      expect(resolveEffectiveEndpoint(staleDmxapi, { id: 'claude-opus-4-6' } as never).endpointType).toBe(
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      )
    })

    it('retains the gateway options namespace when the materialized model matches the route (#27513)', () => {
      // DMXAPI `gpt-5` resolves to Chat with `providerOptionsKey: openai`.
      // The gateway materializes the model as `[chat]`; re-resolution without
      // a preference (e.g. `buildAgentParams`) must keep the `openai`
      // namespace so reasoning options are not silently dropped.
      const initial = resolveEffectiveEndpoint(dmxapi, makeModel({ id: 'dmxapi::gpt-5', apiModelId: 'gpt-5' }))
      expect(initial).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: 'openai'
      })
      const materialized = materializeGatewayModel(
        makeModel({ id: 'dmxapi::gpt-5', apiModelId: 'gpt-5' }),
        initial.endpointType
      )
      expect(resolveEffectiveEndpoint(dmxapi, materialized)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: 'openai'
      })
      const preferred = resolveEffectiveEndpoint(dmxapi, materialized, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
      expect(preferred).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: 'openai'
      })
    })

    it('retains the gateway options namespace through resolveGatewayRequest (#27513)', async () => {
      // Production gateway path (not the materialize helper in isolation):
      // DMXAPI `gpt-5` carries no endpointTypes, so the gateway elects Chat
      // with the `openai` namespace and materializes the model to `[chat]`.
      // Deleting that projection must fail the collapsed-model assertion.
      const model = makeModel({ id: 'dmxapi::gpt-5', providerId: 'dmxapi', apiModelId: 'gpt-5' })
      const incoming = readGatewayRequest({
        params: { model: 'dmxapi:gpt-5' },
        agentContext: {
          agentSessionId: 'agent-session',
          reasoningEffort: 'default',
          fastMode: false,
          resolveUsage: () => undefined
        }
      })
      const resolved = await resolveGatewayRequest({ params: {} }, incoming, undefined, {
        providerId: 'dmxapi',
        apiModelId: 'gpt-5',
        uniqueModelId: createUniqueModelId('dmxapi', 'gpt-5'),
        provider: dmxapi,
        model
      })
      expect(resolved.endpoint).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: 'openai'
      })
      expect(resolved.model.endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
      expect(resolveEffectiveEndpoint(dmxapi, resolved.model)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerOptionsKey: 'openai'
      })
    })
  })
})

describe('invariant: resolveAiSdkProviderId is deterministic for the registered preset matrix', () => {
  // Cross-product of a handful of registered provider ids × supported
  // endpoints. The point of this test is that the resolver returns a
  // stable AppProviderId without throwing, for every (provider, endpoint)
  // combination — not that the value matches a hand-curated table.
  const registeredIds = ['openai', 'anthropic', 'google', 'openrouter', 'deepseek', 'groq'] as const

  for (const id of registeredIds) {
    for (const endpointType of ENDPOINT_TYPES_USED) {
      it(`${id} / ${endpointType}: produces a non-empty AppProviderId`, () => {
        const provider = makeProvider({ id })
        const result = resolveAiSdkProviderId(provider, endpointType)
        expect(typeof result).toBe('string')
        expect(result.length).toBeGreaterThan(0)
      })
    }
  }
})

describe('Poe effective routes', () => {
  const provider = makeProvider({
    id: 'poe',
    presetProviderId: 'poe',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.poe.com/v1' },
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.poe.com/v1' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.poe.com' }
    }
  })

  it('documents the pre-repair Responses route for an endpoint-less reported bot', () => {
    expect(
      resolveEffectiveEndpoint(
        provider,
        makeModel({ apiModelId: 'perplexity-adv-deep-research', endpointTypes: undefined })
      ).endpointType
    ).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
  })

  it.each([
    ['perplexity-adv-deep-research', [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS], ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    [
      'gpt-5.2',
      [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      ENDPOINT_TYPE.OPENAI_RESPONSES
    ],
    [
      'claude-opus-4.8',
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    ]
  ] satisfies [string, EndpointType[], EndpointType][])(
    'routes mapped %s and declines an undeclared Responses preference',
    (apiModelId, endpointTypes, expected) => {
      const model = makeModel({ apiModelId, endpointTypes })
      expect(resolveEffectiveEndpoint(provider, model).endpointType).toBe(expected)
      expect(resolveEffectiveEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_RESPONSES).endpointType).toBe(expected)
    }
  )
  const runtimeProvider = makeProvider({
    ...provider,
    endpointConfigs: {
      ...provider.endpointConfigs,
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        ...provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
        adapterFamily: 'anthropic'
      }
    }
  })

  // Pins resolver → adapter selection; the adapter's URL construction is covered by its own suite.
  it.each([
    [
      'perplexity-adv-deep-research',
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      appProviderIds['openai-compatible'],
      'https://api.poe.com/v1'
    ],
    [
      'gpt-5.2',
      [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      appProviderIds['open-responses'],
      'https://api.poe.com/v1'
    ],
    [
      'claude-opus-4.8',
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      appProviderIds.anthropic,
      'https://api.poe.com'
    ]
  ] satisfies [string, EndpointType[], string, string][])(
    'selects the runtime adapter and base URL for mapped %s',
    (apiModelId, endpointTypes, expectedProviderId, expectedBaseUrl) => {
      const model = makeModel({ apiModelId, endpointTypes })
      const resolvedEndpoint = resolveEffectiveEndpoint(runtimeProvider, model)

      expect(resolveAiSdkProviderId(runtimeProvider, resolvedEndpoint.endpointType)).toBe(expectedProviderId)
      expect(resolvedEndpoint.baseUrl).toBe(expectedBaseUrl)
    }
  )
})

describe('resolveModalityEndpoint', () => {
  it('prefers the declared embeddings endpoint when Responses is listed first', () => {
    const provider = makeProvider({
      id: 'fixture',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://chat.fixture.invalid/v1' },
        [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]: { baseUrl: 'https://embedding.fixture.invalid/v1' }
      }
    })
    const model = makeModel({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    })
    expect(resolveModalityEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_EMBEDDINGS)).toMatchObject({
      endpointType: ENDPOINT_TYPE.OPENAI_EMBEDDINGS,
      baseUrl: 'https://embedding.fixture.invalid/v1'
    })
  })

  it('falls back to the shared chat host when no dedicated embeddings URL is configured', () => {
    const provider = makeProvider({
      id: 'fixture',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://chat.fixture.invalid/v1' }
      }
    })
    const model = makeModel({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    })
    const resolved = resolveModalityEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_EMBEDDINGS)
    expect(resolved.endpointType).toBe(ENDPOINT_TYPE.OPENAI_EMBEDDINGS)
    expect(resolved.baseUrl).toBe('https://chat.fixture.invalid/v1')
    expect(resolveAiSdkProviderId(provider, resolved.endpointType)).toBe(appProviderIds['openai-compatible'])
  })

  it('keeps standard resolution for models without an explicit embeddings endpoint', () => {
    const provider = makeProvider({
      id: 'fixture',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.fixture.invalid/v1' }
      }
    })
    const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
    expect(resolveModalityEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_EMBEDDINGS)).toMatchObject(
      resolveEffectiveEndpoint(provider, model)
    )
  })
})

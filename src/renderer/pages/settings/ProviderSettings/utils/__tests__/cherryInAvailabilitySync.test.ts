import { afterEach, describe, expect, it } from 'vitest'

import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { cherryInAvailabilityService } from '@renderer/services/cherryInAvailabilityService'
import type { SerializedError } from '@renderer/types/error'
import { ModelSchema } from '@shared/data/types/model'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getCherryInFallbackStatus, syncCherryInAvailability } from '../cherryInAvailabilitySync'

let counter = 0
const createdIds: string[] = []

function cherryInModel(): Model {
  counter += 1
  const id = `cherryin::sync-test-${counter}` as Model['id']
  createdIds.push(id)
  return ModelSchema.parse({
    id,
    providerId: 'cherryin',
    apiModelId: `sync-test-${counter}`,
    name: `Sync Test ${counter}`,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  })
}

function failedStatus(model: Model, error: SerializedError): ModelWithStatus {
  return {
    kind: 'failed',
    model,
    status: HealthStatus.FAILED,
    keyResults: [
      {
        kind: 'failed',
        credential: {
          kind: 'api-key',
          entry: { id: 'key-1', key: 'sk-1', label: 'Primary', isEnabled: true }
        },
        status: HealthStatus.FAILED,
        checking: false,
        error
      }
    ],
    checking: false,
    error,
    checkedAt: Date.now()
  }
}

afterEach(() => {
  for (const id of createdIds.splice(0)) {
    cherryInAvailabilityService.clear(id as Model['id'])
  }
})

describe('syncCherryInAvailability', () => {
  it('records a completely failed probe with structured evidence', () => {
    const model = cherryInModel()
    syncCherryInAvailability(
      failedStatus(model, { name: 'AI_APICallError', message: 'model has been retired', stack: null }),
      { id: 'cherryin' },
      { allEnabledCredentialsChecked: true }
    )
    expect(cherryInAvailabilityService.read(model.id)?.kind).toBe('failed')
  })

  it('retains completed failure across checking and skipped rows', () => {
    const model = cherryInModel()
    const provider = { id: 'cherryin', presetProviderId: undefined }
    syncCherryInAvailability(failedStatus(model, { name: 'Error', message: 'boom', stack: null }), provider, {
      allEnabledCredentialsChecked: true
    })
    syncCherryInAvailability(
      { kind: 'checking', model, status: HealthStatus.NOT_CHECKED, keyResults: [], checking: true },
      provider
    )
    expect(cherryInAvailabilityService.read(model.id)?.kind).toBe('failed')
    syncCherryInAvailability(
      {
        kind: 'skipped',
        model,
        status: HealthStatus.NOT_CHECKED,
        keyResults: [],
        checking: false,
        skipReason: { kind: 'unsupported_probe' }
      },
      provider
    )
    expect(cherryInAvailabilityService.read(model.id)?.kind).toBe('failed')
  })

  it('retains evidence on partial-coverage failure but records partial-coverage success', () => {
    const model = cherryInModel()
    const provider = { id: 'cherryin' }
    syncCherryInAvailability(failedStatus(model, { name: 'Error', message: 'boom', stack: null }), provider, {
      allEnabledCredentialsChecked: true
    })
    const before = cherryInAvailabilityService.read(model.id)
    // Single-key failure while other keys are enabled: not proof of unavailability.
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'other key rejected', stack: null }),
      provider,
      {
        allEnabledCredentialsChecked: false
      }
    )
    expect(cherryInAvailabilityService.read(model.id)).toEqual(before)
    // A single-key pass proves the model serves requests via rotation.
    syncCherryInAvailability(
      {
        kind: 'ok',
        model,
        status: HealthStatus.SUCCESS,
        keyResults: [],
        checking: false,
        checkedAt: Date.now()
      },
      provider,
      { allEnabledCredentialsChecked: false }
    )
    expect(cherryInAvailabilityService.read(model.id)?.kind).toBe('ok')
  })

  it('ignores partial-coverage failures with no prior evidence', () => {
    const model = cherryInModel()
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'rejected', stack: null }),
      { id: 'cherryin' },
      { allEnabledCredentialsChecked: false }
    )
    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
  })

  it('syncs duplicated CherryIN instances via preset identity', () => {
    const model: Model = { ...cherryInModel(), providerId: 'custom-cherryin' }
    createdIds.push(model.id)
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'boom', stack: null }),
      { id: 'custom-cherryin', presetProviderId: 'cherryin' },
      { allEnabledCredentialsChecked: true }
    )
    expect(cherryInAvailabilityService.read(model.id)?.kind).toBe('failed')
  })

  it('preserves structured status and category through the navigation fallback', () => {
    const model = cherryInModel()
    syncCherryInAvailability(
      failedStatus(model, {
        name: 'AI_APICallError',
        message: 'model unavailable',
        stack: null,
        statusCode: 503,
        providerErrorCategory: 'server'
      }),
      { id: 'cherryin' },
      { allEnabledCredentialsChecked: true }
    )
    const fallback = getCherryInFallbackStatus(model, { id: 'cherryin' })
    expect(fallback?.kind).toBe('failed')
    expect(fallback?.checkedAt).toBe(cherryInAvailabilityService.read(model.id)?.checkedAt)
    const error = (fallback as { error?: Record<string, unknown> })?.error
    expect(error?.statusCode).toBe(503)
    expect(error?.providerErrorCategory).toBe('server')
  })
})

describe('cherryInAvailabilityService.createConnectionFingerprint', () => {
  it('covers secondary endpoints, headers, api version and auth type', () => {
    const base = {
      id: 'cherryin',
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://a.example' } },
      settings: {},
      authType: 'api-key'
    } as unknown as Provider
    const withSecondary = {
      ...base,
      endpointConfigs: {
        ...base.endpointConfigs,
        'google-generative': { baseUrl: 'https://repaired.example' }
      }
    } as unknown as Provider
    const withHeaders = { ...base, settings: { extraHeaders: { 'x-a': 'b' } } } as unknown as Provider
    const copy = {
      id: base.id,
      endpointConfigs: { ...base.endpointConfigs },
      settings: { ...base.settings },
      authType: base.authType
    } as unknown as Provider
    expect(cherryInAvailabilityService.createConnectionFingerprint(withSecondary)).not.toBe(
      cherryInAvailabilityService.createConnectionFingerprint(base)
    )
    expect(cherryInAvailabilityService.createConnectionFingerprint(withHeaders)).not.toBe(
      cherryInAvailabilityService.createConnectionFingerprint(base)
    )
    expect(cherryInAvailabilityService.createConnectionFingerprint(base)).toBe(
      cherryInAvailabilityService.createConnectionFingerprint(copy)
    )
  })

  it('retains only a digest, never endpoint URLs or header values', () => {
    const provider = {
      id: 'cherryin',
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://secret-endpoint.example' } },
      settings: { extraHeaders: { Authorization: 'Bearer super-secret-token' } },
      authType: 'api-key'
    } as unknown as Provider

    const fingerprint = cherryInAvailabilityService.createConnectionFingerprint(provider)

    expect(fingerprint).not.toContain('super-secret-token')
    expect(fingerprint).not.toContain('secret-endpoint')
    expect(
      cherryInAvailabilityService.createModelFingerprint({ ...cherryInModel(), apiModelId: 'free-model-secret' })
    ).not.toContain('free-model-secret')
  })

  it('invalidates when the provider default chat endpoint changes', () => {
    const base = { id: 'cherryin', settings: {} } as unknown as Provider
    const switched = { ...base, defaultChatEndpoint: 'openai-responses' } as unknown as Provider
    expect(cherryInAvailabilityService.createConnectionFingerprint(switched)).not.toBe(
      cherryInAvailabilityService.createConnectionFingerprint(base)
    )
  })
})

describe('cherryInAvailabilityService.readValid connection fingerprint', () => {
  it('rejects summaries recorded under a different connection', () => {
    const model = cherryInModel()
    const before = {
      id: 'cherryin',
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://old.example' } },
      settings: {},
      authType: 'api-key'
    } as unknown as Provider
    const after = {
      ...before,
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://repaired.example' } }
    } as unknown as Provider
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: model.providerId,
      kind: 'failed',
      checkedAt: Date.now(),
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      connectionFingerprint: cherryInAvailabilityService.createConnectionFingerprint(before)
    })

    expect(cherryInAvailabilityService.readValid(model, before)?.kind).toBe('failed')
    expect(cherryInAvailabilityService.readValid(model, after)).toBeUndefined()
    // Without a provider to compare against, the model fingerprint decides.
    expect(cherryInAvailabilityService.readValid(model)?.kind).toBe('failed')
  })

  it('fingerprints only user-owned endpoint fields, in sorted order', () => {
    const resolved = {
      id: 'cherryin',
      endpointConfigs: {
        'google-generative': { baseUrl: 'https://g.example', adapterFamily: 'google' },
        'openai-chat': { baseUrl: 'https://a.example', modelsApiUrls: { default: 'https://m.example' } }
      },
      settings: {},
      authType: 'api-key'
    } as unknown as Provider
    const registryTrimmed = {
      id: 'cherryin',
      endpointConfigs: {
        'openai-chat': { baseUrl: 'https://a.example' },
        'google-generative': { baseUrl: 'https://g.example' }
      },
      settings: {},
      authType: 'api-key'
    } as unknown as Provider

    expect(cherryInAvailabilityService.createConnectionFingerprint(resolved)).toBe(
      cherryInAvailabilityService.createConnectionFingerprint(registryTrimmed)
    )
  })

  it('sync captures the probe connection so later edits invalidate on read', () => {
    const model = cherryInModel()
    const provider = {
      id: 'cherryin',
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://old.example' } },
      settings: {},
      authType: 'api-key'
    } as unknown as Provider
    syncCherryInAvailability(failedStatus(model, { name: 'Error', message: 'boom', stack: null }), provider, {
      allEnabledCredentialsChecked: true
    })

    expect(getCherryInFallbackStatus(model, provider)?.kind).toBe('failed')
    const edited = {
      ...provider,
      endpointConfigs: { 'openai-chat': { baseUrl: 'https://new.example' } }
    } as unknown as Provider
    expect(getCherryInFallbackStatus(model, edited)).toBeUndefined()
  })

  it('rejects summaries recorded under a previous credential set', () => {
    // A complete check fails the model under key A; a working key B is then
    // added. The credential hook registers the new set as current, so the
    // pre-B evidence must not keep the model disabled on read — even if no
    // transition was observed to clear it (remount/overlap/guard epoch).
    const model = cherryInModel()
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: model.providerId,
      kind: 'failed',
      checkedAt: Date.now(),
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      credentialFingerprint: 'credentials:key-a'
    })

    cherryInAvailabilityService.setCurrentCredentialFingerprint('cherryin', 'credentials:key-a')
    expect(cherryInAvailabilityService.readValid(model)?.kind).toBe('failed')

    cherryInAvailabilityService.setCurrentCredentialFingerprint('cherryin', 'credentials:key-a+key-b')
    expect(cherryInAvailabilityService.readValid(model)).toBeUndefined()
    expect(getCherryInFallbackStatus(model, { id: 'cherryin' })).toBeUndefined()
  })

  it('sync records the probe credential fingerprint so later key additions invalidate on read', () => {
    const model = cherryInModel()
    const provider = { id: 'cherryin', settings: {}, authType: 'api-key' } as unknown as Provider
    syncCherryInAvailability(failedStatus(model, { name: 'Error', message: 'boom', stack: null }), provider, {
      allEnabledCredentialsChecked: true,
      credentialFingerprint: 'credentials:key-a'
    })

    expect(getCherryInFallbackStatus(model, provider)?.kind).toBe('failed')

    // The user adds a working key and checks another model: preparation
    // registers the refreshed set as current.
    cherryInAvailabilityService.setCurrentCredentialFingerprint('cherryin', 'credentials:key-a+key-b')
    expect(getCherryInFallbackStatus(model, provider)).toBeUndefined()
  })
})

describe('cherryInAvailabilityService.createModelFingerprint', () => {
  it('invalidates when supportsChat, custom parameters or parameter support change', () => {
    const model = cherryInModel()
    const base = cherryInAvailabilityService.createModelFingerprint(model)
    expect(cherryInAvailabilityService.createModelFingerprint({ ...model, supportsChat: false })).not.toBe(base)
    expect(
      cherryInAvailabilityService.createModelFingerprint({
        ...model,
        customParameters: [{ name: 'x', type: 'string', value: 'y' }]
      })
    ).not.toBe(base)
    expect(
      cherryInAvailabilityService.createModelFingerprint({
        ...model,
        parameterSupport: {
          ...(model.parameterSupport ?? { maxTokens: true, stopSequences: true, systemMessage: true }),
          frequencyPenalty: model.parameterSupport?.frequencyPenalty !== true
        }
      })
    ).not.toBe(base)
  })

  it('invalidates when supportsStreaming changes', () => {
    const model = cherryInModel()
    const streaming = cherryInAvailabilityService.createModelFingerprint(model)
    const nonStreaming = cherryInAvailabilityService.createModelFingerprint({ ...model, supportsStreaming: false })
    expect(nonStreaming).not.toBe(streaming)
  })
})

describe('cherryInAvailabilityService.clearForProvider', () => {
  it('clears only summaries registered to that exact provider id', () => {
    const model = cherryInModel()
    const otherModel = { ...cherryInModel(), id: 'cherryin2::sync-test-other' as Model['id'], providerId: 'cherryin2' }
    createdIds.push(otherModel.id)
    const fingerprint = cherryInAvailabilityService.createModelFingerprint(model)
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: model.providerId,
      kind: 'failed',
      checkedAt: Date.now(),
      fingerprint
    })
    cherryInAvailabilityService.write({
      modelId: otherModel.id,
      providerId: otherModel.providerId,
      kind: 'failed',
      checkedAt: Date.now(),
      fingerprint: cherryInAvailabilityService.createModelFingerprint(otherModel)
    })

    cherryInAvailabilityService.clearForProvider('cherryin')

    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(cherryInAvailabilityService.read(otherModel.id)?.kind).toBe('failed')
  })
})

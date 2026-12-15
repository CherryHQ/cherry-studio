import { afterEach, describe, expect, it } from 'vitest'

import {
  clearCherryInAvailability,
  createCherryInConnectionFingerprint,
  createCherryInModelFingerprint,
  readCherryInAvailability
} from '@renderer/components/cherryIn/cherryInAvailabilityCache'
import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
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
    clearCherryInAvailability(id as Model['id'])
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
    expect(readCherryInAvailability(model.id)?.kind).toBe('failed')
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
    expect(readCherryInAvailability(model.id)?.kind).toBe('failed')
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
    expect(readCherryInAvailability(model.id)?.kind).toBe('failed')
  })

  it('retains evidence on partial-coverage failure but records partial-coverage success', () => {
    const model = cherryInModel()
    const provider = { id: 'cherryin' }
    syncCherryInAvailability(failedStatus(model, { name: 'Error', message: 'boom', stack: null }), provider, {
      allEnabledCredentialsChecked: true
    })
    const before = readCherryInAvailability(model.id)
    // Single-key failure while other keys are enabled: not proof of unavailability.
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'other key rejected', stack: null }),
      provider,
      {
        allEnabledCredentialsChecked: false
      }
    )
    expect(readCherryInAvailability(model.id)).toEqual(before)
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
    expect(readCherryInAvailability(model.id)?.kind).toBe('ok')
  })

  it('ignores partial-coverage failures with no prior evidence', () => {
    const model = cherryInModel()
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'rejected', stack: null }),
      { id: 'cherryin' },
      { allEnabledCredentialsChecked: false }
    )
    expect(readCherryInAvailability(model.id)).toBeUndefined()
  })

  it('syncs duplicated CherryIN instances via preset identity', () => {
    const model: Model = { ...cherryInModel(), providerId: 'custom-cherryin' }
    createdIds.push(model.id)
    syncCherryInAvailability(
      failedStatus(model, { name: 'Error', message: 'boom', stack: null }),
      { id: 'custom-cherryin', presetProviderId: 'cherryin' },
      { allEnabledCredentialsChecked: true }
    )
    expect(readCherryInAvailability(model.id)?.kind).toBe('failed')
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
    expect(fallback?.checkedAt).toBe(readCherryInAvailability(model.id)?.checkedAt)
    const error = (fallback as { error?: Record<string, unknown> })?.error
    expect(error?.statusCode).toBe(503)
    expect(error?.providerErrorCategory).toBe('server')
  })
})

describe('createCherryInConnectionFingerprint', () => {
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
    expect(createCherryInConnectionFingerprint(withSecondary)).not.toBe(createCherryInConnectionFingerprint(base))
    expect(createCherryInConnectionFingerprint(withHeaders)).not.toBe(createCherryInConnectionFingerprint(base))
    expect(createCherryInConnectionFingerprint(base)).toBe(createCherryInConnectionFingerprint(copy))
  })

  it('invalidates when the provider default chat endpoint changes', () => {
    const base = { id: 'cherryin', settings: {} } as unknown as Provider
    const switched = { ...base, defaultChatEndpoint: 'openai-responses' } as unknown as Provider
    expect(createCherryInConnectionFingerprint(switched)).not.toBe(createCherryInConnectionFingerprint(base))
  })
})

describe('createCherryInModelFingerprint', () => {
  it('invalidates when supportsStreaming changes', () => {
    const model = cherryInModel()
    const streaming = createCherryInModelFingerprint(model)
    const nonStreaming = createCherryInModelFingerprint({ ...model, supportsStreaming: false })
    expect(nonStreaming).not.toBe(streaming)
  })
})

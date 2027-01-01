import { BrowserWindow } from 'electron'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PreferenceService as PreferenceServiceType } from '../PreferenceService'

vi.unmock('@main/data/PreferenceService')

vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: {
    get: vi.fn(),
    set: vi.fn(),
    getAll: vi.fn(() => ({}))
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('@main/core/lifecycle', () => ({
  BaseService: class {
    protected ipcHandle() {
      return { dispose: () => {} }
    }
    protected registerInterval() {
      return { dispose: () => {} }
    }
    protected registerDisposable(d: unknown) {
      return d
    }
    get isReady() {
      return true
    }
  },
  Injectable: () => () => {},
  ServicePhase: () => () => {},
  DependsOn: () => () => {},
  Phase: { BeforeReady: 'BeforeReady', WhenReady: 'WhenReady' }
}))

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => args),
  eq: vi.fn((a: unknown, b: unknown) => [a, b])
}))

vi.mock('../db/schemas/preference', () => ({
  preferenceTable: { scope: 'scope', key: 'key' }
}))

Object.assign(BrowserWindow, {
  getAllWindows: vi.fn(() => [])
})

describe('PreferenceService.syncCommittedValue', () => {
  let PreferenceService: typeof PreferenceServiceType
  let service: PreferenceServiceType

  beforeAll(async () => {
    ;({ PreferenceService } = await import('../PreferenceService'))
  }, 30_000)

  beforeEach(() => {
    vi.clearAllMocks()
    service = new PreferenceService()
    ;(service as unknown as { cache: Record<string, unknown> }).cache['chat.context_settings.compress.model_id'] =
      'openai::gpt-4o'
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('updates the in-memory cache and notifies subscribers when the value changes', async () => {
    const listener = vi.fn()
    service.subscribeChange('chat.context_settings.compress.model_id', listener)

    await service.syncCommittedValue('chat.context_settings.compress.model_id', null)

    expect(service.get('chat.context_settings.compress.model_id')).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(null, 'openai::gpt-4o')
  })

  it('does not notify subscribers when the committed value matches the cached value', async () => {
    const listener = vi.fn()
    service.subscribeChange('chat.context_settings.compress.model_id', listener)

    await service.syncCommittedValue('chat.context_settings.compress.model_id', 'openai::gpt-4o')

    expect(listener).not.toHaveBeenCalled()
  })
})

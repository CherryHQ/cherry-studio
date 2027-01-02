import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { vaultSecretTable } from '@data/db/schemas/vault'
import { OsKeyStore } from '@data/vault/OsKeyStore'
import { VaultService } from '@data/vault/VaultService'
import { BaseService } from '@main/core/lifecycle'

import { PreferenceService } from '../PreferenceService'

vi.unmock('@main/data/PreferenceService')
vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: { get: vi.fn(), getAll: vi.fn(() => ({})) }
}))

const key = 'feature.file_processing.overrides' as const

describe('file processor override edits', () => {
  const database = setupTestDatabase({ vault: true })
  let service: PreferenceService

  beforeEach(async () => {
    service = new PreferenceService()
    MockApplicationUtils.setService('PreferenceService', service)
    await service._doInit()
    await service.set(key, {
      mistral: { apiKeys: ['saved-key'], capabilities: { image_to_text: { apiHost: 'http://preset.example/v1' } } }
    })
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.clearService('PreferenceService')
  })

  it('applies one field edit without dropping its siblings', async () => {
    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'modelId',
      value: 'custom-mistral-model'
    })

    expect(service.get(key).mistral).toEqual({
      apiKeys: ['saved-key'],
      capabilities: { image_to_text: { apiHost: 'http://preset.example/v1', modelId: 'custom-mistral-model' } }
    })
  })

  it('preserves saved credentials instead of re-encrypting them', async () => {
    const before = database.db.select().from(vaultSecretTable).all()

    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'modelId',
      value: 'custom-mistral-model'
    })

    expect(database.db.select().from(vaultSecretTable).all()).toEqual(before)
    expect(service.get(key).mistral?.apiKeys).toEqual(['saved-key'])
  })

  it('applies an edit while the vault is locked', async () => {
    const original = application.get('VaultService')
    const keyStore = new OsKeyStore('linux', {
      getSelectedStorageBackend: () => 'basic_text',
      isEncryptionAvailable: () => false,
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: vi.fn(),
      decryptStringAsync: vi.fn()
    })
    BaseService.resetInstances()
    const locked = new VaultService(keyStore)
    MockApplicationUtils.setService('VaultService', locked)
    await locked._doInit()
    try {
      expect(locked.isLocked).toBe(true)
      await expect(
        service.applyFileProcessorOptionEdit('mistral', {
          type: 'capability',
          feature: 'image_to_text',
          field: 'modelId',
          value: 'custom-mistral-model'
        })
      ).resolves.toMatchObject({
        mistral: { capabilities: { image_to_text: { modelId: 'custom-mistral-model' } } }
      })
    } finally {
      await locked._doStop()
      MockApplicationUtils.setService('VaultService', original)
    }

    expect(service.get(key).mistral).toEqual({
      apiKeys: ['saved-key'],
      capabilities: { image_to_text: { apiHost: 'http://preset.example/v1', modelId: 'custom-mistral-model' } }
    })
  })

  it('returns the masked override map it committed', async () => {
    const committed = await service.applyFileProcessorOptionEdit('mistral', {
      type: 'apiKeys',
      apiKeys: ['first-key', 'second-key']
    })

    // The reply carries the stored value, masked, so a caller can apply it to its own cache
    // instead of waiting for the preference broadcast.
    expect(committed.mistral?.apiKeys).toHaveLength(2)
    expect(committed.mistral?.apiKeys).not.toContain('first-key')
    expect(committed.mistral?.capabilities?.image_to_text?.apiHost).toBe('http://preset.example/v1')
  })

  it('returns the current map when the edit changes nothing', async () => {
    const committed = await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'apiHost',
      value: 'http://preset.example/v1'
    })

    expect(committed.mistral?.capabilities?.image_to_text?.apiHost).toBe('http://preset.example/v1')
  })

  it('does not write when the edit changes nothing', async () => {
    const write = vi.spyOn(service, 'set')

    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'apiHost',
      value: 'http://preset.example/v1'
    })

    expect(write).not.toHaveBeenCalled()
  })

  it('keeps every overlapping field edit in the stored value and the masked projection', async () => {
    const apiHost = 'http://localhost:11434/v1'
    const modelId = 'my-model'

    await service.applyFileProcessorOptionEdit('minicpm', { type: 'apiKeys', apiKeys: ['first-key'] })
    await service.applyFileProcessorOptionEdit('minicpm', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'apiHost',
      value: apiHost
    })
    const committed = await service.applyFileProcessorOptionEdit('minicpm', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'modelId',
      value: modelId
    })

    // Each edit applied to the value the previous one committed, so the credential and both
    // capability fields survive rather than the last write winning alone.
    const stored = service.get(key).minicpm
    expect(stored?.apiKeys).toHaveLength(1)
    expect(stored?.capabilities?.image_to_text).toEqual({ apiHost, modelId })
    expect(committed.minicpm?.apiKeys).toHaveLength(1)
    expect(committed.minicpm?.capabilities?.image_to_text).toEqual({ apiHost, modelId })
  })

  it('drops a stored field when the edit equals the preset value', async () => {
    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'modelId',
      value: 'custom-mistral-model'
    })
    expect(service.get(key).mistral?.capabilities?.image_to_text?.modelId).toBe('custom-mistral-model')

    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'capability',
      feature: 'image_to_text',
      field: 'modelId',
      value: 'mistral-ocr-latest'
    })

    expect(service.get(key).mistral).toEqual({
      apiKeys: ['saved-key'],
      capabilities: { image_to_text: { apiHost: 'http://preset.example/v1' } }
    })
  })

  it('clears a field so the preset inherits again without leaving an empty capability', async () => {
    await service.applyFileProcessorOptionEdit('mistral', {
      type: 'clearCapabilityField',
      feature: 'image_to_text',
      field: 'apiHost'
    })

    expect(service.get(key).mistral).toEqual({ apiKeys: ['saved-key'] })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'

import { PreferenceService } from '../PreferenceService'

// The renderer suite mocks the shared preference service; this file exercises the real one.
vi.unmock('@data/PreferenceService')

const key = 'feature.file_processing.overrides' as const

const committed = (apiKeys: string[]): FileProcessorOverrides => ({ mistral: { apiKeys } })

describe('PreferenceService.applyCommittedPreferenceWrite', () => {
  let service: PreferenceService
  let push: (value: FileProcessorOverrides) => void

  beforeEach(() => {
    const listeners: Array<(changedKey: string, value: unknown) => void> = []
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        preference: {
          onChanged: (listener: (changedKey: string, value: unknown) => void) => {
            listeners.push(listener)
            return () => {}
          }
        }
      }
    })
    push = (value) => listeners.forEach((listener) => listener(key, value))
    service = new PreferenceService()
  })

  it('applies the committed projection when the reply arrives before the broadcast', async () => {
    await service.applyCommittedPreferenceWrite(key, async () => committed(['first-key', 'second-key']))

    expect(service.getCachedValue(key)?.mistral?.apiKeys).toEqual(['first-key', 'second-key'])
  })

  it('keeps a broadcast that lands while the write is in flight', async () => {
    const staleReply = committed(['first-key'])

    await service.applyCommittedPreferenceWrite(key, async () => {
      push(committed(['first-key', 'second-key']))
      return staleReply
    })

    // The broadcast is newer than the reply, so the reply must not undo it.
    expect(service.getCachedValue(key)?.mistral?.apiKeys).toEqual(['first-key', 'second-key'])
  })
})

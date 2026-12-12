import { describe, expect, it, vi } from 'vitest'

const { loggerError } = vi.hoisted(() => ({
  loggerError: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: loggerError
    })
  }
}))

import { getProviderLabelKey } from '@renderer/i18n/label'
import enUs from '@renderer/i18n/locales/en-us.json'

describe('getProviderLabelKey', () => {
  it('resolves voice provider presets without logging missing keys', () => {
    loggerError.mockClear()

    expect(getProviderLabelKey('elevenlabs')).toBe('provider.elevenlabs')
    expect(getProviderLabelKey('volcengine-speech')).toBe('provider.volcengine-speech')
    expect(loggerError).not.toHaveBeenCalled()

    expect(enUs['provider.elevenlabs']).toBe('ElevenLabs')
    expect(enUs['provider.volcengine-speech']).toBe('Volcengine Speech')
  })
})

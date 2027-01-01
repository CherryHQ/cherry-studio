import { beforeEach, describe, expect, it, vi } from 'vitest'

import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { popup } from '@renderer/services/popup'

import type { PaintingProviderRuntime } from '../../model/types/paintingProviderRuntime'
import { checkProviderEnabled } from '../checkProviderEnabled'

vi.mock('@renderer/services/popup', () => ({ popup: { warning: vi.fn() } }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }))

function runtimeProvider(overrides: Partial<PaintingProviderRuntime> = {}): PaintingProviderRuntime {
  return {
    id: 'zhipu',
    name: 'Zhipu',
    apiHost: 'https://example.com',
    isEnabled: true,
    ...overrides
  }
}

describe('checkProviderEnabled', () => {
  beforeEach(() => {
    vi.mocked(popup.warning).mockReset()
    vi.mocked(openSettingsTab).mockReset()
  })

  it('blocks a disabled provider, offering to navigate to settings', async () => {
    vi.mocked(popup.warning).mockResolvedValue(true)
    const provider = runtimeProvider({ isEnabled: false })

    await expect(checkProviderEnabled(provider)).rejects.toBe('Provider disabled')
    expect(openSettingsTab).toHaveBeenCalledWith(`/settings/provider?id=${provider.id}`)
  })

  it('does not navigate to settings when the disabled-provider prompt is dismissed', async () => {
    vi.mocked(popup.warning).mockResolvedValue(false)
    const provider = runtimeProvider({ isEnabled: false })

    await expect(checkProviderEnabled(provider)).rejects.toBe('Provider disabled')
    expect(openSettingsTab).not.toHaveBeenCalled()
  })

  it('checks enabled status without requesting credentials', async () => {
    const getApiKey = vi.fn()
    const provider = { ...runtimeProvider(), getApiKey }
    await expect(checkProviderEnabled(provider)).resolves.toBeUndefined()
    expect(getApiKey).not.toHaveBeenCalled()
    expect(popup.warning).not.toHaveBeenCalled()
  })
})

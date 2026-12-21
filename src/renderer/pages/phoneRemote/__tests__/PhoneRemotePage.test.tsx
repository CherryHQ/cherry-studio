import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

import PhoneRemotePage from '../PhoneRemotePage'

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => ({
    apiGatewayConfig: { enabled: false, host: '127.0.0.1', port: 23333, apiKey: '' },
    apiGatewayRunning: false,
    apiGatewayLoading: false,
    startApiGateway: vi.fn()
  })
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useCherryCloudReceipt', () => ({
  useCherryCloudReceipt: () => ({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn(async () => undefined) }, useIpcOn: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (enUS as Record<string, string>)[key] ?? key })
}))

describe('PhoneRemotePage', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
  })

  it('opens the shared panel under the Phone Remote title and advances the shared onboarding step', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    const { container } = render(<PhoneRemotePage />)

    expect(container.querySelector('[data-ui~="phone-remote.view"]')).toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.title'])).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] }))
    expect(MockUseCacheUtils.getPersistCacheValue('settings.device_connections.step')).toBe('connect')
  })

  it.each(['click', 'enter'])('returns to the top when advancing to pairing via %s', async (input) => {
    const user = userEvent.setup()
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    const { rerender } = render(<PhoneRemotePage />)
    const button = screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })
    const viewport = button.closest('[data-slot="scroll-area-viewport"]')!
    viewport.scrollTop = 411

    if (input === 'click') {
      await user.click(button)
    } else {
      button.focus()
      await user.keyboard('{Enter}')
    }

    rerender(<PhoneRemotePage />)
    expect(screen.getByRole('heading', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
    expect(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] })).toBeVisible()
    expect(viewport.scrollTop).toBe(0)
  })

  it('returns to the top when going back to the download step', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'connect')
    const { rerender } = render(<PhoneRemotePage />)
    const back = screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] })
    const viewport = back.closest('[data-slot="scroll-area-viewport"]')!
    viewport.scrollTop = 200

    await userEvent.click(back)
    rerender(<PhoneRemotePage />)

    expect(screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })).toBeVisible()
    expect(viewport.scrollTop).toBe(0)
  })

  it('preserves the scroll position when reopening the same step', () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <PhoneRemotePage />
      </Activity>
    )
    const { rerender } = render(page('visible'))
    const button = screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })
    const viewport = button.closest('[data-slot="scroll-area-viewport"]')!
    viewport.scrollTop = 411

    rerender(page('hidden'))
    rerender(page('visible'))

    expect(viewport.scrollTop).toBe(411)
  })
})

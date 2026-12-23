import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { assert, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { WindowFrameProvider } from '@renderer/components/chat/shell/WindowFrameContext'
import enUS from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { isMac } from '@renderer/utils/platform'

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

  it('lets a detached window retry again after a failed identity recovery', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'connect')
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.identity_failure', { status: 'retry' })
    const route = 'api_gateway.remote.recover_identity'
    const request = vi.mocked(ipcApi.request)
    render(
      <WindowFrameProvider value={{ mode: 'window' }}>
        <PhoneRemotePage />
      </WindowFrameProvider>
    )
    expect(request).toHaveBeenCalledWith(route, { action: 'check' })

    const retry = screen.getByRole('button', { name: enUS['common.retry'] })
    request.mockResolvedValueOnce(false)
    await userEvent.click(retry)
    expect(request).toHaveBeenLastCalledWith(route, { action: 'retry' })
    expect(toast.error).toHaveBeenCalledWith(enUS['deviceConnections.identity.unavailable'])
    const warning = isMac ? enUS['deviceConnections.identity.keychain'] : enUS['deviceConnections.identity.unavailable']
    expect(screen.getByText(warning)).toBeVisible()
    expect(retry).toBeVisible()
    expect(retry).toBeEnabled()

    request.mockResolvedValueOnce(true)
    await userEvent.click(retry)
    expect(request).toHaveBeenLastCalledWith(route, { action: 'retry' })
    expect(toast.success).toHaveBeenCalledWith(enUS['common.success'])
    expect(retry).toBeEnabled()
  })

  it('starts the pairing step at the top after scrolling down to continue', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    const { rerender } = render(<PhoneRemotePage />)

    const continueButton = screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })
    const viewport = continueButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    assert(viewport, 'The download button is in a scroll viewport')
    // jsdom has no layout. Seed the scroll offset measured at 800 × 540 and 150% zoom in #29410.
    viewport.scrollTop = 411.33

    await userEvent.click(continueButton)
    // The persistent cache mock exposes writes on the next render.
    rerender(<PhoneRemotePage />)

    expect(screen.getByRole('heading', { name: enUS['deviceConnections.pairing.title'] })).toBeInTheDocument()
    const method = screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] })
    expect(method.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')?.scrollTop).toBe(0)
  })

  it.each([
    { size: '480 × 400', width: 240, bottom: 200, headingTop: 288, downloadScroll: 856.25 },
    { size: '400 × 300', width: 200, bottom: 150, headingTop: 328, downloadScroll: 913.75 }
  ])(
    'brings the pairing heading into view at $size and 200% zoom',
    async ({ width, bottom, headingTop, downloadScroll }) => {
      MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
      const { rerender } = render(<PhoneRemotePage />)
      const user = userEvent.setup()
      const continueButton = screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })
      const viewport = continueButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
      assert(viewport, 'The download button is in a scroll viewport')
      viewport.scrollTop = downloadScroll

      // Replay the detached viewport and heading bounds measured by QA in #29494.
      const viewportBounds = new DOMRect(0, 38, width, bottom - 38)
      const title = enUS['deviceConnections.pairing.title']
      const getBounds = HTMLElement.prototype.getBoundingClientRect
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (this === viewport) return viewportBounds
          if (this.matches('h2, [role="heading"]') && this.textContent === title) {
            return new DOMRect(24, headingTop - viewport.scrollTop, 150, 20)
          }
          return getBounds.call(this)
        })
      onTestFinished(() => {
        bounds.mockRestore()
      })

      await user.click(continueButton)
      rerender(<PhoneRemotePage />)

      const heading = screen.getByRole('heading', { name: title }).getBoundingClientRect()
      expect(heading.top).toBeGreaterThanOrEqual(viewportBounds.top)
      expect(heading.bottom).toBeLessThanOrEqual(viewportBounds.bottom)
    }
  )
})

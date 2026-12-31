import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

import { Route } from '../device-connections'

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

describe('Settings device connections route', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  })

  it('resumes the onboarding step already advanced from the desktop Mobile page', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'connect')
    const root = createRootRoute()
    const settingsEntry = createRoute({
      getParentRoute: () => root,
      path: '/settings/device-connections',
      component: Route.options.component
    })
    const router = createRouter({
      routeTree: root.addChildren([settingsEntry]),
      history: createMemoryHistory({ initialEntries: ['/settings/device-connections'] })
    })
    await router.load()
    render(<RouterProvider router={router} />)

    expect(await screen.findByText(enUS['deviceConnections.title'])).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
  })
})

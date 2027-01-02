import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { mockUseQuery, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render as renderReact, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, type PropsWithChildren, type ReactElement } from 'react'
import { type Cache, SWRConfig } from 'swr'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as SettingsPrimitives from '@renderer/components/SettingsPrimitives'
import enUS from '@renderer/i18n/locales/en-us.json'
import { toast } from '@renderer/services/toast'
import type { OutputFor } from '@shared/ipc/types'

const {
  androidDownloadMock,
  invitationMock,
  requestMock,
  accountMock,
  useApiGatewayMock,
  useIpcOnMock,
  addressOptionsMock
} = vi.hoisted(() => ({
  androidDownloadMock: vi.fn(),
  invitationMock: vi.fn(),
  addressOptionsMock: vi.fn(),
  requestMock: vi.fn(),
  accountMock: vi.fn(),
  useApiGatewayMock: vi.fn(),
  useIpcOnMock: vi.fn()
}))

vi.mock('@renderer/hooks/useCherryCloudReceipt', () => ({ useCherryCloudReceipt: () => accountMock() }))

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

vi.mock('@renderer/components/SettingsPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof SettingsPrimitives>()),
  SettingsContentColumn: ({ children }: PropsWithChildren) => <main>{children}</main>
}))

vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => useApiGatewayMock()
}))

vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: requestMock }, useIpcOn: useIpcOnMock }))
vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ title, value }: { title: string; value: string }) => (
    <output role="img" aria-label={title} data-value={value} />
  )
}))
vi.mock('react-i18next', () => {
  const t = (key: keyof typeof enUS, options?: Record<string, string | number | undefined>) =>
    enUS[key].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? ''))
  return { useTranslation: () => ({ t }) }
})

import { DeviceConnectionsPanel } from '../DeviceConnectionsPanel'

const androidDownloadUrl =
  'https://github.com/CherryHQ/cherry-studio-app/releases/download/v0.1.2/cherry-studio-0.1.2-android.apk'

function render(ui: ReactElement, cache?: Cache) {
  const provider = () => cache ?? new Map()
  return renderReact(ui, {
    wrapper: ({ children }) => (
      <SWRConfig value={cache ? { provider, dedupingInterval: 0 } : { provider }}>{children}</SWRConfig>
    )
  })
}

const createInvitation = (invitationId: string): OutputFor<'api_gateway.remote.create_invitation'> => ({
  advertisedEndpoint: null,
  endpoints: [{ host: '192.168.1.8', port: 24444, security: 'ws' }],
  hostname: 'desktop',
  port: 24444,
  addresses: ['192.168.1.8'],
  addressOptions: [{ address: '192.168.1.8', interfaceName: 'en0' }],
  invitationId,
  invitationSecret: 'secret',
  desktopIdentity: '12D3KooWDesktop',
  protocolVersions: [1],
  expiresAt: new Date(Date.now() + 60_000).toISOString()
})

const claim: OutputFor<'api_gateway.remote.list_claims'>[number] = {
  claimId: 'claim-1',
  deviceName: 'My phone',
  platform: 'ios',
  capabilities: ['configuration', 'agent'],
  verificationCode: '123456',
  expiresAt: new Date(Date.now() + 60_000).toISOString()
}

const device = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'My phone',
  platform: 'android',
  remoteAccess: { capabilities: ['agent' as const] },
  createdAt: '2026-09-15T00:00:00.000Z',
  updatedAt: '2026-09-15T00:00:00.000Z'
}

const browserMethods = ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const
const originalMethods = browserMethods.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))
beforeAll(() => {
  for (const name of browserMethods)
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      value: name === 'hasPointerCapture' ? () => false : () => {}
    })
})
afterAll(() => {
  browserMethods.forEach((name, index) => {
    const original = originalMethods[index]
    if (original) Object.defineProperty(HTMLElement.prototype, name, original)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  })
})

async function openCustomSettings(user: ReturnType<typeof userEvent.setup>) {
  const back =
    screen.queryByRole('button', { name: enUS['deviceConnections.setup.back'] }) ??
    screen.queryByRole('button', { name: enUS['common.close'] })
  if (back) await user.click(back)
  if (screen.queryByRole('region', { name: enUS['deviceConnections.lan.title'] })) return
  const method = await screen.findByRole('combobox', { name: enUS['deviceConnections.relay.method'] })
  if (method.textContent !== enUS['deviceConnections.relay.customize']) {
    await user.click(method)
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.customize'] }))
  }
  await user.click(await screen.findByRole('radio', { name: enUS['deviceConnections.lan.title'] }))
  await screen.findByRole('region', { name: enUS['deviceConnections.lan.title'] })
}
async function scanLan(user = userEvent.setup()) {
  await openCustomSettings(user)
  const trigger =
    screen.queryByRole('button', { name: enUS['deviceConnections.pairing.title'] }) ??
    screen.getByRole('button', { name: enUS['deviceConnections.setup.scan_action'] })
  await user.click(trigger)
}
async function editDirectAddress(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
  await user.click(screen.getByRole('option', { name: enUS['deviceConnections.endpoint.title'] }))
}
const directSettings = () => within(screen.getByRole('region', { name: enUS['deviceConnections.lan.title'] }))

describe('DeviceConnectionsPanel', () => {
  it('can save a self-hosted address, enable it, and switch back without losing the address', async () => {
    const user = userEvent.setup()
    const origin = 'https://relay.example.com'
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', false)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    render(<DeviceConnectionsPanel />)
    await user.click(screen.getByRole('radio', { name: enUS['deviceConnections.setup.self_hosted'] }))
    const address = screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] })
    await user.type(address, origin)
    expect(invitationMock).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: enUS['common.save'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(origin)
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.connect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(origin)

    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.relay.method'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.title'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('official')
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(origin)

    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: enUS['deviceConnections.relay.address'] })).not.toBeInTheDocument()
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
    expect(screen.getByRole('button', { name: enUS['deviceConnections.relay.connect'] })).toBeVisible()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(origin)
  })

  it('saves only its own self-hosted draft while another panel instance stays mounted', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', false)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    // The app tab and the Settings tab can both keep a panel mounted in one document.
    const hiddenTab = within(render(<DeviceConnectionsPanel />).container)
    const activeTab = within(render(<DeviceConnectionsPanel />).container)
    for (const [tab, origin] of [
      [hiddenTab, 'https://hidden.example.com'],
      [activeTab, 'https://active.example.com']
    ] as const) {
      await user.click(tab.getByRole('radio', { name: enUS['deviceConnections.setup.self_hosted'] }))
      await user.type(tab.getByPlaceholderText('https://relay.example.com'), origin)
    }

    await user.click(activeTab.getByRole('button', { name: enUS['common.save'] }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(
        'https://active.example.com'
      )
    )
  })

  it('exposes the full selected connection method on hover when the label is truncated', async () => {
    const user = userEvent.setup()
    const official = enUS['deviceConnections.relay.title']
    const custom = enUS['deviceConnections.relay.customize']
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    render(<DeviceConnectionsPanel />)
    const method = () => screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] })

    expect.soft(method()).toHaveAttribute('title', official)
    expect.soft(within(method()).getByText(official)).toHaveClass('truncate', 'min-w-0')
    await user.click(method())
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([official, custom])
    await user.click(screen.getByRole('option', { name: custom }))
    await waitFor(() => expect(method()).toHaveTextContent(custom))
    expect.soft(method()).toHaveAttribute('title', custom)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('custom')

    await user.click(method())
    await user.click(screen.getByRole('option', { name: official }))
    await waitFor(() => expect(method()).toHaveTextContent(official))
    expect.soft(method()).toHaveAttribute('title', official)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('official')
  })

  it('keeps the active Relay when the menu is dismissed and stops it when choosing an unconfigured service', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
    render(<DeviceConnectionsPanel />)
    const method = await screen.findByRole('combobox', { name: enUS['deviceConnections.relay.method'] })

    await user.click(method)
    expect(screen.getAllByRole('option')).toHaveLength(2)
    await user.keyboard('{Escape}')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    await user.click(method)
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.customize'] }))
    expect(await screen.findByRole('radio', { name: enUS['deviceConnections.lan.title'] })).toBeChecked()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
  })

  it('keeps customization out of the install step and discards an unconfirmed address', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'auto')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
    const user = userEvent.setup()
    const { rerender } = render(<DeviceConnectionsPanel />)
    expect(screen.queryByRole('combobox', { name: enUS['deviceConnections.relay.method'] })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] }))
    rerender(<DeviceConnectionsPanel />)

    await openCustomSettings(user)
    await user.click(screen.getByRole('radio', { name: enUS['deviceConnections.setup.self_hosted'] }))
    await user.type(
      screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] }),
      'https://relay.example.com'
    )
    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.title'] }))
    await vi.waitFor(() =>
      expect(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.method'] })).toHaveTextContent(
        enUS['deviceConnections.relay.title']
      )
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe('')

    await openCustomSettings(user)
    await user.click(screen.getByRole('radio', { name: enUS['deviceConnections.setup.self_hosted'] }))
    expect(screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] })).toHaveValue('')
  })

  it('offers a v4 invitation through Relay when LAN is off', async () => {
    const relay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'a'.repeat(64) }
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayRunning: false
    })
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: relay
    })
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', 'https://custom.example.com')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    invitationMock.mockResolvedValue({
      ...createInvitation('relay'),
      relay,
      endpoints: [],
      addresses: [],
      addressOptions: []
    })
    render(<DeviceConnectionsPanel />)
    expect(screen.queryByRole('list', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] }))
    const qr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(qr.getAttribute('data-value')!)).toMatchObject({ v: 4, endpoints: [], relay })
    expect(screen.queryByRole('combobox', { name: enUS['deviceConnections.pairing.address'] })).not.toBeInTheDocument()
  })

  it('omits LAN endpoints from the Relay v4 QR payload even when LAN is enabled', async () => {
    const relay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'd'.repeat(64) }
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: relay
    })
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    invitationMock.mockResolvedValue({
      ...createInvitation('relay-with-lan'),
      relay
    })
    render(<DeviceConnectionsPanel />)
    await userEvent.setup().click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] }))
    const qr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    const payload = JSON.parse(qr.getAttribute('data-value')!)
    expect(payload).toMatchObject({ v: 4, endpoints: [], relay })
    expect(JSON.stringify(payload)).not.toContain('192.168.1.8')
  })

  it('exits onboarding after signing in and connecting Cherry Relay', async () => {
    const officialRelay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'b'.repeat(64) }
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
    invitationMock.mockResolvedValue({
      ...createInvitation('official-relay'),
      relay: officialRelay,
      endpoints: [],
      addresses: [],
      addressOptions: []
    })
    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)

    expect(screen.getByRole('list', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
    expect(screen.getByRole('region', { name: enUS['deviceConnections.showcase.title'] })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))

    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-in' } }, reload: vi.fn() })
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: officialRelay
    })
    view.rerender(<DeviceConnectionsPanel />)

    expect(screen.queryByRole('list', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.relay.status.connected'])).toBeVisible()
    expect(screen.getByRole('heading', { name: enUS['deviceConnections.devices.title'] })).toBeVisible()
    expect(screen.getByText(enUS['deviceConnections.devices.empty'])).toBeVisible()

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] }))
    const qr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(qr.getAttribute('data-value')!)).toMatchObject({ v: 4, relay: officialRelay })

    await user.click(screen.getByRole('button', { name: enUS['common.close'] }))
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()

    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.off'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
    )
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'disabled' })
    view.rerender(<DeviceConnectionsPanel />)

    expect(screen.queryByRole('list', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.relay.status.off'])).toBeVisible()

    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.relay.title'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('official')
  })

  it('keeps Relay and LAN independent in management view without unexpected disconnects', async () => {
    const officialRelay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'e'.repeat(64) }
    const customOrigin = 'https://relay.example.com'
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: officialRelay
    })
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)

    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    const lanSwitch = screen.getByRole('switch', { name: enUS['deviceConnections.lan.title'] })
    expect(lanSwitch).not.toBeChecked()
    await user.click(lanSwitch)
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('api_gateway.lan.set_enabled', { enabled: true }))
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)

    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.setup.self_hosted'] }))
    expect(screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] })).toBeVisible()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('official')

    await user.type(screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] }), customOrigin)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.saveAndConnect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(customOrigin)
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('custom')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
  })

  it('defaults to Relay QR and allows switching to LAN when both channels are active', async () => {
    const officialRelay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'f'.repeat(64) }
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: officialRelay
    })
    invitationMock.mockResolvedValue({
      ...createInvitation('dual-channel'),
      relay: officialRelay
    })

    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] }))
    const qr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(qr.getAttribute('data-value')!)).toMatchObject({ v: 4, endpoints: [], relay: officialRelay })

    const switcher = screen.getByRole('radiogroup', { name: enUS['deviceConnections.setup.path'] })
    await user.click(within(switcher).getByRole('radio', { name: enUS['deviceConnections.pairing.channel.lan'] }))

    await waitFor(() => {
      const lanQr = screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] })
      expect(JSON.parse(lanQr.getAttribute('data-value')!)).toMatchObject({
        v: 2,
        ips: ['192.168.1.8'],
        port: 24444
      })
    })
  })

  it('disables pairing and guides user when both Relay and LAN are off in management view', () => {
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', false)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'disabled' })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayRunning: false,
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })

    render(<DeviceConnectionsPanel />)

    expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeDisabled()
    expect(screen.getByText(enUS['deviceConnections.pairing.enableChannelHint'])).toBeVisible()
  })

  it.each(['https://cherry-studio-relay.cherryai.com', 'https://cherry-studio-relay.cherryai.com.cn'])(
    'shows sign-in requirement instead of connecting when saving official relay origin %s as self-hosted',
    async (officialOrigin) => {
      MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', false)
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
      MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'disabled' })
      MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
      useApiGatewayMock.mockReturnValue({
        ...useApiGatewayMock(),
        apiGatewayRunning: false,
        apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
      })
      accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

      const assertSignInRequiredState = () => {
        expect(screen.queryByText(enUS['deviceConnections.relay.status.connecting'])).not.toBeInTheDocument()
        expect(screen.getByText(enUS['deviceConnections.relay.status.disconnected'])).toBeVisible()
        expect(screen.getByText(enUS['deviceConnections.relay.status.signInPrompt'])).toBeVisible()
        expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()
        expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeDisabled()
      }

      const user = userEvent.setup()
      const view = render(<DeviceConnectionsPanel />)

      await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
      await user.click(screen.getByRole('option', { name: enUS['deviceConnections.setup.self_hosted'] }))
      await user.type(screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] }), officialOrigin)
      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.saveAndConnect'] }))

      await waitFor(() => {
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('custom')
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(officialOrigin)
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
      })
      assertSignInRequiredState()

      MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
      view.rerender(<DeviceConnectionsPanel />)
      assertSignInRequiredState()

      // Closing and reopening Device Connection Management must preserve the sign-in entry.
      view.unmount()
      const reopened = render(<DeviceConnectionsPanel />)
      assertSignInRequiredState()

      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
      await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))

      accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-in' } }, reload: vi.fn() })
      MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
        status: 'connected',
        endpoint: { origin: officialOrigin, targetId: 'a'.repeat(64) }
      })
      reopened.rerender(<DeviceConnectionsPanel />)

      expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()
      expect(
        screen.getByText(enUS['deviceConnections.relay.status.connectedOrigin'].replace('{{origin}}', officialOrigin))
      ).toBeVisible()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeEnabled()
    }
  )

  it.each([
    ['official', ''],
    ['custom', 'https://cherry-studio-relay.cherryai.com']
  ] as const)(
    'lets users cancel a pending login and retry in management view (mode: %s, origin: %s)',
    async (relayMode, relayOrigin) => {
      MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', relayMode)
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
      MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', relayOrigin)
      MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
      MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
      useApiGatewayMock.mockReturnValue({
        ...useApiGatewayMock(),
        apiGatewayRunning: false,
        apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
      })
      accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

      const pendingLogins: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
      requestMock.mockImplementation(async (name: string) => {
        if (name === 'cherry_cloud.login.start') {
          accountMock.mockReturnValue({ receipt: { status: { phase: 'authorizing' } }, reload: vi.fn() })
          const pending = Promise.withResolvers<unknown>()
          pendingLogins.push(pending)
          return pending.promise
        }
        if (name === 'cherry_cloud.login.cancel') {
          accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
          const active = pendingLogins.at(-1)
          active?.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
          return { phase: 'signed-out' }
        }
        if (name === 'api_gateway.remote.list_claims') return []
        return undefined
      })

      const user = userEvent.setup()
      render(<DeviceConnectionsPanel />)

      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
      await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))
      expect(screen.getByRole('button', { name: enUS['settings.provider.cherry_cloud.signing_in'] })).toBeDisabled()
      expect(screen.getByRole('button', { name: enUS['common.cancel'] })).toBeEnabled()

      await user.click(screen.getByRole('button', { name: enUS['common.cancel'] }))
      await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.cancel'))
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: enUS['common.cancel'] })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()
      })

      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
      await waitFor(() => {
        const starts = requestMock.mock.calls.filter(([name]) => name === 'cherry_cloud.login.start')
        expect(starts).toHaveLength(2)
      })
      if (relayMode === 'custom') {
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('custom')
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(relayOrigin)
      }

      await act(async () => {
        for (const pending of pendingLogins) {
          pending.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
        }
      })
    }
  )

  it('keeps cancel and retry available after remounting while login is authorizing', async () => {
    const officialOrigin = 'https://cherry-studio-relay.cherryai.com'
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', officialOrigin)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayRunning: false,
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

    const pendingLogins: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'cherry_cloud.login.start') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'authorizing' } }, reload: vi.fn() })
        const pending = Promise.withResolvers<unknown>()
        pendingLogins.push(pending)
        return pending.promise
      }
      if (name === 'cherry_cloud.login.cancel') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
        const active = pendingLogins.at(-1)
        active?.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
        return { phase: 'signed-out' }
      }
      if (name === 'api_gateway.remote.list_claims') return []
      return undefined
    })

    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))

    view.unmount()
    render(<DeviceConnectionsPanel />)

    expect(screen.getByRole('button', { name: enUS['settings.provider.cherry_cloud.signing_in'] })).toBeDisabled()
    expect(screen.getByRole('button', { name: enUS['common.cancel'] })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: enUS['common.cancel'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.cancel'))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: enUS['common.cancel'] })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()
    })

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => {
      const starts = requestMock.mock.calls.filter(([name]) => name === 'cherry_cloud.login.start')
      expect(starts).toHaveLength(2)
    })

    await act(async () => {
      for (const pending of pendingLogins) {
        pending.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
      }
    })
  })

  it('keeps cancel and retry available after disconnecting and reconnecting relay while authorizing', async () => {
    const officialOrigin = 'https://cherry-studio-relay.cherryai.com'
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', officialOrigin)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayRunning: false,
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

    const pendingLogins: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'cherry_cloud.login.start') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'authorizing' } }, reload: vi.fn() })
        const pending = Promise.withResolvers<unknown>()
        pendingLogins.push(pending)
        return pending.promise
      }
      if (name === 'cherry_cloud.login.cancel') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
        const active = pendingLogins.at(-1)
        active?.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
        return { phase: 'signed-out' }
      }
      if (name === 'api_gateway.remote.list_claims') return []
      return undefined
    })

    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.disconnect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
    )
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'disabled' })
    view.rerender(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.setup.self_hosted'] }))
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.connect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    )
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    view.rerender(<DeviceConnectionsPanel />)

    expect(screen.getByRole('button', { name: enUS['settings.provider.cherry_cloud.signing_in'] })).toBeDisabled()
    expect(screen.getByRole('button', { name: enUS['common.cancel'] })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: enUS['common.cancel'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.cancel'))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: enUS['common.cancel'] })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()
    })

    await act(async () => {
      for (const pending of pendingLogins) {
        pending.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
      }
    })
  })

  it('recovers from external cancel after disconnecting and reconnecting relay', async () => {
    const officialOrigin = 'https://cherry-studio-relay.cherryai.com'
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', officialOrigin)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayRunning: false,
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

    const pendingLogin = Promise.withResolvers<unknown>()
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'cherry_cloud.login.start') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'authorizing' } }, reload: vi.fn() })
        return pendingLogin.promise
      }
      if (name === 'api_gateway.remote.list_claims') return []
      return undefined
    })

    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.disconnect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(false)
    )
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'disabled' })
    view.rerender(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.setup.self_hosted'] }))
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.connect'] }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    )
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    view.rerender(<DeviceConnectionsPanel />)

    expect(screen.getByRole('button', { name: enUS['common.cancel'] })).toBeEnabled()

    // External cancellation or timeout moves main status back to signed-out while the abandoned login promise is still pending.
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
    view.rerender(<DeviceConnectionsPanel />)

    expect(screen.queryByRole('button', { name: enUS['common.cancel'] })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()

    await act(async () => {
      pendingLogin.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
    })
  })

  it('lets users cancel a pending login and retry in onboarding view', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', false)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

    const pendingLogins: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'cherry_cloud.login.start') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'authorizing' } }, reload: vi.fn() })
        const pending = Promise.withResolvers<unknown>()
        pendingLogins.push(pending)
        return pending.promise
      }
      if (name === 'cherry_cloud.login.cancel') {
        accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
        const active = pendingLogins.at(-1)
        active?.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
        return { phase: 'signed-out' }
      }
      if (name === 'app.mobile.get_android_download_url') return androidDownloadMock()
      if (name === 'api_gateway.remote.list_claims') return []
      if (name === 'api_gateway.remote.list_address_options') return addressOptionsMock()
      if (name === 'api_gateway.remote.create_invitation') return invitationMock()
      return undefined
    })

    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))
    expect(screen.getByRole('button', { name: enUS['settings.provider.cherry_cloud.signing_in'] })).toBeDisabled()
    expect(screen.getByRole('button', { name: enUS['common.cancel'] })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: enUS['common.cancel'] }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.cancel'))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: enUS['common.cancel'] })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeEnabled()
    })

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await waitFor(() => {
      const starts = requestMock.mock.calls.filter(([name]) => name === 'cherry_cloud.login.start')
      expect(starts).toHaveLength(2)
    })

    await act(async () => {
      for (const pending of pendingLogins) {
        pending.resolve({ outcome: 'cancelled', status: { phase: 'signed-out' } })
      }
    })
  })

  it('shows upgrade plan action instead of connecting when official origin in self-hosted mode requires entitlement', () => {
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue(
      'feature.remote_access.relay_origin',
      'https://cherry-studio-relay.cherryai.com'
    )
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'entitlement_required' })

    render(<DeviceConnectionsPanel />)

    expect(screen.queryByText(enUS['deviceConnections.relay.status.connecting'])).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.relay.status.entitlement_required'])).toBeVisible()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.relay.view_plans'] })).toBeVisible()
  })

  it('keeps self-hosted draft isolated from sign-in prompts and preserves non-official relay states', async () => {
    const customOrigin = 'https://relay.example.com'
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_origin', '')
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })

    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)

    expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeVisible()

    await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.relay.section'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.setup.self_hosted'] }))

    expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.relay.status.configureCustom'])).toBeVisible()

    await user.type(screen.getByRole('textbox', { name: enUS['deviceConnections.relay.address'] }), customOrigin)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.saveAndConnect'] }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_mode')).toBe('custom')
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_origin')).toBe(customOrigin)
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    })

    expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.relay.status.connecting'])).toBeVisible()

    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'connecting' })
    view.rerender(<DeviceConnectionsPanel />)
    expect(screen.getByText(enUS['deviceConnections.relay.status.connecting'])).toBeVisible()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()

    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'unavailable' })
    view.rerender(<DeviceConnectionsPanel />)
    expect(screen.getByText(enUS['deviceConnections.relay.status.unavailable'])).toBeVisible()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()

    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: { origin: customOrigin, targetId: 'b'.repeat(64) }
    })
    view.rerender(<DeviceConnectionsPanel />)
    expect(
      screen.getByText(enUS['deviceConnections.relay.status.connectedOrigin'].replace('{{origin}}', customOrigin))
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.setup.login'] })).not.toBeInTheDocument()
  })

  it('renders management view for already-paired devices and pairs on demand', async () => {
    const officialRelay = { origin: 'https://cherry-studio-relay.cherryai.com', targetId: 'c'.repeat(64) }
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_mode', 'official')
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.relay_enabled', true)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', {
      status: 'connected',
      endpoint: officialRelay
    })
    invitationMock.mockResolvedValue({
      ...createInvitation('additional-device'),
      relay: officialRelay,
      endpoints: [],
      addresses: [],
      addressOptions: []
    })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    expect(screen.queryByRole('list', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: enUS['deviceConnections.setup.connection'] })).toBeVisible()
    expect(screen.getByText(device.name)).toBeVisible()

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] }))
    expect(await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
    expect(screen.getByRole('heading', { name: enUS['deviceConnections.setup.connection'] })).toBeVisible()

    await user.click(screen.getByRole('button', { name: enUS['common.close'] }))
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
  })

  it('lets a signed-out user start pairing with a single sign-in action', async () => {
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-out' } }, reload: vi.fn() })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] }))
    await vi.waitFor(() => expect(requestMock).toHaveBeenCalledWith('cherry_cloud.login.start'))
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
  })

  it('lets users enable Relay and see account actions while direct pairing is available', async () => {
    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)
    const pairingQr = { name: enUS['deviceConnections.pairing.title'] }
    expect(screen.queryByRole('img', pairingQr)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.relay.connect'] }))
    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.relay_enabled')).toBe(true)
    )

    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'sign_in_required' })
    view.rerender(<DeviceConnectionsPanel />)
    expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.login'] })).toBeVisible()
    expect(screen.queryByRole('img', pairingQr)).not.toBeInTheDocument()

    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.relay_status', { status: 'entitlement_required' })
    view.rerender(<DeviceConnectionsPanel />)
    expect(screen.getByRole('button', { name: enUS['deviceConnections.relay.view_plans'] })).toBeVisible()
    expect(screen.queryByRole('img', pairingQr)).not.toBeInTheDocument()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.stubGlobal('__APP_EDITION__', 'global')
  })

  it.each([
    ['dropdown', 'https://Desktop.example.com:24443', 'wss'],
    ['blank address', 'http://Desktop.example.com:24443/', 'ws'],
    ['blank address after interface removal', 'https://Desktop.example.com:24443', 'wss']
  ])(
    'preserves the entered address and restores automatic addresses via %s',
    async (resetMethod, inputUrl, security) => {
      const user = userEvent.setup()
      const automatic = createInvitation('automatic')
      automatic.addresses.push('100.94.33.58')
      automatic.addressOptions.push({ address: '100.94.33.58', interfaceName: 'utun6' })
      invitationMock.mockResolvedValue(automatic)
      const { rerender } = render(<DeviceConnectionsPanel />)
      await openCustomSettings(user)
      await user.click(screen.getByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
      await user.click(screen.getByRole('option', { name: '192.168.1.8 (en0)' }))
      await openCustomSettings(user)
      await editDirectAddress(user)
      await user.type(screen.getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] }), inputUrl)
      const endpoint = { host: 'desktop.example.com', port: 24443, security }
      invitationMock.mockResolvedValue({
        ...createInvitation('custom'),
        advertisedEndpoint: endpoint,
        endpoints: [endpoint]
      })
      await user.click(directSettings().getByRole('button', { name: enUS['common.save'] }))
      await vi.waitFor(() =>
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.advertised_endpoint')).toEqual({
          ...endpoint,
          inputUrl
        })
      )
      rerender(<DeviceConnectionsPanel />)
      await scanLan(user)
      await vi.waitFor(() => {
        const qr = JSON.parse(
          screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] }).getAttribute('data-value')!
        )
        expect(qr).toMatchObject({
          v: 3,
          endpoints: [endpoint],
          invitationId: 'custom',
          desktopIdentity: '12D3KooWDesktop'
        })
        expect(qr).not.toHaveProperty('ips')
      })
      await openCustomSettings(user)
      expect(screen.getByRole('combobox', { name: enUS['deviceConnections.pairing.address'] })).toHaveTextContent(
        inputUrl
      )
      await openCustomSettings(user)
      await editDirectAddress(user)
      expect(screen.getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] })).toHaveValue(inputUrl)
      await user.click(directSettings().getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] }))
      await user.keyboard('{Escape}')
      await openCustomSettings(user)
      if (resetMethod === 'blank address after interface removal') {
        automatic.addresses = ['100.94.33.58']
        automatic.addressOptions = [{ address: '100.94.33.58', interfaceName: 'utun6' }]
      }
      invitationMock.mockResolvedValue(automatic)
      if (resetMethod === 'dropdown') {
        await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
        await user.click(screen.getByRole('option', { name: enUS['deviceConnections.pairing.automatic'] }))
      } else {
        await editDirectAddress(user)
        await user.clear(screen.getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] }))
        await user.click(directSettings().getByRole('button', { name: enUS['common.save'] }))
      }
      await vi.waitFor(() =>
        expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.advertised_endpoint')).toBeNull()
      )
      rerender(<DeviceConnectionsPanel />)
      await scanLan(user)
      await vi.waitFor(() =>
        expect(
          JSON.parse(
            screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] }).getAttribute('data-value')!
          )
        ).toMatchObject({ v: 2, ips: automatic.addresses, port: 24444 })
      )
      await openCustomSettings(user)
      expect(screen.getByRole('combobox', { name: enUS['deviceConnections.pairing.address'] })).toHaveTextContent(
        enUS['deviceConnections.pairing.automatic']
      )
    }
  )

  it('opens an existing endpoint saved without an original input URL', async () => {
    const endpoint = { host: 'desktop.example.com', port: 443, security: 'wss' as const }
    MockUsePreferenceUtils.setPreferenceValue('feature.remote_access.advertised_endpoint', endpoint)
    invitationMock.mockResolvedValue({
      ...createInvitation('existing'),
      advertisedEndpoint: endpoint,
      endpoints: [endpoint]
    })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await openCustomSettings(user)
    await editDirectAddress(user)
    expect(screen.getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] })).toHaveValue(
      'wss://desktop.example.com:443/v1/remote/connect'
    )
  })

  it('keeps the saved destination unchanged after an invalid loopback edit', async () => {
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await openCustomSettings(user)
    await editDirectAddress(user)
    await user.type(
      screen.getByRole('textbox', { name: enUS['deviceConnections.pairing.address'] }),
      'http://127.0.0.1:23333'
    )
    await user.click(directSettings().getByRole('button', { name: enUS['common.save'] }))
    expect(await screen.findByText(enUS['deviceConnections.endpoint.invalid'])).toBeVisible()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.remote_access.advertised_endpoint')).toBeNull()
  })

  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    vi.stubGlobal('__APP_EDITION__', 'global')
    MockUseDataApiUtils.resetMocks()
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
    invitationMock.mockReset().mockResolvedValue(createInvitation('default'))
    addressOptionsMock.mockReset().mockResolvedValue(createInvitation('local').addressOptions)
    androidDownloadMock.mockReset().mockResolvedValue(androidDownloadUrl)
    requestMock.mockReset().mockImplementation(async (name: string) => {
      if (name === 'app.mobile.get_android_download_url') return androidDownloadMock()
      if (name === 'api_gateway.remote.list_claims') return []
      if (name === 'api_gateway.remote.list_address_options') return addressOptionsMock()
      if (name === 'api_gateway.remote.create_invitation') return invitationMock()
      return undefined
    })
    accountMock.mockReturnValue({ receipt: { status: { phase: 'signed-in' } }, reload: vi.fn() })
    MockUseCacheUtils.resetMocks()
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'connect')
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', true)
    useIpcOnMock.mockReset()
    useApiGatewayMock.mockReturnValue({
      apiGatewayConfig: { enabled: true, host: '0.0.0.0', port: 23333, apiKey: 'cs-sk-test' },
      apiGatewayRunning: true,
      apiGatewayLoading: false
    })
  })

  it('requires the displayed reset confirmation before onboarding, even without a ready route', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.identity_failure', {
      status: 'reset',
      devices: 3,
      revision: 'offer'
    })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    const button = screen.getByRole('button', { name: enUS['deviceConnections.identity.reset'] })
    await user.click(button)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('3')
    await user.click(within(dialog).getByRole('button', { name: enUS['common.cancel'] }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    const route = 'api_gateway.remote.recover_identity'
    const reset = { action: 'reset', revision: 'offer' }
    expect(requestMock).not.toHaveBeenCalledWith(route, reset)
    await user.click(button)
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: enUS['common.reset'] }))
    expect(requestMock).toHaveBeenCalledWith(route, reset)
    expect(invitationMock).not.toHaveBeenCalled()
  })

  it('only offers retry while the key store is unavailable', async () => {
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.identity_failure', { status: 'retry' })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.identity.reset'] })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['common.retry'] }))
    expect(requestMock).toHaveBeenCalledWith('api_gateway.remote.recover_identity', { action: 'retry' })
  })

  it.each(
    ['cn', 'global'].flatMap((edition) =>
      ['gitcode.com', 'github.com'].map((host) => ({
        edition,
        host,
        androidDownloadUrl: `https://${host}/CherryHQ/cherry-studio-app/releases/download/v0.1.2/cherry-studio-0.1.2-android.apk`
      }))
    )
  )(
    'uses the resolved $host APK in $edition edition and preserves onboarding progress',
    async ({ edition, androidDownloadUrl }) => {
      androidDownloadMock.mockResolvedValue(androidDownloadUrl)
      vi.stubGlobal('__APP_EDITION__', edition)
      MockUseCacheUtils.resetMocks()
      MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', true)
      const user = userEvent.setup()
      const first = render(<DeviceConnectionsPanel />)
      expect(screen.getByRole('button', { name: enUS['deviceConnections.download.openAppStore'] })).toBeVisible()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.download.copyLink'] })).toBeVisible()
      expect(screen.queryByText(enUS['deviceConnections.pairing.title'])).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.download.openAppStore'] }))
      expect(requestMock).toHaveBeenCalledWith(
        'system.shell.open_external_website',
        'https://apps.apple.com/app/id6809783714'
      )
      expect(screen.getByRole('img', { name: enUS['deviceConnections.download.ios'] })).toHaveAttribute(
        'data-value',
        'https://apps.apple.com/app/id6809783714'
      )
      expect(screen.queryByRole('img', { name: enUS['deviceConnections.download.android'] })).not.toBeInTheDocument()
      expect(requestMock).not.toHaveBeenCalledWith('app.mobile.get_android_download_url')
      await user.click(screen.getByRole('tab', { name: 'Android' }))
      expect(screen.getByRole('tab', { name: 'Android' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByRole('img', { name: enUS['deviceConnections.download.ios'] })).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: enUS['deviceConnections.download.openAppStore'] })
      ).not.toBeInTheDocument()
      if (edition === 'global') {
        const googlePlay = screen.getByRole('button', { name: enUS['deviceConnections.download.googlePlay'] })
        expect(googlePlay).toBeVisible()
        await user.click(googlePlay)
        expect(requestMock).toHaveBeenLastCalledWith(
          'system.shell.open_external_website',
          'https://play.google.com/store/apps/details?id=com.cherryai.cherrystudio_app'
        )
      } else {
        expect(
          screen.queryByRole('button', { name: enUS['deviceConnections.download.googlePlay'] })
        ).not.toBeInTheDocument()
      }
      expect(await screen.findByRole('img', { name: enUS['deviceConnections.download.android'] })).toHaveAttribute(
        'data-value',
        androidDownloadUrl
      )
      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.download.downloadApk'] }))
      expect(requestMock).toHaveBeenLastCalledWith('system.shell.open_external_website', androidDownloadUrl)
      await user.click(screen.getByRole('tab', { name: 'iOS' }))
      expect(screen.queryByRole('img', { name: enUS['deviceConnections.download.android'] })).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: enUS['deviceConnections.download.googlePlay'] })
      ).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: enUS['deviceConnections.download.openAppStore'] })).toBeVisible()
      expect(requestMock).not.toHaveBeenCalledWith('api_gateway.remote.create_invitation')
      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] }))
      first.rerender(<DeviceConnectionsPanel />)
      await scanLan(user)
      expect(await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toHaveAttribute(
        'data-value',
        expect.stringContaining('"invitationId":"default"')
      )
      first.unmount()

      const second = render(<DeviceConnectionsPanel />)
      expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
      expect(screen.getByText(enUS['deviceConnections.pairing.title'])).toBeVisible()
      await user.click(screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] }))
      second.unmount()

      render(<DeviceConnectionsPanel />)
      expect(screen.getByRole('button', { name: enUS['deviceConnections.download.openAppStore'] })).toBeVisible()
      expect(screen.queryByText(enUS['deviceConnections.pairing.title'])).not.toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
  )

  it('shows loading until the latest Android QR code is available', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    let resolveDownload!: (url: string) => void
    androidDownloadMock.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveDownload = resolve
      })
    )
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('tab', { name: 'Android' }))
    expect(screen.getByRole('status')).toHaveTextContent(enUS['common.loading'])
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.download.android'] })).not.toBeInTheDocument()

    await act(async () => resolveDownload(androidDownloadUrl))
    expect(await screen.findByRole('img', { name: enUS['deviceConnections.download.android'] })).toHaveAttribute(
      'data-value',
      androidDownloadUrl
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('recovers a failed Android lookup through retry without displaying a bogus QR code', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'download')
    androidDownloadMock
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce(androidDownloadUrl)
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await user.click(screen.getByRole('tab', { name: 'Android' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(enUS['deviceConnections.download.loadFailed'])
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.download.android'] })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['common.retry'] }))
    expect(await screen.findByRole('img', { name: enUS['deviceConnections.download.android'] })).toHaveAttribute(
      'data-value',
      androidDownloadUrl
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the active pairing invitation while downloading the mobile app in a dialog', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'complete')
    invitationMock.mockResolvedValue(createInvitation('active-invitation'))
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await scanLan(user)
    const pairingQr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    const payload = pairingQr.getAttribute('data-value')

    const download = screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] })
    await user.click(download)
    const dialog = within(screen.getByRole('dialog', { name: enUS['deviceConnections.downloadMobile'] }))
    expect(dialog.getByRole('img', { name: enUS['deviceConnections.download.ios'] })).toHaveAttribute(
      'data-value',
      'https://apps.apple.com/app/id6809783714'
    )
    await user.click(dialog.getByRole('button', { name: enUS['deviceConnections.download.testFlight'] }))
    expect(requestMock).toHaveBeenLastCalledWith(
      'system.shell.open_external_website',
      'https://testflight.apple.com/join/2ryzjB66'
    )
    await user.click(dialog.getByRole('tab', { name: 'Android' }))
    expect(await dialog.findByRole('img', { name: enUS['deviceConnections.download.android'] })).toHaveAttribute(
      'data-value',
      androidDownloadUrl
    )
    expect(dialog.queryByRole('button', { name: enUS['deviceConnections.download.android'] })).not.toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: enUS['deviceConnections.download.googlePlay'] }))
    expect(requestMock).toHaveBeenLastCalledWith(
      'system.shell.open_external_website',
      'https://play.google.com/store/apps/details?id=com.cherryai.cherrystudio_app'
    )
    await user.click(dialog.getByRole('button', { name: enUS['common.close'] }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toHaveAttribute(
      'data-value',
      payload
    )
    expect(download).toHaveFocus()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
  })

  it('skips onboarding for existing devices and stays completed after all devices are removed', async () => {
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.mockQueryLoading('/api-gateway/paired-devices')
    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)
    expect(screen.getByRole('status')).toHaveTextContent(enUS['common.loading'])
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()

    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    view.rerender(<DeviceConnectionsPanel />)
    expect(screen.getByText(device.name)).toBeVisible()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
    view.unmount()

    render(<DeviceConnectionsPanel />)
    expect(screen.getByText(enUS['deviceConnections.devices.empty'])).toBeVisible()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] }))
    expect(screen.getByRole('dialog', { name: enUS['deviceConnections.downloadMobile'] })).toBeVisible()
  })

  it.each(['reject', 'failed approval'])('keeps onboarding unfinished after %s', async (outcome) => {
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'api_gateway.remote.list_claims') return [claim]
      if (name === 'api_gateway.remote.create_invitation') return createInvitation('pending-claim')
      if (name === 'api_gateway.remote.decide_pairing' && outcome === 'failed approval') throw new Error('Unavailable')
      return undefined
    })
    const user = userEvent.setup()
    const first = render(<DeviceConnectionsPanel />)
    await screen.findByRole('group', { name: 'Pairing request' })
    await user.click(screen.getByRole('button', { name: outcome === 'reject' ? 'Reject' : 'Approve' }))
    first.unmount()

    const second = render(<DeviceConnectionsPanel />)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    second.unmount()
    render(<DeviceConnectionsPanel />)
    expect(screen.getByRole('button', { name: enUS['deviceConnections.guide.continue'] })).toBeVisible()
  })

  it.each(['download', 'connect'] as const)('cycles previews and pauses on hover in the %s state', async (step) => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', step)
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    const region = screen.getByRole('region', { name: enUS['deviceConnections.showcase.title'] })
    const showcase = within(region)
    expect(showcase.getByRole('img', { name: enUS['deviceConnections.showcase.chat'] })).toBeInTheDocument()
    await act(() => vi.advanceTimersByTime(5000))
    expect(showcase.getByRole('img', { name: enUS['deviceConnections.showcase.agent'] })).toBeInTheDocument()
    await user.hover(region)
    await act(() => vi.advanceTimersByTime(10000))
    expect(showcase.getByRole('img', { name: enUS['deviceConnections.showcase.agent'] })).toBeInTheDocument()
    await user.unhover(region)
    await act(() => vi.advanceTimersByTime(5000))
    expect(showcase.getByRole('img', { name: enUS['deviceConnections.showcase.image'] })).toBeInTheDocument()
    await act(() => vi.advanceTimersByTime(5000))
    expect(showcase.getByRole('img', { name: enUS['deviceConnections.showcase.chat'] })).toBeInTheDocument()
    expect(showcase.queryByRole('button')).not.toBeInTheDocument()
  })

  it('uses all ordered addresses in automatic mode and only the selected address in the requested invitation', async () => {
    const user = userEvent.setup()
    const invitation = createInvitation('address-selection')
    invitation.addresses.push('100.94.33.58')
    invitation.addressOptions.push({ address: '100.94.33.58', interfaceName: 'utun6' })
    addressOptionsMock.mockResolvedValue(invitation.addressOptions)
    invitationMock.mockResolvedValue(invitation)
    render(<DeviceConnectionsPanel />)
    await scanLan(user)
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    const qr = () =>
      JSON.parse(screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] }).getAttribute('data-value')!)
    expect(qr().ips).toEqual(invitation.addresses)
    await openCustomSettings(user)
    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
    await user.click(screen.getByRole('option', { name: '100.94.33.58 (utun6)' }))
    await scanLan(user)
    expect(qr()).toMatchObject({
      ips: ['100.94.33.58'],
      invitationId: invitation.invitationId,
      invitationSecret: invitation.invitationSecret
    })
    await openCustomSettings(user)
    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.pairing.automatic'] }))
    await scanLan(user)
    expect(qr().ips).toEqual(invitation.addresses)
  })

  it('lets the user retry a failed invitation without retrying on its own', async () => {
    invitationMock.mockRejectedValueOnce(new Error('Unavailable'))
    render(<DeviceConnectionsPanel />)
    await scanLan()
    const refresh = await screen.findByRole('button', { name: enUS['deviceConnections.pairing.refresh'] })
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(invitationMock).toHaveBeenCalledTimes(1)
    invitationMock.mockResolvedValueOnce(createInvitation('retried'))
    await userEvent.setup().click(refresh)
    expect(await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
  })

  it('does not restore a stale QR when refreshing addresses fails', async () => {
    const user = userEvent.setup()
    invitationMock.mockResolvedValueOnce(createInvitation('original'))
    render(<DeviceConnectionsPanel />)
    await scanLan(user)
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    addressOptionsMock.mockRejectedValue(new Error('No connection address is available'))
    await openCustomSettings(user)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.refreshAddresses'] }))
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent(enUS['deviceConnections.pairing.addressUnavailable'])
  })

  it('waits for address discovery before reporting a missing selection', async () => {
    const user = userEvent.setup()
    const cache = new Map()
    render(<DeviceConnectionsPanel />, cache)
    await openCustomSettings(user)
    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
    await user.click(screen.getByRole('option', { name: '192.168.1.8 (en0)' }))
    await scanLan(user)
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })

    let finishDiscovery!: (options: []) => void
    addressOptionsMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDiscovery = resolve
        })
    )
    cache.delete('api_gateway.remote.list_address_options')
    await openCustomSettings(user)
    const refresh = screen.getByRole('button', { name: enUS['deviceConnections.pairing.refreshAddresses'] })
    expect(refresh).toBeDisabled()
    expect(screen.queryByText(enUS['deviceConnections.pairing.addressUnavailable'])).not.toBeInTheDocument()
    await act(async () => finishDiscovery([]))
    expect(await screen.findByRole('alert')).toHaveTextContent(enUS['deviceConnections.pairing.addressUnavailable'])
  })

  it('hides the QR when refresh removes the selected address until the user selects again', async () => {
    const user = userEvent.setup()
    invitationMock.mockResolvedValueOnce(createInvitation('original'))
    render(<DeviceConnectionsPanel />)
    await scanLan(user)
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    await openCustomSettings(user)
    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
    await user.click(screen.getByRole('option', { name: '192.168.1.8 (en0)' }))
    const refreshed = {
      ...createInvitation('refreshed'),
      addresses: ['100.94.33.58'],
      addressOptions: [{ address: '100.94.33.58', interfaceName: 'utun6' }]
    }
    addressOptionsMock.mockResolvedValue(refreshed.addressOptions)
    invitationMock.mockResolvedValue(refreshed)
    await openCustomSettings(user)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.refreshAddresses'] }))
    expect(await screen.findByText(enUS['deviceConnections.pairing.addressUnavailable'])).toHaveAttribute(
      'role',
      'alert'
    )
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    await openCustomSettings(user)
    await user.click(await screen.findByRole('combobox', { name: enUS['deviceConnections.pairing.address'] }))
    await user.click(screen.getByRole('option', { name: enUS['deviceConnections.pairing.automatic'] }))
    await scanLan(user)
    expect(
      JSON.parse(screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] }).getAttribute('data-value')!)
        .ips
    ).toEqual(refreshed.addresses)
  })

  it('explains network exposure before enabling a direct connection', async () => {
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: '127.0.0.1' }
    })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    const user = userEvent.setup()
    const description = enUS['deviceConnections.toggle.description']
    const enableLabel = enUS['deviceConnections.lan.enable']
    const { rerender } = render(<DeviceConnectionsPanel />)
    await openCustomSettings(user)
    expect(directSettings().getByText(description)).toBeVisible()
    expect(directSettings().getByRole('button', { name: enableLabel })).toHaveAccessibleDescription(description)

    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'complete')
    rerender(<DeviceConnectionsPanel />)
    const lan = directSettings()
    const toggle = lan.getByRole('switch', { name: enUS['deviceConnections.lan.title'] })
    expect(lan.getByText(description)).not.toBeVisible()
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAccessibleDescription(description)
    await user.hover(lan.getByRole('img', { name: description }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(description)
  })

  it.each([true, false])('opens LAN access only after the gateway starts (started=%s)', async (started) => {
    let listening = false
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayConfig: { enabled: false, host: '127.0.0.1', port: 23333, apiKey: 'cs-sk-test' },
      apiGatewayRunning: false,
      startApiGateway: async () => {
        listening = started
        return started
      }
    })
    requestMock.mockImplementation(async (name) => {
      if (name === 'api_gateway.lan.set_enabled' && !listening) throw new Error('Gateway stopped')
    })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await openCustomSettings(user)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.lan.enable'] }))
    const lanRequests = requestMock.mock.calls.filter(([name]) => name === 'api_gateway.lan.set_enabled')
    expect(lanRequests).toEqual(started ? [['api_gateway.lan.set_enabled', { enabled: true }]] : [])
    expect(listening).toBe(started)
  })

  it('blocks changing LAN access while a gateway command is in flight', async () => {
    useApiGatewayMock.mockReturnValue({ ...useApiGatewayMock(), apiGatewayLoading: true })
    render(<DeviceConnectionsPanel />)
    await openCustomSettings(userEvent.setup())

    expect(screen.getByRole('button', { name: 'Disable network access' })).toBeDisabled()
  })

  it.each([true, false])('changes only LAN access when enabled=%s is requested', async (enabled) => {
    useApiGatewayMock.mockReturnValue({
      ...useApiGatewayMock(),
      apiGatewayConfig: { ...useApiGatewayMock().apiGatewayConfig, host: enabled ? '127.0.0.1' : '0.0.0.0' }
    })
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await openCustomSettings(user)
    await user.click(screen.getByRole('button', { name: enabled ? 'Allow network access' : 'Disable network access' }))

    expect(requestMock.mock.calls.filter(([name]) => name === 'api_gateway.lan.set_enabled')).toEqual([
      ['api_gateway.lan.set_enabled', { enabled }]
    ])
  })

  it('renders the QR on explicit request from the Main-owned invitation', async () => {
    invitationMock.mockResolvedValue(createInvitation('live-invitation'))
    render(<DeviceConnectionsPanel />)

    expect(invitationMock).not.toHaveBeenCalled()
    await scanLan()
    const qr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(qr.getAttribute('data-value') ?? '')).toEqual({
      v: 2,
      t: 'cherry-studio-pair',
      name: 'desktop',
      port: 24444,
      ips: ['192.168.1.8'],
      invitationId: 'live-invitation',
      invitationSecret: 'secret',
      desktopIdentity: '12D3KooWDesktop',
      protocolVersions: [1]
    })
  })

  it('drops its QR and offers a refresh when another panel replaces the single invitation', async () => {
    invitationMock.mockResolvedValue(createInvitation('own-invitation'))
    render(<DeviceConnectionsPanel />)
    await scanLan()
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    const emitInvitationCreated = (invitationId: string) =>
      act(async () => {
        useIpcOnMock.mock.calls
          .filter(([event]) => event === 'api_gateway.remote.invitation_created')
          .at(-1)![1]({ invitationId })
      })

    await emitInvitationCreated('own-invitation')
    expect(screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()

    await emitInvitationCreated('other-invitation')
    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByText(enUS['deviceConnections.pairing.replaced'])).toBeVisible()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.refresh'] })).toBeVisible()
    expect(invitationMock).toHaveBeenCalledTimes(1)
  })

  it('returns to idle instead of creating an invitation when a hidden panel is shown again', async () => {
    const panel = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <DeviceConnectionsPanel />
      </Activity>
    )
    const view = render(panel('visible'))
    await scanLan()
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })

    view.rerender(panel('hidden'))
    view.rerender(panel('visible'))

    await waitFor(() =>
      expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: enUS['deviceConnections.setup.scan_action'] })).toBeVisible()
    expect(invitationMock).toHaveBeenCalledTimes(1)
  })

  it('discards a pre-stop QR response without interrupting the new request after restart', async () => {
    let resolveOld!: (invitation: OutputFor<'api_gateway.remote.create_invitation'>) => void
    let resolveNew!: (invitation: OutputFor<'api_gateway.remote.create_invitation'>) => void
    invitationMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveNew = resolve
        })
      )
    const { rerender } = render(<DeviceConnectionsPanel />)

    await scanLan()
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    rerender(<DeviceConnectionsPanel />)
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', true)
    rerender(<DeviceConnectionsPanel />)

    await scanLan()
    await act(async () => resolveOld(createInvitation('old-invitation')))

    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByText('Loading...')).toBeVisible()

    await act(async () => resolveNew(createInvitation('new-invitation')))

    const qr = screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(qr.getAttribute('data-value') ?? '').invitationId).toBe('new-invitation')
  })

  it('approves selected capabilities and remembers onboarding completion after the first pairing', async () => {
    let pending = false
    requestMock.mockImplementation(async (name: string) => {
      if (name === 'api_gateway.remote.create_invitation') return createInvitation('live-invitation')
      if (name === 'api_gateway.remote.list_claims') return pending ? [claim] : []
      if (name === 'api_gateway.remote.decide_pairing') pending = false
      return undefined
    })
    const user = userEvent.setup()
    const view = render(<DeviceConnectionsPanel />)
    await scanLan(user)
    await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    pending = true

    await act(async () => {
      useIpcOnMock.mock.calls.find(([event]) => event === 'api_gateway.remote.pairing_changed')![1]()
    })

    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Pairing request' })).toHaveTextContent('123456')
    expect(screen.queryByText(enUS['deviceConnections.pairing.hint'])).not.toBeInTheDocument()
    const configuration = screen.getByRole('checkbox', { name: 'Import providers and models' })
    expect(configuration).toHaveAccessibleDescription(enUS['deviceConnections.capabilities.configuration_hint'])
    await user.click(configuration)
    await user.click(screen.getByRole('button', { name: 'Approve' }))

    expect(requestMock).toHaveBeenCalledWith('api_gateway.remote.decide_pairing', {
      claimId: 'claim-1',
      capabilities: ['agent']
    })
    expect(toast.success).toHaveBeenCalledWith('Device paired')
    expect(screen.queryByRole('group', { name: 'Pairing request' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: enUS['deviceConnections.devices.title'] })).toBeVisible()
    expect(screen.getByRole('button', { name: enUS['deviceConnections.pairing.title'] })).toBeVisible()
    expect(screen.queryByRole('list', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: enUS['deviceConnections.showcase.title'] })).not.toBeInTheDocument()
    view.unmount()

    render(<DeviceConnectionsPanel />)
    await user.click(screen.getByRole('button', { name: enUS['deviceConnections.downloadMobile'] }))
    expect(screen.getByRole('dialog', { name: enUS['deviceConnections.downloadMobile'] })).toBeVisible()
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.guide.continue'] })).not.toBeInTheDocument()
  })

  it('loads a pending claim on mount and rejects it without granting anything', async () => {
    requestMock.mockImplementation(async (name: string) =>
      name === 'api_gateway.remote.list_claims' ? [claim] : undefined
    )
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    expect(await screen.findByRole('group', { name: 'Pairing request' })).toHaveTextContent('123456')

    await user.click(screen.getByRole('button', { name: 'Reject' }))

    expect(requestMock).toHaveBeenCalledWith('api_gateway.remote.decide_pairing', {
      claimId: 'claim-1',
      capabilities: null
    })
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('does not restore claims from a request started before the LAN listener stopped', async () => {
    let resolve!: (claims: (typeof claim)[]) => void
    requestMock.mockImplementation((name: string) =>
      name === 'api_gateway.remote.list_claims'
        ? new Promise((done) => {
            resolve = done
          })
        : Promise.resolve(createInvitation('live'))
    )
    const { rerender } = render(<DeviceConnectionsPanel />)
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    rerender(<DeviceConnectionsPanel />)
    await act(async () => resolve([claim]))
    expect(screen.queryByRole('group', { name: 'Pairing request' })).not.toBeInTheDocument()
  })

  it('keeps a newer pairing event result when the mount query finishes late', async () => {
    let resolve!: (claims: (typeof claim)[]) => void
    requestMock
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      .mockResolvedValue([])
    render(<DeviceConnectionsPanel />)
    await act(async () => {
      useIpcOnMock.mock.calls.find(([event]) => event === 'api_gateway.remote.pairing_changed')![1]()
    })
    await act(async () => resolve([claim]))
    expect(screen.queryByRole('group', { name: 'Pairing request' })).not.toBeInTheDocument()
  })

  it('shows loading until an empty device list has actually been fetched', () => {
    MockUseDataApiUtils.mockQueryLoading('/api-gateway/paired-devices')
    const { rerender } = render(<DeviceConnectionsPanel />)

    expect(screen.getByRole('status')).toHaveTextContent('Loading...')
    expect(screen.queryByText('No devices have been paired yet.')).not.toBeInTheDocument()

    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
    rerender(<DeviceConnectionsPanel />)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByText(enUS['deviceConnections.devices.title'])).not.toBeInTheDocument()
  })

  it('offers retry after a list failure and shows devices when the retry succeeds', async () => {
    const refetch = vi.fn(async () => {
      MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    })
    MockUseDataApiUtils.mockQueryResult('/api-gateway/paired-devices', {
      error: new Error('Unavailable'),
      refetch
    })
    const user = userEvent.setup()
    const { rerender } = render(<DeviceConnectionsPanel />)

    expect(screen.getByText(enUS['deviceConnections.devices.loadError'])).toBeVisible()
    expect(screen.queryByText('No devices have been paired yet.')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    rerender(<DeviceConnectionsPanel />)

    expect(screen.queryByText(enUS['deviceConnections.devices.loadError'])).not.toBeInTheDocument()
    expect(screen.getByText('My phone')).toBeInTheDocument()
  })

  it('keeps listener retry independent of identity retry without issuing an invitation', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.device_connections.step', 'complete')
    MockUseCacheUtils.setSharedCacheValue('feature.remote_access.identity_failure', { status: 'retry' })
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    await user.click(directSettings().getByRole('button', { name: 'Retry' }))
    expect(requestMock).toHaveBeenCalledWith('api_gateway.lan.set_enabled', { enabled: true })
    expect(requestMock).not.toHaveBeenCalledWith('api_gateway.remote.recover_identity', { action: 'retry' })
    expect(invitationMock).not.toHaveBeenCalled()
  })

  it('separates retired peers and requires confirmation before deleting receipts', async () => {
    const trigger = vi.fn()
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [
      { ...device, remoteAccess: { capabilities: [] } }
    ])
    MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/api-gateway/paired-devices/:id', trigger)
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)
    expect(mockUseQuery).toHaveBeenCalledWith('/api-gateway/paired-devices', { query: { includeRetired: true } })
    expect(screen.queryByRole('button', { name: enUS['deviceConnections.devices.revoke'] })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['common.delete'] }))
    const dialog = await screen.findByRole('dialog', { name: enUS['common.delete'] })
    expect(dialog).toHaveTextContent(device.name)
    expect(dialog).toHaveTextContent('command receipts')
    expect(trigger).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: enUS['common.delete'] }))
    expect(trigger).toHaveBeenCalledWith({ params: { id: device.id }, query: { retiredOnly: true } })
  })

  it('retries an unavailable LAN listener and keeps recovery available after failure', async () => {
    MockUseCacheUtils.setSharedCacheValue('feature.api_gateway.lan_running', false)
    const user = userEvent.setup()
    render(<DeviceConnectionsPanel />)

    await openCustomSettings(user)
    expect(screen.getByRole('button', { name: 'Disable network access' })).toBeEnabled()
    requestMock.mockRejectedValueOnce(new Error('disk full'))
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(requestMock).toHaveBeenCalledWith('api_gateway.lan.set_enabled', { enabled: true })
    expect(toast.error).toHaveBeenCalledWith('Failed to change network access: disk full')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  it.each([false, true])('renews an expired QR on the same page (pending claim: %s)', async (hasPendingClaim) => {
    let resolveInvitation!: (invitation: OutputFor<'api_gateway.remote.create_invitation'>) => void
    invitationMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInvitation = resolve
      })
    )
    render(<DeviceConnectionsPanel />)

    await scanLan()
    // Simulate expiry without waiting for the invitation's lifetime.
    vi.useFakeTimers()
    await act(async () => resolveInvitation(createInvitation('expiring-invitation')))
    expect(screen.getByRole('img', { name: enUS['deviceConnections.pairing.title'] })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    if (hasPendingClaim) {
      requestMock.mockResolvedValueOnce([{ ...claim, expiresAt: new Date(Date.now() + 60_000).toISOString() }])
      await act(async () => {
        useIpcOnMock.mock.calls.find(([event]) => event === 'api_gateway.remote.pairing_changed')![1]()
      })
      expect(screen.getByRole('group', { name: 'Pairing request' })).toBeVisible()
    }

    await act(async () => vi.advanceTimersByTime(60_000))

    expect(screen.queryByRole('img', { name: enUS['deviceConnections.pairing.title'] })).not.toBeInTheDocument()
    expect(screen.getByText('QR code expired')).toBeVisible()
    expect(invitationMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
    invitationMock.mockResolvedValueOnce(createInvitation('fresh'))
    await userEvent.setup().click(screen.getByRole('button', { name: enUS['deviceConnections.pairing.refresh'] }))
    const freshQr = await screen.findByRole('img', { name: enUS['deviceConnections.pairing.title'] })
    expect(JSON.parse(freshQr.getAttribute('data-value') ?? '').invitationId).toBe('fresh')
  })

  it.each([true, false])('revokes the selected device and reports success=%s', async (success) => {
    const trigger = vi.fn(async () => {
      if (!success) throw new Error('Unavailable')
      MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [])
    })
    MockUseDataApiUtils.mockQueryData('/api-gateway/paired-devices', [device])
    MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/api-gateway/paired-devices/:id', trigger)
    const user = userEvent.setup()
    const { rerender } = render(<DeviceConnectionsPanel />)

    const revokeLabel = enUS['deviceConnections.devices.revoke']
    const row = screen.getByRole('listitem')
    const revoke = within(row).getByRole('button', { name: revokeLabel })
    await user.click(revoke)
    let confirmation = await screen.findByRole('dialog', { name: revokeLabel })
    expect(confirmation).toHaveTextContent(device.name)
    expect(trigger).not.toHaveBeenCalled()

    await user.click(within(confirmation).getByRole('button', { name: enUS['common.cancel'] }))
    await waitFor(() => expect(confirmation).not.toBeInTheDocument())
    expect(trigger).not.toHaveBeenCalled()
    await user.click(revoke)
    confirmation = await screen.findByRole('dialog', { name: revokeLabel })
    await user.click(within(confirmation).getByRole('button', { name: revokeLabel }))
    rerender(<DeviceConnectionsPanel />)

    expect(trigger).toHaveBeenCalledWith({ params: { id: device.id } })
    if (success) {
      expect(screen.queryByText(device.name)).not.toBeInTheDocument()
      expect(toast.success).toHaveBeenCalledWith(enUS['deviceConnections.devices.revoked'])
    } else {
      expect(within(row).getByText(device.name)).toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledWith(enUS['common.delete_failed'])
      expect(within(confirmation).getByRole('button', { name: revokeLabel })).toBeEnabled()
    }
  })
})

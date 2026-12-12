import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'

import ApiGatewayPanel from '../ApiGatewayPanel'

const useApiGatewayMock = vi.fn()

vi.mock(import('@cherrystudio/ui'), async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import('@cherrystudio/ui/components/primitives/button-group')),
  ...(await import('@cherrystudio/ui/components/primitives/dropdown-menu'))
}))

vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => useApiGatewayMock()
}))

vi.mock('react-i18next', async () => {
  const { default: locale } = await import('@renderer/i18n/locales/en-us.json')
  return {
    useTranslation: () => ({
      t: (key: string, options?: { name?: string }) =>
        ((locale as Record<string, string>)[key] ?? key).replace('{{name}}', options?.name ?? '')
    })
  }
})

const BROWSER_METHODS = ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const
const originalBrowserMethods = BROWSER_METHODS.map((name) =>
  Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)
)

beforeAll(() => {
  for (const name of BROWSER_METHODS) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      value: name === 'hasPointerCapture' ? () => false : () => {}
    })
  }
})

afterAll(() => {
  BROWSER_METHODS.forEach((name, index) => {
    const original = originalBrowserMethods[index]
    if (original) Object.defineProperty(HTMLElement.prototype, name, original)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  })
})

const gatewayState = () => ({
  apiGatewayConfig: { host: '127.0.0.1', port: 23333, apiKey: 'cs-sk-test-key', enabled: false },
  apiGatewayRunning: false,
  apiGatewayLoading: false,
  startApiGateway: vi.fn(),
  stopApiGateway: vi.fn(),
  restartApiGateway: vi.fn(),
  setApiGatewayConfig: vi.fn()
})

describe('ApiGatewayPanel', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    useApiGatewayMock.mockReturnValue(gatewayState())
  })

  afterEach(() => vi.restoreAllMocks())

  it('copies all four client URLs using the bound port', async () => {
    const user = userEvent.setup()
    const config = gatewayState()
    const { rerender } = render(<ApiGatewayPanel />)
    const copyBaseUrl = screen.getByRole('button', { name: 'Copy · Base URL' })
    await user.click(copyBaseUrl)
    expect(await navigator.clipboard.readText()).toBe('http://127.0.0.1:23333/v1')

    useApiGatewayMock.mockReturnValue({
      ...config,
      apiGatewayRunning: true,
      apiGatewayEndpoint: { host: '0.0.0.0', port: 24444 }
    })
    rerender(<ApiGatewayPanel />)
    for (const [label, path] of [
      ['Base URL', '/v1'],
      ['OpenAI', '/v1/chat/completions'],
      ['OpenAI Responses', '/v1/responses'],
      ['Anthropic', '/v1/messages']
    ]) {
      await user.click(screen.getByRole('button', { name: `Copy · ${label}` }))
      expect(await navigator.clipboard.readText()).toBe(`http://127.0.0.1:24444${path}`)
    }
  })

  it('shows the model list inline, filters it, and copies the exact provider-qualified ID', async () => {
    const getRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 600, 192) : getRect.call(this)
    })
    const id = '12345678-df3f-484c-8ecf-6a65b31900a4:claude-sonnet'
    vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
      ok: true,
      data: [
        { id, name: 'Work Chat', owned_by: 'Work provider' },
        { id: 'openai:gpt-5', name: 'GPT 5', owned_by: 'OpenAI' }
      ]
    })
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ApiGatewayPanel />
      </SWRConfig>
    )
    const models = within(screen.getByRole('region', { name: 'Models' }))
    expect(await models.findByText('GPT 5')).toBeVisible()
    expect(models.getByText('Work Chat')).toBeVisible()
    expect(models.getByText(id, { exact: true })).toBeVisible()
    expect(models.getByText('Work provider')).toBeVisible()
    await user.type(models.getByRole('searchbox'), 'work chat')
    expect(models.queryByText('GPT 5')).not.toBeInTheDocument()
    await user.click(models.getByRole('button', { name: `Copy · ${id}` }))
    expect(await navigator.clipboard.readText()).toBe(id)
  })

  it('offers restart in the service controls and keeps them locked during the rebind', async () => {
    const user = userEvent.setup()
    const restart = Promise.withResolvers<void>()
    const state = gatewayState()
    const running = { ...state, apiGatewayRunning: true }
    useApiGatewayMock.mockReturnValue(running)
    const renderHeader = (controls: ReactNode) => <header>{controls}</header>
    const { rerender } = render(<ApiGatewayPanel renderHeader={renderHeader} />)
    const header = within(screen.getByRole('banner'))
    const more = () => header.getByRole('button', { name: 'More' })
    expect(header.queryByRole('button', { name: 'More' })).not.toBeInTheDocument()

    const enabled = {
      ...running,
      apiGatewayConfig: { ...state.apiGatewayConfig, enabled: true },
      restartApiGateway: () => restart.promise
    }
    useApiGatewayMock.mockReturnValue(enabled)
    rerender(<ApiGatewayPanel renderHeader={renderHeader} />)
    await user.click(more())
    await user.click(await screen.findByRole('menuitem', { name: 'Restart' }))

    useApiGatewayMock.mockReturnValue({ ...enabled, apiGatewayRunning: false })
    rerender(<ApiGatewayPanel renderHeader={renderHeader} />)
    expect(more()).toBeDisabled()
    expect(header.getByRole('button', { name: 'Stop' })).toBeDisabled()
    expect(header.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument()

    useApiGatewayMock.mockReturnValue(enabled)
    await act(async () => restart.resolve())
    expect(more()).toBeEnabled()
  })

  it('keeps the LAN key out of local setup and remasks it after rotation', async () => {
    const user = userEvent.setup()
    const state = gatewayState()
    const { rerender } = render(<ApiGatewayPanel />)
    expect(screen.queryByLabelText(en['apiGateway.fields.apiKey.label'])).not.toBeInTheDocument()
    MockUsePreferenceUtils.setPreferenceValue('feature.api_gateway.lan_http_enabled', true)
    rerender(<ApiGatewayPanel />)

    const keyField = () => screen.getByLabelText(en['apiGateway.fields.apiKey.label'])
    expect(keyField()).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: en['settings.provider.api_key.show_key'] }))
    expect(keyField()).toHaveAttribute('type', 'text')
    useApiGatewayMock.mockReturnValue({
      ...state,
      apiGatewayConfig: { ...state.apiGatewayConfig, apiKey: 'cs-sk-new-key' }
    })
    rerender(<ApiGatewayPanel />)
    expect(keyField()).toHaveAttribute('type', 'password')
  })

  it('provides LAN help and describes the key transport when sharing is enabled in settings', () => {
    const description = en['apiGateway.connections.lan_description']
    const warning = en['apiGateway.connections.lan_http']
    const { rerender } = render(<ApiGatewayPanel settingsLayout />)

    expect(screen.getByRole('img', { name: description })).toBeVisible()
    expect(screen.getByRole('switch', { name: en['apiGateway.connections.lan'] })).toHaveAccessibleDescription(
      description
    )
    expect(screen.queryByText(warning)).not.toBeInTheDocument()

    MockUsePreferenceUtils.setPreferenceValue('feature.api_gateway.lan_http_enabled', true)
    rerender(<ApiGatewayPanel settingsLayout />)

    expect(screen.getByText(warning)).toBeVisible()
    expect(screen.getByLabelText(en['apiGateway.fields.apiKey.label'])).toHaveAccessibleDescription(warning)
  })

  it('renders a labeled ghost-sm address selector when multiple LAN origins exist and updates copied endpoints', async () => {
    const firstOrigin = 'http://192.168.0.162:23335'
    const secondOrigin = 'http://10.0.0.5:23335'
    const state = gatewayState()
    MockUsePreferenceUtils.setPreferenceValue('feature.api_gateway.lan_http_enabled', true)
    useApiGatewayMock.mockReturnValue({
      ...state,
      apiGatewayConfig: { ...state.apiGatewayConfig, enabled: true, host: '0.0.0.0', port: 23335 },
      apiGatewayRunning: true,
      apiGatewayEndpoint: { host: '0.0.0.0', port: 23335 }
    })
    vi.mocked(window.api.ipcApi.request).mockImplementation((route) => {
      if (route === 'api_gateway.lan_http.addresses') {
        return Promise.resolve({ ok: true, data: [firstOrigin, secondOrigin] })
      }
      if (route === 'api_gateway.models') {
        return Promise.resolve({ ok: true, data: [] })
      }
      return Promise.resolve({ ok: true, data: undefined })
    })

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ApiGatewayPanel />
      </SWRConfig>
    )

    const lanRegion = screen.getByRole('region', { name: en['apiGateway.connections.lan_title'] })
    const trigger = await within(lanRegion).findByRole('combobox', { name: en['deviceConnections.pairing.address'] })
    expect(within(lanRegion).getByText(en['apiGateway.connections.lan_description'])).toBeVisible()
    expect(within(lanRegion).getByText(en['deviceConnections.pairing.address'])).toBeVisible()
    expect(trigger).toHaveAttribute('data-variant', 'ghost')
    expect(trigger).toHaveAttribute('data-size', 'sm')
    expect(trigger).toHaveTextContent(firstOrigin)

    await user.click(trigger)
    await user.click(await screen.findByRole('option', { name: secondOrigin }))
    expect(trigger).toHaveTextContent(secondOrigin)

    const copyButtons = within(lanRegion).getAllByRole('button', {
      name: `Copy · ${en['settings.models.base_url']}`
    })
    await user.click(copyButtons[0])
    expect(await navigator.clipboard.readText()).toBe(`${secondOrigin}/v1`)
  })
})

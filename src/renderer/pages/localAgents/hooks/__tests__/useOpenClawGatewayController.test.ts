import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { appErrorContextService } from '@renderer/services/AppErrorContextService'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli } from '@shared/types/codeCli'

const mocks = vi.hoisted(() => ({
  gatewayPort: undefined as number | undefined,
  requestMock: vi.fn(),
  openSmartMiniApp: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: () => [mocks.gatewayPort, vi.fn()]
}))
vi.mock('@data/hooks/useCache', async (importOriginal) => importOriginal())

vi.mock('@renderer/hooks/useMiniAppPopup', () => ({
  useMiniAppPopup: () => ({ openSmartMiniApp: mocks.openSmartMiniApp })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.requestMock }
}))

vi.mock('@renderer/services/LoggerService', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: mocks.toastError }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const { useOpenClawGatewayController } = await import('../useOpenClawGatewayController')

const enabledProvider = { id: 'anthropic', name: 'Anthropic' } as Provider

describe('useOpenClawGatewayController', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    cacheService.deleteShared('feature.openclaw.gateway_status')
    vi.spyOn(Date, 'now').mockReturnValue(1_774_560_000_000)
    mocks.gatewayPort = undefined
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.sync_config') return Promise.resolve({ success: true })
      if (route === 'openclaw.start_gateway') return Promise.resolve({ success: true })
      if (route === 'openclaw.get_dashboard_url') return Promise.resolve('https://dashboard.local')
      return Promise.resolve({ success: true })
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers stop capability only when main reports a Cherry-owned Gateway', () => {
    cacheService.setShared('feature.openclaw.gateway_status', 'running')
    cacheService.setShared('feature.openclaw.gateway_owned', false)
    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )
    expect(result.current.running).toBe(true)
    expect(result.current.canStop).toBe(false)
    act(() => cacheService.setShared('feature.openclaw.gateway_owned', true))
    expect(result.current.canStop).toBe(true)
  })

  it('adds a fresh navigation revision while preserving the dashboard token fragment', async () => {
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'running' })
      if (route === 'openclaw.get_dashboard_url')
        return Promise.resolve('https://dashboard.local/?theme=dark#token=secret')
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onOpenDashboard()
    })

    const dashboardUrl = new URL(vi.mocked(mocks.openSmartMiniApp).mock.calls[0][0].url)
    expect(dashboardUrl.searchParams.get('cherry_navigation_revision')).toBe('1774560000000')
    expect(dashboardUrl.searchParams.get('theme')).toBe('dark')
    expect(dashboardUrl.hash).toBe('#token=secret')
  })

  it.each([true, false])(
    'registers the WebUI interest before opening a chat-started gateway (success=%s)',
    async (success) => {
      const actions: string[] = []
      mocks.requestMock.mockImplementation(async (route: string) => {
        if (route === 'openclaw.start_gateway') {
          actions.push('retain')
          return { success, message: 'Gateway unavailable' }
        }
        if (route === 'openclaw.get_dashboard_url') {
          actions.push('open')
          return 'http://localhost:18790'
        }
        return { status: 'running' }
      })
      const { result } = renderHook(() =>
        useOpenClawGatewayController({
          selectedCliTool: CodeCli.OPENCLAW,
          upsertProviderConfig: vi.fn(),
          setCurrentProvider: vi.fn()
        })
      )
      await act(async () => {
        await result.current.onOpenDashboard()
      })
      expect(actions).toEqual(success ? ['retain', 'open'] : ['retain'])
      expect(mocks.openSmartMiniApp.mock.calls).toHaveLength(success ? 1 : 0)
      expect(result.current.launching).toBe(false)
    }
  )

  // Regression: the standalone OpenClaw page used to read `feature.openclaw.gateway_port`
  // and forward it to `start_gateway`; that wiring was dropped when the controller moved here,
  // silently pinning every launch to the gateway's hardcoded default port.
  it('forwards the configured gateway port to openclaw.start_gateway instead of undefined', async () => {
    mocks.gatewayPort = 18888

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(mocks.requestMock).toHaveBeenCalledWith('openclaw.start_gateway', { port: 18888 })
    expect(mocks.openSmartMiniApp).not.toHaveBeenCalled()

    act(() => cacheService.setShared('feature.openclaw.gateway_status', 'running'))
    expect(result.current.running).toBe(true)
  })

  // Regression: sync_config writes openclaw.json's gateway.port from the service's in-memory
  // port, which is still the stale default until start_gateway runs afterwards. The port must
  // be forwarded to sync_config too, otherwise a custom port is written wrong and the gateway
  // binds the default while the app polls/opens the custom port.
  it('forwards the configured gateway port to openclaw.sync_config so the config is written with the right port', async () => {
    mocks.gatewayPort = 18888

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(mocks.requestMock).toHaveBeenCalledWith('openclaw.sync_config', {
      uniqueModelId: 'anthropic::claude-sonnet-4-5',
      port: 18888
    })
  })

  it('passes undefined when no custom gateway port preference is set', async () => {
    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(mocks.requestMock).toHaveBeenCalledWith('openclaw.start_gateway', { port: undefined })
  })

  it('stops launch and keeps the raw validation text with a translated summary', async () => {
    const validationMessage = 'tools.web.fetch.ssrfPolicy: Unrecognized key'
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.sync_config') return Promise.resolve({ success: false, message: validationMessage })
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(mocks.requestMock).not.toHaveBeenCalledWith('openclaw.start_gateway', expect.anything())
    const payload = mocks.toastError.mock.calls[0][0]
    expect(payload).toMatchObject({ title: 'code.apply_failed', description: validationMessage })
    const detail = appErrorContextService.contextForHostError('openclaw-sync-rejected', payload)
    expect(detail).toMatchObject({ message: validationMessage, operation: 'openclaw.sync_config' })
    expect(detail.stack).toBeUndefined()
  })

  it('names the dashboard step when the gateway started but the dashboard could not open', async () => {
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_dashboard_url') return Promise.resolve('not a url')
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onOpenDashboard()
    })

    expect(mocks.openSmartMiniApp).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'code.launch.error',
        data: expect.objectContaining({
          errorContext: expect.objectContaining({ operation: 'openclaw.open_dashboard', source: 'code.openclaw' })
        })
      })
    )
  })

  it('tells the user to pick another port when the gateway port is taken', async () => {
    const portMessage = 'Port 18789 is already in use by another application. Please choose a different port.'
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.start_gateway') return Promise.resolve({ success: false, message: portMessage })
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'code.launch.error', description: portMessage })
    )
  })

  it('keeps the raw gateway stop failure under a stop summary', async () => {
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.stop_gateway')
        return Promise.resolve({ success: false, message: 'Failed to stop gateway' })
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onStop()
    })

    expect(mocks.requestMock).toHaveBeenCalledWith('openclaw.stop_gateway')
    expect(mocks.requestMock).not.toHaveBeenCalledWith('openclaw.start_gateway', expect.anything())
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'code.stop_failed',
        description: 'Failed to stop gateway',
        cause: expect.objectContaining({ message: 'Failed to stop gateway' }),
        data: { source: 'code.openclaw', operation: 'openclaw.stop_gateway' }
      })
    )
  })

  it('keeps a thrown gateway stop error and clears the stopping state', async () => {
    const stopError = new Error('gateway socket closed')
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.stop_gateway') return Promise.reject(stopError)
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    let outcome: unknown = 'pending'
    await act(async () => {
      outcome = await result.current.onStop()
    })

    expect(outcome).toBeUndefined()
    expect(result.current.stopping).toBe(false)
    expect(mocks.requestMock).toHaveBeenCalledWith('openclaw.stop_gateway')
    expect(mocks.requestMock).not.toHaveBeenCalledWith('openclaw.start_gateway', expect.anything())
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: stopError,
        data: expect.objectContaining({
          errorContext: expect.objectContaining({
            message: 'gateway socket closed',
            operation: 'openclaw.stop_gateway',
            source: 'code.openclaw'
          }),
          localizedErrorMessage: 'code.stop_failed'
        }),
        title: 'code.stop_failed'
      })
    )
  })

  it('keeps a thrown gateway launch rejection and can launch again', async () => {
    const failure = new Error('gateway ipc rejected')
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.sync_config') return Promise.resolve({ success: true })
      if (route === 'openclaw.start_gateway') return Promise.reject(failure)
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    let outcome: unknown = 'pending'
    await act(async () => {
      outcome = await result.current.onLaunch()
    })

    expect(outcome).toBeUndefined()
    expect(result.current.launching).toBe(false)
    expect(mocks.openSmartMiniApp).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: failure,
        data: expect.objectContaining({
          errorContext: expect.objectContaining({
            message: 'gateway ipc rejected',
            operation: 'openclaw.start_gateway',
            source: 'code.openclaw'
          }),
          localizedErrorMessage: 'code.launch.error'
        }),
        title: 'code.launch.error'
      })
    )

    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.sync_config') return Promise.resolve({ success: true })
      if (route === 'openclaw.start_gateway') return Promise.resolve({ success: true })
      if (route === 'openclaw.get_dashboard_url') return Promise.resolve('https://dashboard.local')
      return Promise.resolve({ success: true })
    })
    await act(async () => {
      await result.current.onLaunch()
    })
    // Launch starts the gateway only; the dashboard opens on an explicit request.
    expect(mocks.requestMock.mock.calls.filter(([route]) => route === 'openclaw.start_gateway')).toHaveLength(2)
    expect(result.current.launching).toBe(false)
  })

  it('keeps a thrown dashboard open rejection on the launch detail', async () => {
    const failure = new Error('dashboard url rejected')
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'running' })
      if (route === 'openclaw.get_dashboard_url') return Promise.reject(failure)
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    let outcome: unknown = 'pending'
    await act(async () => {
      outcome = await result.current.onOpenDashboard()
    })

    expect(outcome).toBeUndefined()
    expect(mocks.openSmartMiniApp).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: failure,
        data: expect.objectContaining({
          errorContext: expect.objectContaining({
            message: 'dashboard url rejected',
            operation: 'openclaw.open_dashboard',
            source: 'code.openclaw'
          }),
          localizedErrorMessage: 'code.launch.error'
        }),
        title: 'code.launch.error'
      })
    )
  })
})

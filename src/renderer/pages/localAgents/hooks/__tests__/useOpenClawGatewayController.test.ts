import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli } from '@shared/types/codeCli'

import type { OpenClawStartupError } from '../useOpenClawGatewayController'

const mocks = vi.hoisted(() => ({
  gatewayPort: undefined as number | undefined,
  requestMock: vi.fn(),
  openSmartMiniApp: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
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
  toast: { error: mocks.toastError, success: mocks.toastSuccess }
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
      if (route === 'app.get_info') return Promise.resolve({ version: '2.2.0' })
      return Promise.resolve({ success: true })
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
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

  it('retains the sanitized validation error when config sync fails', async () => {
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
    expect(result.current.startupError).toEqual({
      operation: 'Sync OpenClaw configuration',
      message: validationMessage
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('copies a sanitized startup report with the attempted operation and app and tool versions', async () => {
    const secret = 'sk-ant-12345678901234567890'
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.get_status') return Promise.resolve({ status: 'stopped' })
      if (route === 'openclaw.sync_config') return Promise.resolve({ success: true })
      if (route === 'openclaw.start_gateway')
        return Promise.resolve({ success: false, message: `Gateway rejected api_key = "${secret}"` })
      if (route === 'app.get_info') return Promise.resolve({ version: '2.2.0' })
      return Promise.resolve({ success: true })
    })

    const { result } = renderHook(() =>
      useOpenClawGatewayController({
        selectedCliTool: CodeCli.OPENCLAW,
        openClawVersion: '2026.1.1',
        enabledProvider,
        currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
        upsertProviderConfig: vi.fn(),
        setCurrentProvider: vi.fn()
      })
    )

    await act(async () => {
      await result.current.onLaunch()
    })

    expect(result.current.startupError).toEqual({
      operation: 'Start OpenClaw gateway',
      message: 'Gateway rejected api_key = "<redacted>"'
    })

    await act(async () => {
      await result.current.onCopyStartupError()
    })

    expect(writeText).toHaveBeenCalledWith(
      [
        'Operation: Start OpenClaw gateway',
        'Error: Gateway rejected api_key = "<redacted>"',
        'Cherry Studio version: 2.2.0',
        'OpenClaw version: 2026.1.1'
      ].join('\n')
    )
    expect(writeText.mock.calls[0][0]).not.toContain(secret)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('common.copied')

    act(() => result.current.onDismissStartupError())
    expect(result.current.startupError).toBeNull()
  })

  it('reads the OpenClaw version from the service when the snapshot has none (system install)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    const previousRequest = mocks.requestMock.getMockImplementation()!
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.start_gateway') return Promise.resolve({ success: false, message: 'Gateway failed' })
      if (route === 'openclaw.get_version') return Promise.resolve('2026.3.13')
      if (route === 'app.get_info') return Promise.resolve({ version: '2.2.0' })
      return previousRequest(route)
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
    await act(async () => {
      await result.current.onCopyStartupError()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('OpenClaw version: 2026.3.13'))
  })

  it.each([
    ['openclaw.sync_config', 'Sync OpenClaw configuration'],
    ['openclaw.start_gateway', 'Start OpenClaw gateway'],
    ['openclaw.get_dashboard_url', 'Open OpenClaw dashboard']
  ])('retains a sanitized thrown error from %s and resets launch intent', async (failedRoute, operation) => {
    const secret = 'sk-ant-12345678901234567890'
    const previousRequest = mocks.requestMock.getMockImplementation()!
    mocks.requestMock.mockImplementation((route: string) =>
      route === failedRoute ? Promise.reject(new Error(`api_key = "${secret}"`)) : previousRequest(route)
    )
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
      if (failedRoute === 'openclaw.get_dashboard_url') await result.current.onOpenDashboard()
      else await result.current.onLaunch()
    })
    expect(result.current.launching).toBe(false)
    expect(result.current.startupError).toMatchObject({ operation, message: 'api_key = "<redacted>"' })
    // Details shows the thrown failure, so its message and stack carry the same redaction.
    expect(result.current.startupError?.cause?.stack).toContain('<redacted>')
    expect(JSON.stringify(result.current.startupError)).not.toContain(secret)
    expect(mocks.openSmartMiniApp).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
    if (failedRoute === 'openclaw.sync_config') {
      expect(mocks.requestMock).not.toHaveBeenCalledWith('openclaw.start_gateway', expect.anything())
    }
    if (failedRoute !== 'openclaw.get_dashboard_url') {
      expect(mocks.requestMock).not.toHaveBeenCalledWith('openclaw.get_dashboard_url')
    }
  })

  it('keeps the retained error in a page-scoped owner across a details remount until dismissed', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    const previousRequest = mocks.requestMock.getMockImplementation()!
    mocks.requestMock.mockImplementation((route: string) =>
      route === 'openclaw.start_gateway'
        ? Promise.resolve({ success: false, message: 'Gateway startup timed out' })
        : previousRequest(route)
    )
    const owner = renderHook(() => useState<OpenClawStartupError | null>(null))
    const options = (): Parameters<typeof useOpenClawGatewayController>[0] => ({
      selectedCliTool: CodeCli.OPENCLAW,
      startupErrorState: owner.result.current,
      enabledProvider,
      currentProviderConfig: { modelId: 'anthropic::claude-sonnet-4-5' },
      upsertProviderConfig: vi.fn(),
      setCurrentProvider: vi.fn()
    })
    const first = renderHook(() => useOpenClawGatewayController(options()))
    await act(async () => {
      await first.result.current.onLaunch()
    })
    // Selecting another agent row unmounts the details; returning mounts a fresh controller.
    first.unmount()
    owner.rerender()
    const second = renderHook(() => useOpenClawGatewayController(options()))
    expect(second.result.current.startupError).toEqual({
      operation: 'Start OpenClaw gateway',
      message: 'Gateway startup timed out'
    })
    await act(async () => {
      await second.result.current.onCopyStartupError()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Gateway startup timed out'))
    act(() => second.result.current.onDismissStartupError())
    owner.rerender()
    second.rerender()
    expect(second.result.current.startupError).toBeNull()
    expect(owner.result.current[0]).toBeNull()
  })

  it('keeps the retained error when copying fails and reports failure instead of success', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('clipboard denied'))
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    const previousRequest = mocks.requestMock.getMockImplementation()!
    mocks.requestMock.mockImplementation((route: string) => {
      if (route === 'openclaw.start_gateway')
        return Promise.resolve({ success: false, message: 'Gateway startup timed out' })
      if (route === 'app.get_info') return Promise.reject(new Error('version lookup unavailable'))
      if (route === 'openclaw.get_version') return Promise.reject(new Error('version lookup unavailable'))
      return previousRequest(route)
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
    const retainedError = result.current.startupError
    await act(async () => {
      await result.current.onCopyStartupError()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Cherry Studio version: unknown'))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('OpenClaw version: unknown'))
    expect(mocks.toastError).toHaveBeenCalledWith('common.copy_failed')
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(result.current.startupError).toEqual(retainedError)
  })

  it('does not read app information or write the clipboard when there is no startup error', async () => {
    const writeText = vi.fn()
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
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
      await result.current.onCopyStartupError()
    })
    expect(mocks.requestMock).not.toHaveBeenCalledWith('app.get_info')
    expect(writeText).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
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
    expect(result.current.startupError?.operation).toBe('Open OpenClaw dashboard')
    expect(mocks.toastError).not.toHaveBeenCalled()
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
    expect(result.current.startupError?.cause).toMatchObject({ name: 'Error', message: 'gateway ipc rejected' })
    expect(mocks.toastError).not.toHaveBeenCalled()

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
})

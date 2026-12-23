import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WindowType } from '@main/core/window/types'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { apiGatewayRequestSchemas } from '@shared/ipc/schemas/apiGateway'

const { apiGatewayService, getWindow, getWindowType, getInitData, recoverIdentity } = vi.hoisted(() => ({
  getWindow: vi.fn(),
  getWindowType: vi.fn(),
  getInitData: vi.fn(),
  recoverIdentity: vi.fn(),
  apiGatewayService: {
    start: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    setLanEnabled: vi.fn(),
    getRemoteEndpoint: vi.fn(),
    createRemoteInvitation: vi.fn()
  }
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    ApiGatewayService: apiGatewayService,
    WindowManager: { getWindow, getWindowType, getInitData },
    RemoteAccessService: { recoverIdentity }
  } as any)
})

import { apiGatewayHandlers } from '../apiGateway'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('apiGatewayHandlers', () => {
  describe('desktop identity recovery', () => {
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)
    const route = 'api_gateway.remote.recover_identity'
    const reset = { action: 'reset', revision: '8481c896-00be-4f44-88da-e73a2381d12d' }
    const denied = 'Desktop identity recovery requires an active application window'

    beforeEach(() => {
      getWindow.mockReturnValue({ isDestroyed: () => false })
      getWindowType.mockReturnValue(WindowType.Main)
      getInitData.mockReturnValue(null)
      recoverIdentity.mockReset()
    })

    it.each([undefined, 'invalid'])('rejects reset with revision %s', async (revision) => {
      await expect(router.dispatch(route, { action: 'reset', revision }, ctx)).rejects.toMatchObject({
        code: IpcErrorCode.VALIDATION_FAILED
      })
      expect(recoverIdentity).not.toHaveBeenCalled()
    })

    it.each([WindowType.Main, WindowType.SubWindow])('allows recovery in an active %s', async (type) => {
      getWindowType.mockReturnValue(type)
      if (type === WindowType.SubWindow) getInitData.mockReturnValue({ url: '/app/phone-remote' })
      const check = { action: 'check' }
      const retry = { action: 'retry' }
      recoverIdentity
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
      await expect(router.dispatch(route, check, ctx)).resolves.toBe(false)
      await expect(router.dispatch(route, retry, ctx)).resolves.toBe(false)
      await expect(router.dispatch(route, retry, ctx)).resolves.toBe(true)
      await expect(router.dispatch(route, reset, ctx)).resolves.toBe(true)
      expect(recoverIdentity.mock.calls).toEqual([[check], [retry], [retry], [reset]])
    })

    it('rejects missing senders and missing or destroyed windows', async () => {
      await expect(router.dispatch(route, { action: 'retry' }, { senderId: null })).rejects.toThrow(denied)
      getWindow.mockReturnValueOnce(undefined).mockReturnValueOnce({ isDestroyed: () => true })
      await expect(router.dispatch(route, reset, ctx)).rejects.toThrow(denied)
      await expect(router.dispatch(route, reset, ctx)).rejects.toThrow(denied)
      expect(recoverIdentity).not.toHaveBeenCalled()
    })

    it.each([WindowType.SubWindow, WindowType.QuickAssistant, WindowType.SelectionAction, WindowType.McpBrowser])(
      'rejects standby or auxiliary windows (%s)',
      async (type) => {
        getWindowType.mockReturnValue(type)
        await expect(router.dispatch(route, reset, ctx)).rejects.toThrow(denied)
        expect(recoverIdentity).not.toHaveBeenCalled()
      }
    )
  })

  it('lists interface choices without issuing a pairing invitation', async () => {
    const addressOptions = [{ address: '192.168.1.2', interfaceName: 'en0' }]
    apiGatewayService.getRemoteEndpoint.mockResolvedValueOnce({ addressOptions, hostname: 'desktop' })
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)
    await expect(router.dispatch('api_gateway.remote.list_address_options', undefined, ctx)).resolves.toEqual(
      addressOptions
    )
    expect(apiGatewayService.createRemoteInvitation).not.toHaveBeenCalled()
  })

  it('propagates address discovery failures through IPC', async () => {
    apiGatewayService.getRemoteEndpoint.mockRejectedValueOnce(new Error('Interface unavailable'))
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)
    await expect(router.dispatch('api_gateway.remote.list_address_options', undefined, ctx)).rejects.toThrow(
      'Interface unavailable'
    )
  })

  it('propagates LAN startup failures through the IpcApi error channel', async () => {
    apiGatewayService.setLanEnabled.mockRejectedValueOnce(new Error('bind failed'))
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)

    await expect(router.dispatch('api_gateway.lan.set_enabled', { enabled: true }, ctx)).rejects.toThrow('bind failed')
  })

  it('propagates invitation failures to the IpcApi error channel', async () => {
    apiGatewayService.createRemoteInvitation.mockRejectedValueOnce(new Error('API Gateway is not running'))
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)

    await expect(router.dispatch('api_gateway.remote.create_invitation', undefined, ctx)).rejects.toThrow(
      'API Gateway is not running'
    )
  })

  it('start returns success when the service starts cleanly', async () => {
    apiGatewayService.start.mockResolvedValue(undefined)
    expect(await apiGatewayHandlers['api_gateway.start'](undefined, ctx)).toEqual({ success: true })
  })

  it('start turns a service throw into { success: false, error }', async () => {
    apiGatewayService.start.mockRejectedValue(new Error('port in use'))
    expect(await apiGatewayHandlers['api_gateway.start'](undefined, ctx)).toEqual({
      success: false,
      error: 'port in use'
    })
  })

  it('stop and restart report success', async () => {
    apiGatewayService.stop.mockResolvedValue('stopped')
    apiGatewayService.restart.mockResolvedValue(undefined)
    expect(await apiGatewayHandlers['api_gateway.stop'](undefined, ctx)).toEqual({ success: true, outcome: 'stopped' })
    expect(await apiGatewayHandlers['api_gateway.restart'](undefined, ctx)).toEqual({ success: true })
  })

  it('stop turns a service throw into { success: false, error }', async () => {
    apiGatewayService.stop.mockRejectedValue(new Error('preference write failed'))

    expect(await apiGatewayHandlers['api_gateway.stop'](undefined, ctx)).toEqual({
      success: false,
      error: 'preference write failed'
    })
  })
})

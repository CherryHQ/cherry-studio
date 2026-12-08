import { beforeEach, describe, expect, it, vi } from 'vitest'

import { IpcRouter } from '@main/ipc/IpcRouter'
import { apiGatewayRequestSchemas } from '@shared/ipc/schemas/apiGateway'

const { apiGatewayService } = vi.hoisted(() => ({
  apiGatewayService: {
    getRuntimeAddress: vi.fn(),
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
  return mockApplicationFactory({ ApiGatewayService: apiGatewayService } as any)
})

import { apiGatewayHandlers } from '../apiGateway'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('apiGatewayHandlers', () => {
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

  it('returns the current runtime address without changing persistent intent', async () => {
    apiGatewayService.getRuntimeAddress.mockReturnValue({ host: '127.0.0.1', port: 24444 })

    expect(await apiGatewayHandlers['api_gateway.get_runtime_address'](undefined, ctx)).toEqual({
      host: '127.0.0.1',
      port: 24444
    })
    expect(apiGatewayService.start).not.toHaveBeenCalled()
  })

  it('start returns success when the service starts cleanly', async () => {
    apiGatewayService.start.mockResolvedValue({ host: '127.0.0.1', port: 24444 })
    expect(await apiGatewayHandlers['api_gateway.start'](undefined, ctx)).toEqual({
      success: true,
      address: { host: '127.0.0.1', port: 24444 }
    })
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
    apiGatewayService.restart.mockResolvedValue({ host: '127.0.0.1', port: 24444 })
    expect(await apiGatewayHandlers['api_gateway.stop'](undefined, ctx)).toEqual({ success: true, outcome: 'stopped' })
    expect(await apiGatewayHandlers['api_gateway.restart'](undefined, ctx)).toEqual({
      success: true,
      address: { host: '127.0.0.1', port: 24444 }
    })
  })

  it('stop turns a service throw into { success: false, error }', async () => {
    apiGatewayService.stop.mockRejectedValue(new Error('preference write failed'))

    expect(await apiGatewayHandlers['api_gateway.stop'](undefined, ctx)).toEqual({
      success: false,
      error: 'preference write failed'
    })
  })
})

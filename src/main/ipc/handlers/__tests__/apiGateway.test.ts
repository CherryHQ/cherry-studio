import { beforeEach, describe, expect, it, vi } from 'vitest'

import { IpcRouter } from '@main/ipc/IpcRouter'
import { apiGatewayRequestSchemas } from '@shared/ipc/schemas/apiGateway'

const { apiGatewayService } = vi.hoisted(() => ({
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
  return mockApplicationFactory({ ApiGatewayService: apiGatewayService } as any)
})

import { apiGatewayHandlers } from '../apiGateway'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('apiGatewayHandlers', () => {
  it('rejects recovery requests without a local window or a confirmation revision', async () => {
    const router = new IpcRouter(apiGatewayRequestSchemas, apiGatewayHandlers)
    const route = 'api_gateway.remote.recover_identity'
    await expect(router.dispatch(route, { action: 'retry' }, { senderId: null })).rejects.toThrow('main window')
    await expect(router.dispatch(route, { action: 'reset' }, ctx)).rejects.toThrow()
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

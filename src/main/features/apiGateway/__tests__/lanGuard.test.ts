import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { isLoopbackAddress, screenLanRequest } from '../lanGuard'

/** A minimal request-like carrying an injected peer address, as srvx exposes via `.ip`. */
const requestFrom = (method: string, ip: string | undefined, headers?: Record<string, string>): Request =>
  ({ method, ip, headers: new Headers(headers) }) as unknown as Request

describe('isLoopbackAddress', () => {
  it('accepts every loopback form the Node stack can present', () => {
    for (const address of ['127.0.0.1', '127.5.5.5', '::1', '::ffff:127.0.0.1']) {
      expect(isLoopbackAddress(address)).toBe(true)
    }
  })

  it('treats a missing address as loopback (in-process handle, no socket)', () => {
    expect(isLoopbackAddress(undefined)).toBe(true)
  })

  it('rejects LAN and mapped-LAN addresses', () => {
    for (const address of ['192.168.1.8', '10.0.0.5', '::ffff:192.168.1.8', 'fd00::2', '2001:db8::2']) {
      expect(isLoopbackAddress(address)).toBe(false)
    }
  })
})

describe('screenLanRequest', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.host', '0.0.0.0')
  })

  it('lets a loopback caller through', () => {
    expect(screenLanRequest(requestFrom('POST', '127.0.0.1'), '/v1/chat/completions')).toBeUndefined()
  })

  it.each(['192.168.1.8', 'fd00::2', '2001:db8::2'])('blocks non-loopback HTTP callers from %s', (address) => {
    expect(screenLanRequest(requestFrom('POST', address), '/v1/chat/completions')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })
  })

  it.each(['192.168.1.8', 'fd00::2', '2001:db8::2'])(
    'lets %s reach only the remote-access WebSocket upgrade',
    (address) => {
      expect(
        screenLanRequest(requestFrom('GET', address, { upgrade: 'websocket' }), '/v1/remote/connect')
      ).toBeUndefined()
      expect(screenLanRequest(requestFrom('GET', address), '/v1/remote/connect')).toEqual({
        error: expect.stringContaining('not reachable over the LAN')
      })
      expect(screenLanRequest(requestFrom('GET', address), '/v1/mcps/x/mcp')).toEqual({
        error: expect.stringContaining('not reachable over the LAN')
      })
    }
  )

  it.each(['127.0.0.1', '192.168.1.8', '::1', 'fd00::2'])(
    'blocks remote upgrades from %s when only a local lease keeps the gateway running',
    (address) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.enabled', false)
      expect(screenLanRequest(requestFrom('GET', address, { upgrade: 'websocket' }), '/v1/remote/connect')).toEqual({
        error: 'Forbidden: LAN access is disabled'
      })
      expect(screenLanRequest(requestFrom('GET', '127.0.0.1'), '/health')).toBeUndefined()
    }
  )

  it('reports disabled LAN access before the route restriction', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.host', '127.0.0.1')
    expect(screenLanRequest(requestFrom('GET', '192.168.1.8'), '/v1/remote/connect')).toEqual({
      error: 'Forbidden: LAN access is disabled'
    })
  })

  it('allows CORS preflight OPTIONS only for shared LAN model routes when lan_http_enabled is true', () => {
    const postPreflight = requestFrom('OPTIONS', '192.168.1.8', {
      origin: 'http://192.168.1.20:3000',
      'access-control-request-method': 'POST'
    })
    const getPreflight = requestFrom('OPTIONS', '192.168.1.8', {
      origin: 'http://192.168.1.20:3000',
      'access-control-request-method': 'GET'
    })

    // Blocked when lan_http_enabled is false (default)
    expect(screenLanRequest(postPreflight, '/v1/chat/completions')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })

    MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.lan_http_enabled', true)

    expect(screenLanRequest(postPreflight, '/v1/chat/completions')).toBeUndefined()
    expect(screenLanRequest(postPreflight, '/v1/responses')).toBeUndefined()
    expect(screenLanRequest(postPreflight, '/v1/messages')).toBeUndefined()
    expect(screenLanRequest(postPreflight, '/v1beta/models/deepseek:deepseek-chat:generateContent')).toBeUndefined()
    expect(screenLanRequest(getPreflight, '/v1/models')).toBeUndefined()

    // Mismatched requested method, non-CORS OPTIONS, and non-model endpoints stay blocked
    expect(screenLanRequest(getPreflight, '/v1/chat/completions')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })
    expect(screenLanRequest(postPreflight, '/v1/models')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })
    expect(
      screenLanRequest(
        requestFrom('OPTIONS', '192.168.1.8', { 'access-control-request-method': 'POST' }),
        '/v1/chat/completions'
      )
    ).toEqual({ error: expect.stringContaining('not reachable over the LAN') })
    expect(
      screenLanRequest(requestFrom('OPTIONS', '192.168.1.8', { origin: 'http://192.168.1.20:3000' }), '/v1/models')
    ).toEqual({ error: expect.stringContaining('not reachable over the LAN') })
    expect(screenLanRequest(postPreflight, '/v1/mcps/x/mcp')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })
    expect(screenLanRequest(getPreflight, '/v1/knowledge-bases')).toEqual({
      error: expect.stringContaining('not reachable over the LAN')
    })
  })
})

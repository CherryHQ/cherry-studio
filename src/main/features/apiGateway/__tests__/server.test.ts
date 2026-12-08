import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer, type ListenOptions, Server } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'

import { McpSessionStore } from '../McpSessionStore'

/**
 * Server lifecycle tests for `ApiGateway` (start/stop) against the real
 * `@elysia/node` adapter on an ephemeral port. Restart at the service level is
 * `ApiGatewayService.restart()` (deactivate+activate, constructing a fresh
 * `ApiGateway` each cycle) — exercised via "can start again after stop" below.
 *
 * Regression guard for the bug where `stop()` called `app.stop()` — which throws
 * "Elysia isn't running" under the node adapter (it never assigns `app.server`).
 * That unhandled throw left the gateway stuck and unable to restart in-process.
 */

const mocks = vi.hoisted(() => ({
  buildApp: vi.fn(),
  mcpSessionStores: [] as McpSessionStore[],
  port: 0,
  onBuildApp: undefined as ((port: number) => void) | undefined,
  setPreference: vi.fn<(key: string, value: unknown) => Promise<void>>(async () => undefined)
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    PreferenceService: {
      // port 0 => OS picks a free port, so tests never collide.
      get: (key: string) => {
        if (key === 'app.language') return 'en-US'
        return key.endsWith('port') ? mocks.port : '127.0.0.1'
      },
      set: mocks.setPreference
    }
  })
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
  }
}))

// Build a minimal node-adapter app so these tests exercise the server lifecycle,
// not the route plugins (which pull in heavy services).
vi.mock('../app', async () => {
  const { Elysia } = await import('elysia')
  const { node } = await import('@elysia/node')
  mocks.buildApp.mockImplementation(({ port, mcpSessions }: { port: number; mcpSessions: McpSessionStore }) => {
    mocks.mcpSessionStores.push(mcpSessions)
    mocks.onBuildApp?.(port)
    return new Elysia({ adapter: node() }).get('/health', () => 'ok')
  })
  return { buildApp: mocks.buildApp }
})

import { ApiGatewayService } from '../ApiGatewayService'
import { mapGatewayBindError } from '../bindError'
import { ApiGateway } from '../server'

const listenHttp = (server: HttpServer, port = 0): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })

const closeHttp = (server: HttpServer): Promise<void> =>
  new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))

describe('ApiGateway server lifecycle', () => {
  let gateway: ApiGateway | null = null
  let service: ApiGatewayService | null = null
  let closeAllSpy: ReturnType<typeof vi.spyOn> | undefined
  const extraGateways: ApiGateway[] = []
  const occupiedServers: HttpServer[] = []

  beforeEach(() => {
    BaseService.resetInstances()
    mocks.port = 0
    mocks.onBuildApp = undefined
    mocks.buildApp.mockClear()
    mocks.mcpSessionStores.length = 0
    mocks.setPreference.mockClear()
    closeAllSpy = undefined
  })

  afterEach(async () => {
    await service?._doStop()
    service = null
    await gateway?.stop().catch(() => {})
    gateway = null
    await Promise.all(extraGateways.splice(0).map((item) => item.stop().catch(() => {})))
    await Promise.all(occupiedServers.splice(0).map((server) => closeHttp(server).catch(() => {})))
    closeAllSpy?.mockRestore()
    vi.restoreAllMocks()
  })

  it.each([1, 3])('releases real listeners after %i controlled internal IPv6 refusals', async (refusals) => {
    const listen = Server.prototype.listen
    const refusedPorts: number[] = []
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
      ...args: Parameters<Server['listen']>
    ) {
      const options = args[0] as ListenOptions
      if (options.host === '::1' && refusedPorts.length < refusals) {
        refusedPorts.push(options.port!)
        const error = Object.assign(new Error('controlled IPv6 listen refusal'), {
          code: 'EACCES',
          syscall: 'listen',
          address: '::1',
          port: options.port
        })
        queueMicrotask(() => this.emit('error', error))
        return this
      }
      return Reflect.apply(listen, this, args)
    })
    service = new ApiGatewayService()
    if (refusals === 3) {
      await expect(service.ensureInternalGateway()).rejects.toMatchObject({
        message: expect.stringContaining('internal Unified Gateway'),
        cause: expect.objectContaining({ code: 'EACCES', address: '::1' })
      })
      expect(service.getInternalGatewayOrigin()).toBeUndefined()
    } else {
      const { baseUrl } = await service.ensureInternalGateway()
      expect(await (await fetch(`${baseUrl}/health`)).text()).toBe('ok')
    }
    expect(refusedPorts).toHaveLength(refusals)
    await service._doStop()
    vi.restoreAllMocks()
    for (const port of new Set(refusedPorts)) {
      gateway = new ApiGateway({ host: '127.0.0.1', port })
      await gateway.start()
      expect(await (await fetch(`http://127.0.0.1:${port}/health`)).text()).toBe('ok')
      await gateway.stop()
    }
  })

  it('preserves real OS EACCES fields, releases failed listeners, and permits a fresh allowed start', async (context) => {
    gateway = new ApiGateway({ host: '127.0.0.1', port: 1001 })
    try {
      await gateway.start()
    } catch (error) {
      expect(error).toMatchObject({ code: 'EACCES', syscall: 'listen', address: '127.0.0.1', port: 1001 })
      expect(gateway.isRunning()).toBe(false)
      expect(gateway.getHosts()).toEqual([])
      const diagnostic = mapGatewayBindError(error, { host: '127.0.0.1', port: 1001 }, 'public') as Error
      expect(diagnostic.message).toContain('refused permission')
      expect(diagnostic.cause).toBe(error)
      gateway = new ApiGateway({ host: '127.0.0.1', port: 0 })
      await gateway.start()
      expect(await (await fetch(`http://127.0.0.1:${gateway.getPort()}/health`)).text()).toBe('ok')
      return
    }
    await gateway.stop()
    context.skip('This platform permits binding TCP port 1001; no real privileged-port EACCES fixture')
  })

  it('keeps non-fallback occupied-port failures as EADDRINUSE without permission recovery', async () => {
    const occupied = createServer()
    await new Promise<void>((resolve) => occupied.listen({ host: '127.0.0.1', port: 0 }, resolve))
    try {
      const address = occupied.address()
      if (!address || typeof address === 'string') throw new Error('TCP fixture has no address')
      const endpoint = { host: '127.0.0.1', port: address.port }
      gateway = new ApiGateway(endpoint, 'internal')
      const error = await gateway.start().then(
        () => {
          throw new Error('Occupied port unexpectedly bound')
        },
        (error: unknown) => error
      )
      expect(error).toMatchObject({ code: 'EADDRINUSE', syscall: 'listen' })
      expect(mapGatewayBindError(error, endpoint, 'public')).toBe(error)
      expect(gateway.isRunning()).toBe(false)
    } finally {
      await new Promise<void>((resolve, reject) => occupied.close((error) => (error ? reject(error) : resolve())))
    }
  })

  it('reports a controlled second-bind IPv6 refusal with its assigned port and releases IPv4', async () => {
    const listen = Server.prototype.listen
    let refused: Error | undefined
    let assignedPort = 0
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
      ...args: Parameters<Server['listen']>
    ) {
      const options = args[0] as ListenOptions
      if (options.host === '::1') {
        assignedPort = options.port!
        refused = Object.assign(new Error('controlled IPv6 listen refusal'), {
          code: 'EACCES',
          syscall: 'listen',
          address: '::1',
          port: assignedPort
        })
        queueMicrotask(() => this.emit('error', refused))
        return this
      }
      return Reflect.apply(listen, this, args)
    })
    const endpoint = { host: '127.0.0.1', port: 0 }
    gateway = new ApiGateway(endpoint)
    await expect(gateway.start()).rejects.toBeDefined()
    expect(assignedPort).toBeGreaterThan(0)
    expect(gateway.getHosts()).toEqual([])
    expect(gateway.isRunning()).toBe(false)
    const diagnostic = mapGatewayBindError(refused, endpoint, 'internal') as Error
    expect(diagnostic.message).toContain(`::1, requested TCP port ${assignedPort}`)
    expect(diagnostic.cause).toBe(refused)
    vi.restoreAllMocks()
    gateway = new ApiGateway({ host: '127.0.0.1', port: assignedPort })
    await gateway.start()
    expect(gateway.isRunning()).toBe(true)
  })

  it('starts and reports running', async () => {
    gateway = new ApiGateway()
    await gateway.start()
    expect(gateway.isRunning()).toBe(true)
  })

  it('reuses the current listener for concurrent and repeated starts', async () => {
    gateway = new ApiGateway()

    const [first, second] = await Promise.all([gateway.start(), gateway.start()])
    const third = await gateway.start()

    expect(gateway.isRunning()).toBe(true)
    expect(first).toEqual(second)
    expect(third).toEqual(first)
    expect(mocks.buildApp).toHaveBeenCalledTimes(gateway.getHosts().length)
  })

  it('selects and persists an available port when an external process owns the configured port', async () => {
    const external = createHttpServer((_request, response) => response.end('external'))
    occupiedServers.push(external)
    const occupiedPort = await listenHttp(external)
    mocks.port = occupiedPort
    gateway = new ApiGateway()
    let finishPersist: (() => void) | undefined
    mocks.setPreference.mockImplementationOnce(() => new Promise<void>((resolve) => (finishPersist = resolve)))

    const firstStart = gateway.start()
    await vi.waitFor(() => expect(mocks.setPreference).toHaveBeenCalledOnce())
    let secondStartSettled = false
    const secondStart = gateway.start().then((address) => {
      secondStartSettled = true
      return address
    })
    await Promise.resolve()
    expect(secondStartSettled).toBe(false)
    finishPersist?.()
    const [firstAddress, secondAddress] = await Promise.all([firstStart, secondStart])

    const fallbackPort = gateway.getPort()
    expect(fallbackPort).not.toBe(occupiedPort)
    expect(firstAddress).toEqual({ host: '127.0.0.1', port: fallbackPort })
    expect(secondAddress).toEqual(firstAddress)
    expect(mocks.setPreference).toHaveBeenCalledWith('feature.api_gateway.port', fallbackPort)
    await expect(fetch(`http://127.0.0.1:${fallbackPort}/health`).then((response) => response.text())).resolves.toBe(
      'ok'
    )
    await expect(fetch(`http://127.0.0.1:${occupiedPort}`).then((response) => response.text())).resolves.toBe(
      'external'
    )
  })

  it('does not overwrite a newer configured port after binding a fallback', async () => {
    const external = createHttpServer((_request, response) => response.end('external'))
    occupiedServers.push(external)
    const occupiedPort = await listenHttp(external)
    const userSelectedPort = occupiedPort === 24444 ? 24445 : 24444
    mocks.port = occupiedPort
    mocks.onBuildApp = (port) => {
      if (port === 0) mocks.port = userSelectedPort
    }
    gateway = new ApiGateway()

    await gateway.start()

    expect(gateway.getPort()).not.toBe(occupiedPort)
    expect(mocks.setPreference).not.toHaveBeenCalled()
    expect(mocks.port).toBe(userSelectedPort)
  })

  it('retries a newer configured port after the initial listener becomes ready', async () => {
    const firstReservation = createHttpServer()
    const firstPort = await listenHttp(firstReservation)
    await closeHttp(firstReservation)
    const secondReservation = createHttpServer()
    const secondPort = await listenHttp(secondReservation)
    await closeHttp(secondReservation)
    mocks.port = firstPort
    mocks.onBuildApp = (port) => {
      if (port === firstPort) mocks.port = secondPort
    }
    closeAllSpy = vi.spyOn(McpSessionStore.prototype, 'closeAll')
    gateway = new ApiGateway()

    const address = await gateway.start()

    const distinctStores = [...new Set(mocks.mcpSessionStores)]
    expect(distinctStores).toHaveLength(2)
    const [retiredStore] = distinctStores
    expect(closeAllSpy).toHaveBeenCalledOnce()
    expect(closeAllSpy.mock.instances[0]).toBe(retiredStore)
    expect(address.port).toBe(secondPort)
    expect(gateway.getPort()).toBe(secondPort)
    await expect(fetch(`http://127.0.0.1:${secondPort}/health`).then((response) => response.text())).resolves.toBe('ok')
  })

  it('retries a newer configured port instead of leaving the listener on a stale fallback', async () => {
    const firstExternal = createHttpServer((_request, response) => response.end('first external'))
    const secondExternal = createHttpServer((_request, response) => response.end('second external'))
    occupiedServers.push(firstExternal, secondExternal)
    const firstOccupiedPort = await listenHttp(firstExternal)
    const secondOccupiedPort = await listenHttp(secondExternal)
    mocks.port = firstOccupiedPort
    mocks.onBuildApp = (port) => {
      if (port === 0 && mocks.port === firstOccupiedPort) mocks.port = secondOccupiedPort
    }
    mocks.setPreference.mockImplementationOnce(async (_key, value) => {
      mocks.port = value as number
    })
    closeAllSpy = vi.spyOn(McpSessionStore.prototype, 'closeAll')
    gateway = new ApiGateway()

    const address = await gateway.start()

    const distinctStores = [...new Set(mocks.mcpSessionStores)]
    expect(distinctStores).toHaveLength(2)
    const [retiredStore] = distinctStores
    expect(closeAllSpy).toHaveBeenCalledOnce()
    expect(closeAllSpy.mock.instances[0]).toBe(retiredStore)
    expect(mocks.setPreference).toHaveBeenCalledOnce()
    expect(address.port).toBe(mocks.port)
    expect(gateway.getPort()).toBe(mocks.port)
    await expect(fetch(`http://127.0.0.1:${mocks.port}/health`).then((response) => response.text())).resolves.toBe('ok')
  })

  it('does not reuse a gateway owned by another instance', async () => {
    gateway = new ApiGateway()
    await gateway.start()
    const firstPort = gateway.getPort()
    mocks.port = firstPort

    const otherGateway = new ApiGateway()
    extraGateways.push(otherGateway)
    await otherGateway.start()

    const fallbackPort = otherGateway.getPort()
    expect(fallbackPort).not.toBe(firstPort)
    expect(gateway.isRunning()).toBe(true)
    expect(otherGateway.isRunning()).toBe(true)
    expect(mocks.setPreference).toHaveBeenCalledWith('feature.api_gateway.port', fallbackPort)
  })

  it('stops without throwing and reports not running', async () => {
    gateway = new ApiGateway()
    await gateway.start()
    await expect(gateway.stop()).resolves.toBeUndefined()
    expect(gateway.isRunning()).toBe(false)
  })

  it('can start again after stop (not stuck)', async () => {
    gateway = new ApiGateway()
    await gateway.start()
    await gateway.stop()
    await expect(gateway.start()).resolves.toEqual({ host: '127.0.0.1', port: expect.any(Number) })
    expect(gateway.isRunning()).toBe(true)
  })

  it('stop() before start is a no-op', async () => {
    gateway = new ApiGateway()
    await expect(gateway.stop()).resolves.toBeUndefined()
    expect(gateway.isRunning()).toBe(false)
  })
})

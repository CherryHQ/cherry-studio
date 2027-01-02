import { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import { LoopbackCallbackTransport } from '../LoopbackCallbackTransport'

const CONFIG = {
  hosts: ['127.0.0.1'],
  port: 0, // ephemeral — read the bound port off the live server
  path: '/callback',
  redirectUri: 'http://127.0.0.1/callback'
} as const

/** Wait for the transport's loopback server to bind, then return its port. */
async function activePort(transport: LoopbackCallbackTransport): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const server = (transport as unknown as { activeServers: Server[] }).activeServers[0]
    const addr = server?.address()
    if (addr && typeof addr === 'object') return addr.port
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('callback server did not start listening')
}

describe('LoopbackCallbackTransport', () => {
  let transport: LoopbackCallbackTransport

  beforeEach(() => {
    transport = new LoopbackCallbackTransport(CONFIG)
  })

  afterEach(() => {
    transport.close()
  })

  // Guards W2: a second sign-in must not slip past while one is in progress.
  // tryAcquire is the *synchronous* reservation the service does before its
  // first await, closing the check-then-await race that let a double-click kill
  // the first flow.
  it('tryAcquire reserves exclusively until close', () => {
    expect(transport.isActive).toBe(false)
    expect(transport.tryAcquire()).toBe(true)
    expect(transport.isActive).toBe(true)
    // A concurrent sign-in is rejected.
    expect(transport.tryAcquire()).toBe(false)

    transport.close()
    expect(transport.isActive).toBe(false)
    // After the first flow ends the transport is reusable.
    expect(transport.tryAcquire()).toBe(true)
  })

  it('resolves with the authorization code when the callback state matches', async () => {
    const promise = transport.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
    const port = await activePort(transport)

    const res = await fetch(`http://127.0.0.1:${port}/callback?code=the-code&state=expected`)
    expect(res.status).toBe(200)
    await expect(promise).resolves.toBe('the-code')
  })

  it('ignores callbacks for another flow without settling the current flow', async () => {
    const promise = transport.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
    const port = await activePort(transport)
    const observed = promise.then(
      (code) => ({ status: 'resolved' as const, code }),
      (error) => ({ status: 'rejected' as const, error })
    )

    for (const query of ['code=old&state=stale', 'error=access_denied&state=stale', 'code=missing-state']) {
      const res = await fetch(`http://127.0.0.1:${port}/callback?${query}`)
      expect(res.status).toBe(200)
      await expect(Promise.race([observed, Promise.resolve({ status: 'pending' as const })])).resolves.toEqual({
        status: 'pending'
      })
    }

    await fetch(`http://127.0.0.1:${port}/callback?code=current&state=expected`)
    await expect(observed).resolves.toEqual({ status: 'resolved', code: 'current' })
  })

  it('reports an occupied port through readiness and the login result', async () => {
    const first = transport.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
    await transport.ready
    const port = await activePort(transport)
    const blocked = new LoopbackCallbackTransport({ ...CONFIG, port })
    try {
      const code = blocked.waitForAuthorizationCode('other', AbortSignal.timeout(5000))
      const rejection = expect(code).rejects.toThrow(/Failed to start OAuth callback server/)
      await expect(blocked.ready).rejects.toThrow(/Failed to start OAuth callback server/)
      await rejection
    } finally {
      blocked.close()
      await fetch(`http://127.0.0.1:${port}/callback?code=ok&state=expected`)
      await first
    }
  })

  it('settles readiness when cancelled before the callback server starts listening', async () => {
    const controller = new AbortController()
    expect(transport.tryAcquire()).toBe(true)
    const code = transport.waitForAuthorizationCode('expected', controller.signal)
    const codeRejection = expect(code).rejects.toThrow(/timed out/)

    controller.abort()

    await expect(transport.ready).rejects.toThrow(/closed before it started listening/)
    await codeRejection
    expect(transport.isActive).toBe(false)
    expect(transport.tryAcquire()).toBe(true)
  })

  it('rejects when the provider returns an error', async () => {
    const promise = transport.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
    const port = await activePort(transport)

    const rejection = expect(promise).rejects.toThrow(/access_denied/)
    await fetch(`http://127.0.0.1:${port}/callback?error=access_denied&state=expected`)
    await rejection
  })

  it('returns 404 for an unknown path without settling', async () => {
    const promise = transport.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
    const port = await activePort(transport)

    const res = await fetch(`http://127.0.0.1:${port}/nope`)
    expect(res.status).toBe(404)

    // Still pending — drive the real callback so the promise settles and cleans up.
    await fetch(`http://127.0.0.1:${port}/callback?code=ok&state=expected`)
    await expect(promise).resolves.toBe('ok')
  })

  // Regression for W1/#5: AbortSignal.timeout has no cancel, so a finished
  // flow's 10-min timer eventually fires. It must NOT close the shared
  // transport's *next* sign-in. The `settled` latch makes the stale abort a
  // no-op; without it, abort() here would tear down flow 2's server.
  it('a settled flow does not let its stale timeout tear down a later sign-in', async () => {
    const stale = new AbortController()
    const first = transport.waitForAuthorizationCode('s1', stale.signal)
    const port1 = await activePort(transport)
    await fetch(`http://127.0.0.1:${port1}/callback?code=c1&state=s1`)
    expect(await first).toBe('c1')
    transport.close() // mirrors the service's finally after a successful flow

    const second = transport.waitForAuthorizationCode('s2', AbortSignal.timeout(5000))
    const port2 = await activePort(transport)
    stale.abort() // flow 1's stale timeout fires — must be a no-op

    const res = await fetch(`http://127.0.0.1:${port2}/callback?code=c2&state=s2`)
    expect(res.status).toBe(200)
    expect(await second).toBe('c2')
  })

  it('reports a declined authorization apart from other provider errors', async () => {
    for (const [error, code] of [
      ['access_denied', oauthErrorCodes.SIGN_IN_DENIED],
      ['invalid_scope', undefined]
    ]) {
      const denied = new LoopbackCallbackTransport({ ...CONFIG })
      const promise = denied.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
      const settled = promise.catch((caught: unknown) => caught)
      await denied.ready
      const port = await activePort(denied)
      await fetch(`http://127.0.0.1:${port}/callback?error=${error}&state=expected`)
      expect(await settled).toHaveProperty('code', code)
    }
  })

  it('names the callback port when another program holds it', async () => {
    const blocker = new Server()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const { port } = blocker.address() as AddressInfo
    try {
      const blocked = new LoopbackCallbackTransport({ ...CONFIG, port })
      await expect(blocked.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))).rejects.toMatchObject({
        code: oauthErrorCodes.CALLBACK_PORT_IN_USE,
        data: { port }
      })
    } finally {
      await new Promise((resolve) => blocker.close(resolve))
    }
  })

  it.each(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])('signs in over IPv4 when binding ::1 fails with %s', async (code) => {
    const listen = Server.prototype.listen
    const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
      if (args[1] !== '::1') return Reflect.apply(listen, this, args)
      queueMicrotask(() => this.emit('error', Object.assign(new Error(code), { code })))
      return this
    })
    const dualStack = new LoopbackCallbackTransport({ ...CONFIG, hosts: ['127.0.0.1', '::1'] })
    try {
      const promise = dualStack.waitForAuthorizationCode('expected', AbortSignal.timeout(5000))
      await dualStack.ready
      const port = await activePort(dualStack)
      await fetch(`http://127.0.0.1:${port}/callback?code=the-code&state=expected`)
      await expect(promise).resolves.toBe('the-code')
    } finally {
      dualStack.close()
      spy.mockRestore()
    }
  })
})

import { execFileSync } from 'node:child_process'
import type dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { JsonValue, RpcStreamSink } from '@cherrystudio/sandbox/types'

import { createScopedProxyDispatcher } from '../../../proxy/NodeProxyBackend'
import { NodeProxyController } from '../../../proxy/NodeProxyController'
import { normalizeProxyEndpoint } from '../../../proxy/proxyRouting'
import { PluginNetworkBroker } from '../PluginNetworkBroker'
import { buildTlsTrustPolicy, DEFAULT_TLS_TRUST_POLICY, type TlsTrustPolicy } from '../pure/certValidation'

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function startHttpsServer(
  creds: { key: string; cert: string },
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = https.createServer(creds, handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

function generateCaAndServerCert(): {
  caPem: string
  serverKey: string
  serverCert: string
  otherCaPem: string
  cleanup: () => void
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'cherry-broker-tls-'))
  const caKey = path.join(dir, 'ca.key')
  const caCert = path.join(dir, 'ca.pem')
  const caConf = path.join(dir, 'ca.cnf')
  writeFileSync(
    caConf,
    `[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Cherry Broker Test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n`
  )
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '30',
    '-keyout',
    caKey,
    '-out',
    caCert,
    '-config',
    caConf
  ])

  const srvKey = path.join(dir, 'srv.key')
  const srvCsr = path.join(dir, 'srv.csr')
  const srvCert = path.join(dir, 'srv.pem')
  const srvConf = path.join(dir, 'srv.cnf')
  writeFileSync(
    srvConf,
    `[req]\ndistinguished_name=dn\nreq_extensions=v3_req\nprompt=no\n[dn]\nCN=api.test.local\n[v3_req]\nsubjectAltName=DNS:api.test.local,IP:127.0.0.1\n`
  )
  execFileSync('openssl', [
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    srvKey,
    '-out',
    srvCsr,
    '-config',
    srvConf
  ])
  execFileSync('openssl', [
    'x509',
    '-req',
    '-in',
    srvCsr,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    srvCert,
    '-days',
    '30',
    '-extensions',
    'v3_req',
    '-extfile',
    srvConf
  ])

  const otherCaKey = path.join(dir, 'other-ca.key')
  const otherCaCert = path.join(dir, 'other-ca.pem')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '30',
    '-keyout',
    otherCaKey,
    '-out',
    otherCaCert,
    '-config',
    caConf
  ])

  return {
    caPem: readFileSync(caCert, 'utf8'),
    serverKey: readFileSync(srvKey, 'utf8'),
    serverCert: readFileSync(srvCert, 'utf8'),
    otherCaPem: readFileSync(otherCaCert, 'utf8'),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number
) => void

function createFakeDns(map: Record<string, string | (() => string)>): typeof dns.lookup {
  return ((hostname: string, opts: dns.LookupOptions | number | LookupCallback, cb?: LookupCallback) => {
    const callback = typeof opts === 'function' ? opts : cb!
    const options = typeof opts === 'object' ? opts : {}
    const entry = map[hostname]
    if (!entry) {
      const err = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException
      err.code = 'ENOTFOUND'
      callback(err, '')
      return
    }
    const address = typeof entry === 'function' ? entry() : entry
    if (options.all) {
      callback(null, [{ address, family: 4 }])
    } else {
      callback(null, address, 4)
    }
  }) as unknown as typeof dns.lookup
}

function createProxyMock(controller: NodeProxyController, keyRef: { value: string }) {
  return {
    get appliedProxyKey() {
      return keyRef.value
    },
    createScopedDispatcher: vi.fn((opts) => controller.createScopedDispatcher(opts))
  }
}

describe('PluginNetworkBroker', () => {
  it('enforces destination allowlists, method/header sanitization, credential injection with zero leak, and redirects', async () => {
    const receivedHeaders: Record<string, string | string[] | undefined>[] = []
    let serverAUrl = ''
    const serverA = await startHttpServer((req, res) => {
      receivedHeaders.push(req.headers)
      if (req.url === '/redirect-cross') {
        res.writeHead(302, { location: `${serverB.url}/landed` }).end()
        return
      }
      if (req.url === '/redirect-same') {
        res.writeHead(302, { location: '/ok' }).end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'session=leak',
        'proxy-authenticate': 'Basic',
        'x-safe': 'yes'
      })
      res.end(JSON.stringify({ ok: true }))
    })
    serverAUrl = serverA.url

    const serverBHeaders: Record<string, string | string[] | undefined>[] = []
    const serverB = await startHttpServer((req, res) => {
      serverBHeaders.push(req.headers)
      res.writeHead(200, { 'content-type': 'text/plain' }).end('cross-origin')
    })

    const controller = new NodeProxyController()
    const keyRef = { value: 'direct||' }
    const broker = new PluginNetworkBroker({
      proxyService: createProxyMock(controller, keyRef),
      getInternalLoopbackPorts: () => [59999],
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'manifest-host', host: 'api.example.com' }]
      }),
      resolveConnection: (pluginId, connectionId) => {
        if (pluginId === 'plugin.alpha' && connectionId === 'conn-a') {
          return {
            baseUrl: serverAUrl,
            headers: { authorization: 'Bearer super-secret-token-1234', 'x-api-key': 'key-xyz-9999' }
          }
        }
        return null
      }
    })

    try {
      // Allowed connection request injects host-side credentials & strips response cookies/proxy headers
      const okResp = await broker.fetch({
        pluginId: 'plugin.alpha',
        url: `${serverA.url}/v1/test`,
        method: 'POST',
        headers: { 'x-client': 'plugin' },
        body: JSON.stringify({ ping: 1 }),
        connectionId: 'conn-a'
      })
      expect(okResp.status).toBe(200)
      expect(okResp.headers).toMatchObject({ 'content-type': 'application/json', 'x-safe': 'yes' })
      expect(okResp.headers['set-cookie']).toBeUndefined()
      expect(okResp.headers['proxy-authenticate']).toBeUndefined()
      expect(receivedHeaders[0].authorization).toBe('Bearer super-secret-token-1234')
      expect(receivedHeaders[0]['x-api-key']).toBe('key-xyz-9999')

      // Forbidden method TRACE/TRACK/CONNECT rejected
      await expect(
        broker.fetch({
          pluginId: 'plugin.alpha',
          url: `${serverA.url}/v1/test`,
          method: 'TRACE',
          connectionId: 'conn-a'
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT })

      // Forbidden header host rejected
      await expect(
        broker.fetch({
          pluginId: 'plugin.alpha',
          url: `${serverA.url}/v1/test`,
          headers: { host: 'evil.internal' },
          connectionId: 'conn-a'
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

      // Wrong pluginId for connectionId rejected with zero secret leak
      await expect(
        broker.fetch({
          pluginId: 'plugin.beta',
          url: `${serverA.url}/v1/test`,
          connectionId: 'conn-a'
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

      // Origin mismatch for connectionId rejected
      await expect(
        broker.fetch({
          pluginId: 'plugin.alpha',
          url: `${serverB.url}/v1/test`,
          connectionId: 'conn-a'
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

      // redirect: 'error' rejects 302
      await expect(
        broker.fetch({
          pluginId: 'plugin.alpha',
          url: `${serverA.url}/redirect-same`,
          connectionId: 'conn-a'
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

      // redirect: 'follow' validates hops & strips cross-origin credentials
      const brokerWithBoth = new PluginNetworkBroker({
        proxyService: createProxyMock(controller, keyRef),
        resolvePluginPolicy: () => ({
          grants: [{ kind: 'connection-origin', origin: serverB.url }]
        }),
        resolveConnection: () => ({
          baseUrl: serverAUrl,
          headers: { authorization: 'Bearer super-secret-token-1234' }
        })
      })
      const manualRedirectRes = await brokerWithBoth.fetch({
        pluginId: 'plugin.alpha',
        url: `${serverA.url}/redirect-cross`,
        connectionId: 'conn-a',
        redirect: 'manual'
      })
      expect(manualRedirectRes.status).toBe(302)
      expect(manualRedirectRes.headers.location).toBe(`${serverB.url}/landed`)

      const redirected = await brokerWithBoth.fetch({
        pluginId: 'plugin.alpha',
        url: `${serverA.url}/redirect-cross`,
        connectionId: 'conn-a',
        redirect: 'follow'
      })
      expect(Buffer.from(redirected.body).toString('utf8')).toBe('cross-origin')
      expect(serverBHeaders[0].authorization).toBeUndefined()
      await brokerWithBoth.dispose()
    } finally {
      await broker.dispose()
      await Promise.all([serverA.close(), serverB.close()])
    }
  })

  it('prevents DNS-rebinding TOCTOU at connect.lookup while exempting 198.18.0.0/15', async () => {
    const tlsCerts = generateCaAndServerCert()
    const httpsServer = await startHttpsServer({ key: tlsCerts.serverKey, cert: tlsCerts.serverCert }, (_req, res) =>
      res.writeHead(200).end('fake-ip-ok')
    )

    // Note: manifest host requires default port 443; use connection-origin for non-443 HTTPS port or test lookup directly
    // Test 1: manifest-host with rebinding DNS (1st call public, 2nd call 127.0.0.1)
    let callCount = 0
    const controller = new NodeProxyController()
    const keyRef = { value: 'fixed_servers|http://127.0.0.1:9|localhost' }
    const rebindBroker = new PluginNetworkBroker({
      proxyService: {
        get appliedProxyKey() {
          return keyRef.value
        },
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({
            endpoint: null,
            bypassRules: [],
            options: opts
          })
      },
      dnsLookupFn: createFakeDns({
        'api.test.local': () => {
          callCount += 1
          return callCount === 1 ? '93.184.216.34' : '127.0.0.1'
        }
      }),
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'manifest-host', host: 'api.test.local' }]
      })
    })

    await expect(
      rebindBroker.fetch({ pluginId: 'plugin.alpha', url: 'https://api.test.local/v1' })
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    expect(callCount).toBe(2)
    await rebindBroker.dispose()

    // Test 2: 198.18.0.1 exemption via real connect.lookup inside SelectiveDispatcher
    const fakeIpPolicy = buildTlsTrustPolicy({ enabled: true, pems: [tlsCerts.caPem] })
    const brokerWithProxy = new PluginNetworkBroker({
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({
            endpoint: null,
            bypassRules: [],
            options: {
              ...opts,
              lookup: createFakeDns({ 'api.test.local': '127.0.0.1' })
            }
          })
      },
      getTlsPolicy: () => fakeIpPolicy,
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'connection-origin', origin: `https://api.test.local:${httpsServer.port}` }]
      })
    })
    const res = await brokerWithProxy.fetch({
      pluginId: 'plugin.alpha',
      url: `https://api.test.local:${httpsServer.port}/ok`
    })
    expect(Buffer.from(res.body).toString('utf8')).toBe('fake-ip-ok')

    // Explicitly verify 198.18.0.1 passes strict manifest lookup
    let fakeIpAllowedCalls = 0
    const strictFakeIpBroker = new PluginNetworkBroker({
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({
            endpoint: null,
            bypassRules: [],
            options: opts
          })
      },
      dnsLookupFn: createFakeDns({
        'clash-fakeip.example': () => {
          fakeIpAllowedCalls += 1
          return '198.18.0.55'
        }
      }),
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'manifest-host', host: 'clash-fakeip.example' }]
      })
    })
    // Fails with connection/timeout or TLS, NOT PERMISSION_DENIED
    await expect(
      strictFakeIpBroker.fetch({
        pluginId: 'plugin.alpha',
        url: 'https://clash-fakeip.example/ping',
        timeoutMs: 300
      })
    ).rejects.not.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    expect(fakeIpAllowedCalls).toBeGreaterThanOrEqual(1)

    await brokerWithProxy.dispose()
    await strictFakeIpBroker.dispose()
    await controller.configure({})
    await httpsServer.close()
    tlsCerts.cleanup()
  })

  it('honors HTTP CONNECT proxy, bypass rules, custom CA on proxy+direct, and hot-reloads dispatchers', async () => {
    const tlsCerts = generateCaAndServerCert()
    const httpsTarget = await startHttpsServer({ key: tlsCerts.serverKey, cert: tlsCerts.serverCert }, (_req, res) =>
      res.writeHead(200).end('via-tls')
    )

    const tunnelTargets: string[] = []
    const proxyServer = http.createServer((_req, res) => res.writeHead(502).end())
    proxyServer.on('connect', (req, clientSocket, head) => {
      tunnelTargets.push(req.url ?? '')
      const [host, portStr] = (req.url ?? '').split(':')
      const targetSocket = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) targetSocket.write(head)
        targetSocket.pipe(clientSocket)
        clientSocket.pipe(targetSocket)
      })
      targetSocket.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    })
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxyServer.address() as AddressInfo).port
    const proxyUrl = `http://127.0.0.1:${proxyPort}`

    let tlsPolicy: TlsTrustPolicy = DEFAULT_TLS_TRUST_POLICY
    let proxyKey = `fixed_servers|${proxyUrl}|<-loopback>`
    let endpoint = normalizeProxyEndpoint(proxyUrl)
    let bypassRules = ['<-loopback>']

    const createdDispatchers: Array<{ close: ReturnType<typeof vi.fn> }> = []
    const broker = new PluginNetworkBroker({
      proxyService: {
        get appliedProxyKey() {
          return proxyKey
        },
        createScopedDispatcher: (opts) => {
          const dispatcher = createScopedProxyDispatcher({
            endpoint,
            bypassRules,
            options: opts
          })
          const closeSpy = vi.spyOn(dispatcher, 'close')
          createdDispatchers.push({ close: closeSpy })
          return dispatcher
        }
      },
      getTlsPolicy: () => tlsPolicy,
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'connection-origin', origin: httpsTarget.url }]
      })
    })

    try {
      // 1. Default TLS policy MUST reject self-signed CA cert even through proxy
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/secret` })).rejects.toBeInstanceOf(
        PluginError
      )
      expect(tunnelTargets.length).toBeGreaterThanOrEqual(1)

      // 2. Enable custom CA (wrong CA first -> still rejects because rejectUnauthorized: true)
      tlsPolicy = buildTlsTrustPolicy({ enabled: true, pems: [tlsCerts.otherCaPem] })
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/secret` })).rejects.toBeInstanceOf(
        PluginError
      )
      expect(createdDispatchers[0].close).toHaveBeenCalledTimes(1)

      // 3. Hot-reload to matching custom CA -> succeeds through HTTP CONNECT proxy
      tlsPolicy = buildTlsTrustPolicy({ enabled: true, pems: [tlsCerts.caPem] })
      const okProxied = await broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/secret` })
      expect(Buffer.from(okProxied.body).toString('utf8')).toBe('via-tls')
      expect(createdDispatchers[1].close).toHaveBeenCalledTimes(1)

      // 4. Hot-reload proxy bypass rules -> bypasses proxy and hits direct Agent with custom CA
      const tunnelsBeforeBypass = tunnelTargets.length
      proxyKey = `fixed_servers|${proxyUrl}|127.0.0.1`
      bypassRules = ['127.0.0.1']
      const okBypassed = await broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/direct` })
      expect(Buffer.from(okBypassed.body).toString('utf8')).toBe('via-tls')
      expect(tunnelTargets.length).toBe(tunnelsBeforeBypass)
      expect(createdDispatchers[2].close).toHaveBeenCalledTimes(1)

      // 5. Hot-reload back to default TLS -> rejects again
      endpoint = null
      proxyKey = 'direct||'
      tlsPolicy = DEFAULT_TLS_TRUST_POLICY
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/secret` })).rejects.toBeInstanceOf(
        PluginError
      )
      expect(createdDispatchers[3].close).toHaveBeenCalledTimes(1)
    } finally {
      await broker.dispose()
      proxyServer.closeAllConnections()
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()))
      await httpsTarget.close()
      tlsCerts.cleanup()
    }
  })

  it('enforces 1 MiB request cap, 5 MiB response cap with socket abort, concurrency quota, 32 KiB streaming, and abortPlugin', async () => {
    let serverAbortedLarge = false
    let serverAbortedStream = false
    const server = await startHttpServer((req, res) => {
      if (req.url === '/large') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        const chunk = Buffer.alloc(64 * 1024, 0x61)
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer)
            return
          }
          res.write(chunk)
        }, 5)
        res.on('close', () => {
          serverAbortedLarge = true
          clearInterval(timer)
        })
        return
      }
      if (req.url === '/stream-chunks') {
        res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'drop=me' })
        res.write(Buffer.alloc(70 * 1024, 0x42)) // 70 KiB -> 32 + 32 + 6 KiB
        res.end()
        return
      }
      if (req.url === '/hang-stream') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('first-chunk')
        res.on('close', () => {
          serverAbortedStream = true
        })
        return
      }
      res.writeHead(200).end('ok')
    })

    const controller = new NodeProxyController()
    const broker = new PluginNetworkBroker({
      proxyService: createProxyMock(controller, { value: 'direct||' }),
      maxRequestBytes: 1024 * 1024,
      maxResponseBytes: 512 * 1024, // Keep test fast while verifying cap + abort
      streamChunkBytes: 32 * 1024,
      maxConcurrentPerPlugin: 2,
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'connection-origin', origin: server.url }]
      })
    })

    try {
      // Request body > 1 MiB rejected before dispatch
      await expect(
        broker.fetch({
          pluginId: 'plugin.alpha',
          url: `${server.url}/upload`,
          method: 'POST',
          body: Buffer.alloc(1024 * 1024 + 1, 0x41)
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.QUOTA_EXCEEDED })

      // Response > cap triggers abort + QUOTA_EXCEEDED
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/large` })).rejects.toMatchObject({
        code: PluginErrorCode.QUOTA_EXCEEDED
      })
      await vi.waitFor(() => expect(serverAbortedLarge).toBe(true))

      // Streaming chunks capped at 32 KiB with backpressure and stripped response headers
      const frames: JsonValue[] = []
      const sink: RpcStreamSink = {
        push: async (frame) => {
          await new Promise((r) => setTimeout(r, 2))
          frames.push(frame)
        }
      }
      await broker.stream({ pluginId: 'plugin.alpha', url: `${server.url}/stream-chunks` }, sink)
      expect(frames[0]).toMatchObject({
        type: 'headers',
        status: 200,
        headers: { 'content-type': 'text/plain' }
      })
      expect((frames[0] as { headers: Record<string, string> }).headers['set-cookie']).toBeUndefined()
      const chunkFrames = frames.slice(1) as Array<{ type: 'chunk'; data: string }>
      expect(chunkFrames.length).toBeGreaterThanOrEqual(3)
      for (const frame of chunkFrames) {
        expect(Buffer.from(frame.data, 'base64').byteLength).toBeLessThanOrEqual(32 * 1024)
      }
      const assembled = Buffer.concat(chunkFrames.map((frame) => Buffer.from(frame.data, 'base64')))
      expect(assembled).toEqual(Buffer.alloc(70 * 1024, 0x42))

      // Concurrency quota + abortPlugin closes active hanging stream sockets immediately
      let hangStreamsReady = 0
      let resolveBothReady!: () => void
      const bothStreamsReady = new Promise<void>((resolve) => {
        resolveBothReady = resolve
      })
      const makeReadySink = (): RpcStreamSink => ({
        push: async (frame) => {
          if (typeof frame === 'object' && frame !== null && !Array.isArray(frame) && frame.type === 'chunk') {
            hangStreamsReady += 1
            if (hangStreamsReady === 2) resolveBothReady()
          }
        }
      })

      const stream1 = broker.stream({ pluginId: 'plugin.alpha', url: `${server.url}/hang-stream` }, makeReadySink())
      const stream2 = broker.stream({ pluginId: 'plugin.alpha', url: `${server.url}/hang-stream` }, makeReadySink())
      await bothStreamsReady

      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/ok` })).rejects.toMatchObject({
        code: PluginErrorCode.RATE_LIMITED
      })

      broker.abortPlugin('plugin.alpha')
      await expect(stream1).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
      await expect(stream2).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
      await vi.waitFor(() => expect(serverAbortedStream).toBe(true))

      // Slot is released after abort
      const recovered = await broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/ok` })
      expect(Buffer.from(recovered.body).toString('utf8')).toBe('ok')
    } finally {
      await broker.dispose()
      await server.close()
    }
  })

  it('routes SOCKS5 proxy traffic with custom CA TLS trust policy through SelectiveDispatcher', async () => {
    const tlsCerts = generateCaAndServerCert()
    const httpsTarget = await startHttpsServer({ key: tlsCerts.serverKey, cert: tlsCerts.serverCert }, (_req, res) =>
      res.writeHead(200).end('via-socks5-ca')
    )

    const socksTargets: string[] = []
    const activeSocksSockets = new Set<net.Socket>()
    const socksServer = net.createServer((clientSocket) => {
      activeSocksSockets.add(clientSocket)
      clientSocket.on('close', () => activeSocksSockets.delete(clientSocket))
      let stage: 'greeting' | 'request' | 'connected' = 'greeting'
      let targetSocket: net.Socket | null = null
      clientSocket.on('data', (chunk) => {
        if (stage === 'greeting') {
          stage = 'request'
          clientSocket.write(Buffer.from([0x05, 0x00]))
          return
        }
        if (stage === 'request') {
          const atyp = chunk[3]
          let host = ''
          let portOffset = 0
          if (atyp === 1) {
            host = `${chunk[4]}.${chunk[5]}.${chunk[6]}.${chunk[7]}`
            portOffset = 8
          } else if (atyp === 3) {
            const len = chunk[4]
            host = chunk.subarray(5, 5 + len).toString('utf8')
            portOffset = 5 + len
          }
          const port = chunk.readUInt16BE(portOffset)
          socksTargets.push(`${host}:${port}`)
          stage = 'connected'
          targetSocket = net.connect(port, host, () => {
            activeSocksSockets.add(targetSocket!)
            targetSocket!.on('close', () => activeSocksSockets.delete(targetSocket!))
            clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            targetSocket!.pipe(clientSocket)
            clientSocket.pipe(targetSocket!)
          })
          targetSocket.on('error', () => clientSocket.destroy())
        }
      })
      clientSocket.on('error', () => targetSocket?.destroy())
    })
    await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve))
    const socksPort = (socksServer.address() as AddressInfo).port
    const socksUrl = `socks5://127.0.0.1:${socksPort}`

    let tlsPolicy: TlsTrustPolicy = DEFAULT_TLS_TRUST_POLICY
    const broker = new PluginNetworkBroker({
      proxyService: {
        appliedProxyKey: `fixed_servers|${socksUrl}|<-loopback>`,
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({
            endpoint: normalizeProxyEndpoint(socksUrl),
            bypassRules: ['<-loopback>'],
            options: opts
          })
      },
      getTlsPolicy: () => tlsPolicy,
      resolvePluginPolicy: () => ({
        grants: [{ kind: 'connection-origin', origin: httpsTarget.url }]
      })
    })

    try {
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/test` })).rejects.toBeInstanceOf(
        PluginError
      )
      expect(socksTargets.length).toBeGreaterThanOrEqual(1)

      tlsPolicy = buildTlsTrustPolicy({ enabled: true, pems: [tlsCerts.caPem] })
      const ok = await broker.fetch({ pluginId: 'plugin.alpha', url: `${httpsTarget.url}/test` })
      expect(Buffer.from(ok.body).toString('utf8')).toBe('via-socks5-ca')
    } finally {
      await broker.dispose()
      for (const sock of activeSocksSockets) sock.destroy()
      await new Promise<void>((resolve) => socksServer.close(() => resolve()))
      await httpsTarget.close()
      tlsCerts.cleanup()
    }
  })

  it('handles HEAD/204 Content-Length > cap, private proxy DNS precheck blocking, stream sink errors without CANCELLED clobber, and async prep abort', async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/head-big') {
        res.writeHead(200, { 'content-length': String(100 * 1024 * 1024) })
        res.end()
        return
      }
      if (req.url === '/no-content') {
        res.writeHead(204, { 'content-length': String(100 * 1024 * 1024) })
        res.end()
        return
      }
      if (req.url === '/stream-data') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('hello-stream')
        return
      }
      res.writeHead(200).end('ok')
    })

    let proxyKey = 'direct||'
    let releasePolicy!: () => void
    let delayPolicy = false
    const broker = new PluginNetworkBroker({
      proxyService: {
        get appliedProxyKey() {
          return proxyKey
        },
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts })
      },
      resolvePluginPolicy: async () => {
        if (delayPolicy) {
          await new Promise<void>((resolve) => {
            releasePolicy = resolve
          })
        }
        return {
          grants: [
            { kind: 'connection-origin', origin: server.url },
            { kind: 'connection-origin', origin: 'https://intranet.local' }
          ]
        }
      },
      dnsLookupFn: ((_host: string, _opts: unknown, cb: any) => {
        cb(null, [{ address: '127.0.0.1', family: 4 }])
      }) as typeof dns.lookup,
      maxResponseBytes: 1024
    })

    try {
      // HEAD and 204 skip Content-Length size enforcement cleanly.
      const headRes = await broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/head-big`, method: 'HEAD' })
      expect(headRes.status).toBe(200)
      expect(headRes.body.byteLength).toBe(0)

      const noContentRes = await broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/no-content` })
      expect(noContentRes.status).toBe(204)

      // Non-loopback private origin under upstream proxy runs DNS precheck and blocks resolved 127.0.0.1.
      proxyKey = 'fixed_servers|http://127.0.0.1:8888|'
      await expect(broker.fetch({ pluginId: 'plugin.alpha', url: 'https://intranet.local/api' })).rejects.toMatchObject(
        { code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' }
      )
      proxyKey = 'direct||'

      // Upstream/sink failure inside stream() preserves true error classification instead of CANCELLED.
      await expect(
        broker.stream(
          { pluginId: 'plugin.alpha', url: `${server.url}/stream-data` },
          {
            push: async () => {
              throw new PluginError(PluginErrorCode.INTERNAL, 'sink exploded')
            }
          }
        )
      ).rejects.toMatchObject({ code: PluginErrorCode.INTERNAL, message: expect.stringContaining('sink exploded') })

      // abortPlugin during async policy resolution aborts promptly and releases concurrency slot.
      delayPolicy = true
      const abortedFetch = broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/ok` })
      await new Promise((r) => setTimeout(r, 15))
      broker.abortPlugin('plugin.alpha')
      releasePolicy?.()
      await expect(abortedFetch).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    } finally {
      await broker.dispose()
      await server.close()
    }
  })

  it('binds a single ready Node routing snapshot per hop even when appliedProxyKey is null after session apply failure', async () => {
    const server = await startHttpServer((_req, res) => res.writeHead(200).end('ok'))
    const proxySnapshot = {
      version: 2,
      key: 'fixed_servers|http://127.0.0.1:8888|#v2',
      endpoint: normalizeProxyEndpoint('http://127.0.0.1:8888'),
      bypassRules: ['127.0.0.1']
    }
    const ensureReadyMock = vi.fn(async () => proxySnapshot)
    const createDispatcherMock = vi.fn((opts: any, snapshot?: any) =>
      createScopedProxyDispatcher({
        endpoint: snapshot?.endpoint ?? null,
        bypassRules: snapshot?.bypassRules ?? [],
        options: opts
      })
    )
    const dnsLookupMock = vi.fn((_host: string, _opts: unknown, cb: any) => {
      cb(null, [{ address: '127.0.0.1', family: 4 }])
    }) as unknown as typeof dns.lookup

    const broker = new PluginNetworkBroker({
      proxyService: {
        appliedProxyKey: null,
        getNodeRoutingSnapshot: () => ({ version: 0, key: 'uninitialized', endpoint: null, bypassRules: [] }),
        ensureNodeRoutingReady: ensureReadyMock,
        createScopedDispatcher: createDispatcherMock
      },
      resolvePluginPolicy: () => ({
        grants: [
          { kind: 'manifest-host', host: 'blocked.example' },
          { kind: 'connection-origin', origin: server.url }
        ]
      }),
      dnsLookupFn: dnsLookupMock
    })

    try {
      await expect(
        broker.fetch({ pluginId: 'plugin.alpha', url: 'https://blocked.example/path' })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
      expect(ensureReadyMock).toHaveBeenCalledTimes(1)
      expect(dnsLookupMock).toHaveBeenCalledTimes(1)
      expect(createDispatcherMock).not.toHaveBeenCalled()

      const res = await broker.fetch({ pluginId: 'plugin.alpha', url: `${server.url}/direct` })
      expect(res.status).toBe(200)
      expect(createDispatcherMock).toHaveBeenCalledWith(expect.anything(), proxySnapshot)
    } finally {
      await broker.dispose()
      await server.close()
    }
  })
})

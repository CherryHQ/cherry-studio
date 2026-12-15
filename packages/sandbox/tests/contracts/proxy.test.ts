import { createServer, request } from 'node:http'

import { expect, it } from 'vitest'

import { compilePolicy } from '../../src/backends/mxc/policy.js'
import { createProxy, isBlockedDnsAddress, redactProxyUrl } from '../../src/backends/mxc/proxy.js'
import { validateSpec } from '../../src/host/validateSpec.js'
import { spec } from '../fixtures.js'

function get(proxy: string, url: string, method = 'GET') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const target = new URL(proxy)
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        method,
        path: method === 'CONNECT' ? new URL(url).host : url,
        agent: false
      },
      (response) => {
        let body = ''
        response.on('data', (chunk) => {
          body += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode!, body }))
      }
    )
    req.on('connect', (response, socket) => {
      socket.destroy()
      resolve({ status: response.statusCode!, body: '' })
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('timeout')))
    req.end()
  })
}

it('enforces host and port grants for HTTP and CONNECT, isolates proxies and revokes access on close', async () => {
  let hits = 0
  const target = createServer((_, response) => {
    hits++
    response.end('fixture')
  })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  const address = target.address()
  if (!address || typeof address === 'string') throw new Error('Missing address')
  const destination = `http://127.0.0.1:${address.port}/`
  const granted = await createProxy([{ host: '127.0.0.1', port: address.port }], () => {})
  const denied = await createProxy([], () => {})
  const dnsAlias = await createProxy([{ host: 'localhost', port: address.port }], () => {})
  try {
    expect(await get(granted.url, destination)).toEqual({ status: 200, body: 'fixture' })
    expect((await get(granted.url, destination, 'CONNECT')).status).toBe(200)
    for (const method of ['GET', 'CONNECT']) {
      expect((await get(denied.url, destination, method)).status).toBe(403)
      expect((await get(granted.url, `http://localhost:${address.port}/`, method)).status).toBe(403)
      expect((await get(granted.url, 'http://127.0.0.1:1/', method)).status).toBe(403)
    }
    expect((await get(dnsAlias.url, `http://localhost:${address.port}/`)).status).not.toBe(200)
    expect(hits).toBe(1)
    await granted.close()
    await expect(get(granted.url, destination)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await granted.close()
  } finally {
    await Promise.all([granted.close(), denied.close(), dnsAlias.close()])
    target.closeAllConnections()
    await new Promise<void>((resolve) => target.close(() => resolve()))
  }
})

it.each([
  { host: '*', port: 443 },
  { host: 'https://example.com', port: 443 },
  { host: 'example.com', port: 0 },
  { host: 'example.com', port: 65536 },
  { host: 'example.com', port: 1.5 }
])('rejects malformed proxy grants before launch: %j', (target) => {
  expect(() => validateSpec({ ...spec(), network: { mode: 'proxy', targets: [target] } })).toThrow(
    'Invalid sandbox specification'
  )
})

it('blocks private/special DNS addresses while exempting Clash/Surge 198.18.0.0/15', () => {
  for (const blocked of [
    '0.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.88.99.1',
    '192.168.1.1',
    '224.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:192.88.99.1',
    '2001:2::1',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fe80::1',
    'not-an-ip'
  ]) {
    expect(isBlockedDnsAddress(blocked), blocked).toBe(true)
  }
  for (const allowed of [
    '198.18.0.1',
    '198.19.255.254',
    '::ffff:198.18.0.1',
    '93.184.216.34',
    '2606:2800:220:1:248:1893:25c8:1946'
  ]) {
    expect(isBlockedDnsAddress(allowed), allowed).toBe(false)
  }
})

it('chains allowlisted external targets through upstreamProxyUrl while bypassing loopback and blocking private DNS aliases', async () => {
  const upstreamHits: string[] = []
  const upstream = createServer((req, res) => {
    upstreamHits.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('via-upstream')
  })
  const localTarget = createServer((_, res) => {
    res.end('direct-loopback')
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => localTarget.listen(0, '127.0.0.1', resolve))
  const upstreamAddr = upstream.address()
  const localAddr = localTarget.address()
  if (!upstreamAddr || typeof upstreamAddr === 'string' || !localAddr || typeof localAddr === 'string') {
    throw new Error('Missing server address')
  }
  const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`
  const proxy = await createProxy(
    [
      { host: 'allowed.invalid', port: 80 },
      { host: 'localhost', port: localAddr.port },
      { host: '127.0.0.1', port: localAddr.port }
    ],
    () => {},
    { upstreamProxyUrl: upstreamUrl }
  )
  try {
    expect(await get(proxy.url, 'http://allowed.invalid/ping')).toEqual({ status: 200, body: 'via-upstream' })
    expect(upstreamHits).toEqual(['http://allowed.invalid/ping'])
    expect((await get(proxy.url, 'http://unlisted.invalid/ping')).status).toBe(403)
    expect((await get(proxy.url, `http://localhost:${localAddr.port}/`)).status).toBe(403)
    expect(await get(proxy.url, `http://127.0.0.1:${localAddr.port}/`)).toEqual({
      status: 200,
      body: 'direct-loopback'
    })
    expect(upstreamHits).toEqual(['http://allowed.invalid/ping'])
  } finally {
    await proxy.close()
    upstream.closeAllConnections()
    localTarget.closeAllConnections()
    await Promise.all([
      new Promise<void>((resolve) => upstream.close(() => resolve())),
      new Promise<void>((resolve) => localTarget.close(() => resolve()))
    ])
  }
})

it('validates upstreamProxyUrl and redacts credentials in effectivePolicy', () => {
  for (const bad of ['file:///etc/passwd', 'ftp://proxy:21', 'not-a-url', 'http://proxy:8080/#frag']) {
    expect(() => validateSpec({ ...spec(), network: { mode: 'proxy', targets: [], upstreamProxyUrl: bad } })).toThrow(
      'Invalid sandbox specification'
    )
  }
  expect(redactProxyUrl('http://user:secret@proxy.example.com:8080/')).toBe('http://proxy.example.com:8080')
  if (process.platform === 'darwin') {
    const validated = validateSpec({
      ...spec(),
      network: {
        mode: 'proxy',
        targets: [{ host: 'api.example.com', port: 443 }],
        upstreamProxyUrl: 'http://alice:hunter2@proxy.internal:8080'
      }
    })
    const compiled = compilePolicy(validated)
    expect(compiled.effectivePolicy.network).toEqual({
      mode: 'proxy',
      targets: [{ host: 'api.example.com', port: 443 }],
      upstreamProxyUrl: 'http://proxy.internal:8080'
    })
    expect((compiled.effectivePolicy.limitations ?? []).some((line) => line.includes('Upstream proxy chaining'))).toBe(
      true
    )

    const directCompiled = compilePolicy(
      validateSpec({
        ...spec(),
        network: { mode: 'proxy', targets: [{ host: 'api.example.com', port: 443 }] }
      })
    )
    expect(
      (directCompiled.effectivePolicy.limitations ?? []).some((line) => line.includes('Upstream proxy chaining'))
    ).toBe(false)
  }
})

it('forwards HTTPS upstream proxy requests using custom upstreamProxyCa roots when configured', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const https = await import('node:https')
  const net = await import('node:net')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')

  const dir = mkdtempSync(path.join(tmpdir(), 'proxy-custom-ca-'))
  try {
    const caKey = path.join(dir, 'ca.key')
    const caCert = path.join(dir, 'ca.pem')
    const srvKey = path.join(dir, 'srv.key')
    const srvCsr = path.join(dir, 'srv.csr')
    const srvCert = path.join(dir, 'srv.crt')
    const extFile = path.join(dir, 'ext.cnf')

    execFileSync('openssl', ['genrsa', '-out', caKey, '2048'], { stdio: 'ignore' })
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-new',
        '-nodes',
        '-key',
        caKey,
        '-sha256',
        '-days',
        '30',
        '-out',
        caCert,
        '-subj',
        '/CN=UpstreamTestCA'
      ],
      { stdio: 'ignore' }
    )
    execFileSync('openssl', ['genrsa', '-out', srvKey, '2048'], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-new', '-key', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'], {
      stdio: 'ignore'
    })
    writeFileSync(extFile, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n', 'utf8')
    execFileSync(
      'openssl',
      [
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
        '-sha256',
        '-extfile',
        extFile
      ],
      { stdio: 'ignore' }
    )

    const caPem = readFileSync(caCert, 'utf8')
    const targetServer = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('tunneled-ok')
    })
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    const targetAddr = targetServer.address()
    if (!targetAddr || typeof targetAddr === 'string') throw new Error('Missing target address')

    const upstream = https.createServer({ key: readFileSync(srvKey), cert: readFileSync(srvCert) }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`https-upstream:${req.url}`)
    })
    upstream.on('connect', (_req, clientSocket) => {
      const targetSocket = net.connect(targetAddr.port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        targetSocket.pipe(clientSocket)
        clientSocket.pipe(targetSocket)
      })
      targetSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => targetSocket.destroy())
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamAddr = upstream.address()
    if (!upstreamAddr || typeof upstreamAddr === 'string') throw new Error('Missing upstream address')

    const upstreamUrl = `https://127.0.0.1:${upstreamAddr.port}`
    const untrustedProxy = await createProxy([{ host: 'allowed.invalid', port: targetAddr.port }], () => {}, {
      upstreamProxyUrl: upstreamUrl
    })
    const trustedProxy = await createProxy([{ host: 'allowed.invalid', port: targetAddr.port }], () => {}, {
      upstreamProxyUrl: upstreamUrl,
      upstreamProxyCa: [caPem]
    })

    try {
      const untrustedGet = await get(untrustedProxy.url, `http://allowed.invalid:${targetAddr.port}/http`)
      expect(untrustedGet.status).toBeGreaterThanOrEqual(500)

      const trustedGet = await get(trustedProxy.url, `http://allowed.invalid:${targetAddr.port}/http`)
      expect(trustedGet).toEqual({
        status: 200,
        body: `https-upstream:http://allowed.invalid:${targetAddr.port}/http`
      })

      const trustedConnect = await get(trustedProxy.url, `http://allowed.invalid:${targetAddr.port}/`, 'CONNECT')
      expect(trustedConnect.status).toBe(200)
    } finally {
      await Promise.all([untrustedProxy.close(), trustedProxy.close()])
      upstream.closeAllConnections()
      targetServer.closeAllConnections()
      await Promise.all([
        new Promise<void>((resolve) => upstream.close(() => resolve())),
        new Promise<void>((resolve) => targetServer.close(() => resolve()))
      ])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

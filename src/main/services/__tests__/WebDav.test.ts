import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getSentryLogContext } from '@shared/utils/sentry'

import WebDav from '../WebDav'

// import.meta.url (not __dirname) keeps module init valid under pure-ESM pools.
const FIXTURES_DIR = fileURLToPath(new URL('./fixtures', import.meta.url))
const SELF_SIGNED_KEY = readFileSync(`${FIXTURES_DIR}/self-signed-key.pem`, 'utf-8')
const SELF_SIGNED_CERT = readFileSync(`${FIXTURES_DIR}/self-signed-cert.pem`, 'utf-8')

// Any HTTP response (even 404) is enough: the TLS handshake happens before
// HTTP semantics, which is exactly the layer under test.
function createTlsServer(): Promise<{ server: https.Server; port: number }> {
  return new Promise((resolve) => {
    const server = https.createServer(
      {
        key: SELF_SIGNED_KEY,
        cert: SELF_SIGNED_CERT
      },
      (_req, res) => {
        res.statusCode = 404
        res.end()
      }
    )
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port })
    })
  })
}

function createPlainHttpServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 404
      res.end()
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port })
    })
  })
}

const closeServer = (server: https.Server | http.Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()))

describe('WebDav TLS verification', () => {
  let servers: Array<https.Server | http.Server>

  beforeEach(() => {
    servers = []
  })
  afterEach(async () => {
    await Promise.all(servers.map(closeServer))
  })

  it('rejects a self-signed certificate by default (fail-closed)', async () => {
    const { server, port } = await createTlsServer()
    servers.push(server)
    const webdav = new WebDav({ webdavHost: `https://127.0.0.1:${port}` })

    // The raw chain-trust message must survive the client layer: the renderer
    // matcher classifies on this text to surface the opt-in guidance.
    await expect(webdav.checkConnection()).rejects.toThrow(/self[- ]signed certificate/i)
  })

  it('keeps HTTP authentication failures local without swallowing the caller error', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 401
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const webdav = new WebDav({ webdavHost: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
    await expect(webdav.getDirectoryContents()).rejects.toMatchObject({ status: 401, reportingHandled: true })
    const entry = mockMainLoggerService.error.mock.calls.at(-1)![1]
    expect(getSentryLogContext(entry)).toBeUndefined()
    expect(entry.failure.reason).toBe('storage_remote_unavailable')
  })

  it('accepts the self-signed certificate when allowSelfSignedTls is opted in', async () => {
    const { server, port } = await createTlsServer()
    servers.push(server)
    const webdav = new WebDav({
      webdavHost: `https://127.0.0.1:${port}`,
      allowSelfSignedTls: true
    })

    // Handshake succeeds; the stub server answers 404 so exists() resolves false.
    await expect(webdav.checkConnection()).resolves.toBe(false)
  })

  it('is unaffected for plain-http hosts (agent only serves https)', async () => {
    const { server, port } = await createPlainHttpServer()
    servers.push(server)
    const webdav = new WebDav({ webdavHost: `http://127.0.0.1:${port}` })

    await expect(webdav.checkConnection()).resolves.toBe(false)
  })

  it('keeps opt-in plain-http hosts off the verification-skipping agent', async () => {
    // Opting into self-signed TLS must not reroute http traffic through the
    // https agent — that would fail the handshake here.
    const { server, port } = await createPlainHttpServer()
    servers.push(server)
    const webdav = new WebDav({
      webdavHost: `http://127.0.0.1:${port}`,
      allowSelfSignedTls: true
    })

    await expect(webdav.checkConnection()).resolves.toBe(false)
  })

  it('treats allowSelfSignedTls: false the same as unset (verifies)', async () => {
    const { server, port } = await createTlsServer()
    servers.push(server)
    const webdav = new WebDav({
      webdavHost: `https://127.0.0.1:${port}`,
      allowSelfSignedTls: false
    })

    await expect(webdav.checkConnection()).rejects.toThrow(/self[- ]signed certificate/i)
  })
})

it('rejects the WebDAV backup stream when the server disconnects after sending part of the file', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': 100 })
    res.write('partial')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const webdav = new WebDav({ webdavHost: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  try {
    const stream = await webdav.createReadStream('backup.zip')
    try {
      const [chunk] = await once(stream, 'data')
      expect(chunk.length).toBeGreaterThan(0)
      const done = finished(stream)
      server.closeAllConnections()
      await expect(Promise.race([done, delay(2000, undefined, { ref: false })])).rejects.toThrow()
    } finally {
      stream.destroy()
    }
  } finally {
    await closeServer(server)
  }
})

describe('WebDAV upload error classification', () => {
  it.each([
    { status: 413, stream: false },
    { status: 413, stream: true },
    { status: 401, stream: false },
    { status: 507, stream: false }
  ])('classifies upload status $status (stream: $stream)', async ({ status, stream }) => {
    const webdav = new WebDav({ webdavHost: 'https://example.com/dav' })
    const error = Object.assign(new Error(`Invalid response: ${status} private server details`), { status })
    vi.spyOn(webdav.instance!, 'exists').mockResolvedValue(true)
    vi.spyOn(webdav.instance!, 'putFileContents').mockRejectedValue(error)

    const data = stream ? Readable.from(Buffer.from('backup')) : Buffer.from('backup')
    if (status === 413) {
      await expect(webdav.putFileContents('backup.zip', data)).rejects.toMatchObject({
        message: 'BACKUP_WEBDAV_TOO_LARGE: HTTP 413',
        reportingHandled: true,
        cause: error
      })
    } else {
      await expect(webdav.putFileContents('backup.zip', data)).rejects.toBe(error)
    }
    const entry = mockMainLoggerService.error.mock.calls.at(-1)![1]
    expect(entry.failure).toMatchObject({ kind: 'expected', reason: 'storage_remote_unavailable' })
    expect(getSentryLogContext(entry)).toBeUndefined()
  })
})

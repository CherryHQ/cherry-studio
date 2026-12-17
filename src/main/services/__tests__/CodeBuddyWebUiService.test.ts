import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import type * as ProcessRunner from '@main/utils/processRunner'

import { CodeBuddyWebUiService } from '../CodeBuddyWebUiService'
import { ProcessManager } from '../process'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})
vi.mock('@main/ai/runtime/acp/acpLaunch', () => ({
  resolveAcpLaunch: async () => ({ executable: process.execPath, env: process.env })
}))
vi.mock('@main/utils/processRunner', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessRunner>()
  return {
    ...actual,
    crossPlatformSpawn: (_command: string, args: string[], options: Parameters<typeof actual.crossPlatformSpawn>[2]) =>
      actual.crossPlatformSpawn(
        process.execPath,
        [
          '-e',
          `
        const http = require('node:http');
        const args = process.argv;
        http.createServer((req, res) => {
          if (req.url.startsWith('/auth')) {
            res.statusCode = new URL(req.url, 'http://localhost').searchParams.get('password') === process.env.CODEBUDDY_GATEWAY_PASSWORD ? 200 : 401;
          }
          res.end('<title>CodeBuddy Code Remote Control</title>');
        }).listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
      `,
          '--',
          ...args
        ],
        options
      )
  }
})

let manager: ProcessManager
let home: string
let service: CodeBuddyWebUiService
let server: Server | undefined
const config = { presetId: 'codebuddy-code', enabled: true, args: [], env: {} }

beforeEach(async () => {
  BaseService.resetInstances()
  manager = new ProcessManager()
  MockApplicationUtils.setService('ProcessManager', manager)
  home = await mkdtemp(path.join(tmpdir(), 'codebuddy-web-'))
  vi.mocked(application.getPath).mockImplementation((key) =>
    key === 'sys.home' ? home : path.join(home, 'ports.json')
  )
  service = new CodeBuddyWebUiService()
})
afterEach(async () => {
  await service.stop()
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
  await manager._doStop()
  MockApplicationUtils.resetServices()
  await rm(home, { recursive: true, force: true })
})

async function externalServer(html: string | Buffer, headers?: Record<string, string>) {
  server = createServer((_req, res) => {
    if (headers) res.writeHead(200, headers)
    res.end(html)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No listening port')
  await writeFile(path.join(home, 'ports.json'), JSON.stringify({ ports: [address.port] }))
  return `http://127.0.0.1:${address.port}/`
}

it.each([
  '<title>WorkBuddy Calendar Dashboard</title>',
  '<svg><title>WorkBuddy Code Remote Control</title></svg>',
  '<template><title>WorkBuddy Code Remote Control</title></template><title>WorkBuddy Calendar Dashboard</title>',
  '<title>WorkBuddy Calendar Dashboard</title><title>WorkBuddy Code Remote Control</title>',
  '<script>const oldTitle = "<title>WorkBuddy Code Remote Control</title>"</script>'
])('does not offer a recorded port without a matching document title: %s', async (html) => {
  await externalServer(html)
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

it('recognizes a document title after the body has started', async () => {
  const url = await externalServer('<body><title>WorkBuddy Code Remote Control</title></body>')
  expect(await service.getStatus()).toEqual({ status: 'running', owned: false, url })
})

it.each([
  'CodeBuddy Code Remote Control',
  'WorkBuddy Code Remote Control',
  'WorkBuddy&nbsp;Code Remote Control',
  'WorkBuddy&#32;Code Remote Control',
  '  WorkBuddy Code Remote Control',
  '\nWorkBuddy Code Remote Control\t '
])('reuses a recorded %s Web UI without stopping the external service', async (title) => {
  const url = await externalServer(`<title>${title}</title>`)
  await expectExternalService(url)
})

const workBuddyTitle = '<title>WorkBuddy\u00a0Code Remote Control</title>'
const windows1252 = 'text/html; charset=windows-1252'
const metaCharset = '<meta charset="windows-1252">'
const metaHttpEquiv = '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'

it.each<[string, BufferEncoding, string, string?]>([
  ['HTTP charset', 'latin1', workBuddyTitle, windows1252],
  ['quoted charset', 'latin1', workBuddyTitle, 'text/html; Charset="windows-1252"'],
  ['meta charset', 'latin1', metaCharset + workBuddyTitle, 'text/html'],
  ['meta without Content-Type', 'latin1', metaCharset + workBuddyTitle],
  ['meta http-equiv', 'latin1', metaHttpEquiv + workBuddyTitle, 'text/html'],
  ['CodeBuddy', 'latin1', '<title>CodeBuddy\u00a0Code Remote Control</title>', windows1252],
  ['undeclared UTF-8', 'utf8', workBuddyTitle],
  ['HTTP over meta', 'utf8', metaCharset + workBuddyTitle, 'text/html; charset=utf-8'],
  ['BOM over HTTP', 'utf8', '\ufeff' + workBuddyTitle, windows1252]
])('reuses a Web UI with a literal NBSP (%s)', async (_, encoding, html, contentType) => {
  const headers = contentType ? { 'Content-Type': contentType } : undefined
  await expectExternalService(await externalServer(Buffer.from(html, encoding), headers))
})

it.each([
  '<template>' + workBuddyTitle + '</template><title>WorkBuddy Calendar Dashboard</title>',
  '<svg>' + workBuddyTitle + '</svg>',
  '<script>const oldTitle = "' + workBuddyTitle + '"</script>',
  '<body>WorkBuddy\u00a0Code Remote Control</body>'
])('rejects a windows-1252 page without a matching document title: %s', async (html) => {
  await externalServer(Buffer.from(html, 'latin1'), { 'Content-Type': windows1252 })
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

async function expectExternalService(url: string) {
  expect(await service.getStatus()).toEqual({ status: 'running', owned: false, url })
  expect(await service.start(config)).toEqual({ status: 'running', owned: false, url })
  await service.stop()
  await manager._doStop()
  expect((await fetch(url)).ok).toBe(true)
}

it('starts an authenticated owned process when a recorded port belongs to another app, then releases it', async () => {
  const externalUrl = await externalServer('<title>Unrelated app</title>')
  const started = await service.start(config)
  expect(started).toMatchObject({ status: 'running', owned: true })
  const url = new URL(started.url!)
  expect(`${url.origin}/`).not.toBe(externalUrl)
  url.pathname = '/auth'
  expect((await fetch(url)).status).toBe(200)
  url.search = ''
  expect((await fetch(url)).status).toBe(401)
  expect(await service.start(config)).toEqual(started)
  await service.stop()
  await expect(fetch(url)).rejects.toThrow()
  expect((await fetch(externalUrl)).ok).toBe(true)
})

it('cancels queued starts when stop is requested', async () => {
  const starts = [service.start(config), service.start(config)]
  const results = Promise.allSettled(starts)
  await service.stop()
  expect(await results).toEqual([
    { status: 'rejected', reason: expect.any(Error) },
    { status: 'rejected', reason: expect.any(Error) }
  ])
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

it('releases an owned CodeBuddy port on manager shutdown even before service stop', async () => {
  const { url } = await service.start(config)
  await manager._doStop()
  await expect(fetch(url!)).rejects.toThrow()
  expect(await service.getStatus()).toMatchObject({ status: 'stopped', owned: false })
})

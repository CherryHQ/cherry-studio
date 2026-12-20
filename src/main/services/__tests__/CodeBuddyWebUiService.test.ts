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
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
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

async function externalServer(body: string | Buffer, contentType: string | null = 'text/html; charset=utf-8') {
  server = createServer((_req, res) => {
    if (contentType !== null) res.setHeader('Content-Type', contentType)
    res.end(body)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No listening port')
  await writeFile(path.join(home, 'ports.json'), JSON.stringify({ ports: [address.port] }))
  return `http://127.0.0.1:${address.port}/`
}

const titleExample = '<title lang="en">WorkBuddy Code Remote Control</title>'

it.each([
  'text/plain',
  'text/plain; charset=utf-8',
  'text/plain; param=text/html',
  'application/json',
  'text/html+skybridge',
  'text/html, text/plain',
  'invalid',
  null
])('does not offer a title example served with Content-Type %s', async (contentType) => {
  await externalServer(titleExample, contentType)
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

it.each(['text/plain', 'text/plain; charset=utf-8'])(
  'starts its own Web UI instead of reusing a %s port',
  async (contentType) => {
    const externalUrl = await externalServer(titleExample, contentType)
    const started = await service.start(config)
    expect(started).toMatchObject({ status: 'running', owned: true })
    expect(new URL(started.url!).origin).not.toBe(new URL(externalUrl).origin)
  }
)

it('recognizes the same title in HTML with a case-insensitive media type', async () => {
  const url = await externalServer(titleExample, 'TEXT/HTML; charset=UTF-8')
  expect(await service.getStatus()).toEqual({ status: 'running', owned: false, url })
})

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
  await expectExternalWebUi(url)
})

const legacyTitle = '<title>WorkBuddy\xA0Code Remote Control</title>'
const windowsHtml = 'text/html; charset=windows-1252'

it.each([
  [windowsHtml, legacyTitle],
  ['text/html; CHARSET="ISO-8859-1"', '<title>CodeBuddy\xA0Code Remote Control</title>'],
  ['text/html', '<meta charset="windows-1252">' + legacyTitle],
  ['text/html', '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">' + legacyTitle]
])('reuses a Web UI with a literal 0xA0 in the title (%s, %s)', async (contentType, html) => {
  const url = await externalServer(Buffer.from(html, 'latin1'), contentType)
  await expectExternalWebUi(url)
})

it.each([
  ['text/html; charset=utf-8', '<meta charset="windows-1252">' + legacyTitle],
  ['text/plain; charset=windows-1252', legacyTitle],
  [windowsHtml, '<template>' + legacyTitle + '</template><title>WorkBuddy Calendar Dashboard</title>'],
  [windowsHtml, '<svg>' + legacyTitle + '</svg>'],
  [windowsHtml, '<script>const oldTitle = "' + legacyTitle + '"</script>'],
  [windowsHtml, '<body>WorkBuddy\xA0Code Remote Control</body>']
])('rejects a literal 0xA0 without a matching HTML document title (%s, %s)', async (contentType, html) => {
  await externalServer(Buffer.from(html, 'latin1'), contentType)
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

const sampleScript = `<script>const sample = '<meta charset="windows-1252">';</script>`
const utf8Meta = '<meta charset="utf-8">'

const xmlDeclaration = '<?xml version="1.0"?>'
const legacyXmlDeclaration = '<?xml version="1.0" encoding="windows-1252"?>'

it.each([
  ['a windows-1252 XML declaration alone', Buffer.from(legacyXmlDeclaration + legacyTitle, 'latin1')],
  ['a BOM-less UTF-16LE XML prefix', Buffer.from(xmlDeclaration + legacyTitle, 'utf16le')],
  ['a script example after an XML declaration', Buffer.from(xmlDeclaration + sampleScript + legacyTitle)],
  ['a script example after malformed XML', Buffer.from('<?xml version="1.0">' + sampleScript + '?>' + legacyTitle)],
  ['a UTF-8 meta overriding the XML encoding', Buffer.from(legacyXmlDeclaration + utf8Meta + legacyTitle)]
] as const)('reuses an HTML Web UI with %s', async (_, body) => {
  const url = await externalServer(body, 'text/html')
  await expectExternalWebUi(url)
})

it.each([
  ['script string', sampleScript + utf8Meta],
  [
    'script pragma',
    `<script>const sample = '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">';</script>` +
      utf8Meta
  ],
  ['long script', `<script>const sample = '<meta charset="windows-1252">${'x'.repeat(1024)}';</script>` + utf8Meta],
  ['script without a real declaration', sampleScript],
  ['style', `<style>p::before { content: '<meta charset="windows-1252">' }</style>` + utf8Meta],
  ['comment', '<!-- <meta charset="windows-1252"> --!>' + utf8Meta],
  ['attribute', `<div data-example='<meta charset="windows-1252">'></div>` + utf8Meta]
])('reuses a UTF-8 Web UI despite a fake charset in a %s', async (_, prefix) => {
  const url = await externalServer(Buffer.from(prefix + legacyTitle), 'text/html')
  await expectExternalWebUi(url)
})

it('respects HTTP UTF-8 despite a script sample and conflicting meta', async () => {
  const url = await externalServer(Buffer.from(sampleScript + '<meta charset="windows-1252">' + legacyTitle))
  await expectExternalWebUi(url)
})

it('respects a real windows-1252 declaration after a fake UTF-8 script sample beyond the old sniff limit', async () => {
  const html = `<script>const sample = '${utf8Meta}${'x'.repeat(1024)}';</script><meta charset="windows-1252">${legacyTitle}`
  const url = await externalServer(Buffer.from(html, 'latin1'), 'text/html')
  await expectExternalWebUi(url)
})

it.each([
  ['first real declaration wins', '<meta charset="windows-1252">' + utf8Meta + legacyTitle],
  ['unrelated title', sampleScript + utf8Meta + '<title>WorkBuddy Calendar Dashboard</title>']
])('rejects a page without a matching decoded title (%s)', async (_, html) => {
  await externalServer(Buffer.from(html), 'text/html')
  expect(await service.getStatus()).toEqual({ status: 'stopped', owned: false, url: undefined })
})

async function expectExternalWebUi(url: string) {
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

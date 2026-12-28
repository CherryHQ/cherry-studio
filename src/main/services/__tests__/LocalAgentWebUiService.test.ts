import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { app, session } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import type * as ProcessRunner from '@main/utils/processRunner'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { LocalAgentWebUiService } from '../LocalAgentWebUiService'
import { ProcessManager } from '../process'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})
vi.mock('@main/ai/runtime/acp/acpLaunch', () => ({
  resolveAcpLaunch: async (config: LocalAgentConfiguration) => ({
    executable: process.execPath,
    env: { ...process.env, ...config.env }
  })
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
        const token = process.env.QWEN_SERVER_TOKEN ?? require('node:crypto').randomUUID();
        const port = Number(args[args.indexOf('--port') + 1]);
        http.createServer((req, res) => {
          res.setHeader('Content-Type', 'text/html');
          const pairing = req.method === 'POST' && req.url === '/api/pair' && !process.env.FAKE_OPENCODE_V1;
          const prefix = process.env.KILO_SERVER_PASSWORD ? 'KILO' : 'OPENCODE';
          if (process.env[prefix + '_SERVER_PASSWORD']) {
            const expected = 'Basic ' + Buffer.from((process.env[prefix + '_SERVER_USERNAME'] || prefix.toLowerCase()) + ':' + process.env[prefix + '_SERVER_PASSWORD']).toString('base64');
            if (req.headers.authorization !== expected) {
              res.statusCode = 401;
              res.setHeader('WWW-Authenticate', 'Basic realm="OpenCode"');
            }
          } else if (req.url.startsWith('/auth')) {
            res.statusCode = req.headers.authorization === 'Bearer ' + token ? 200 : 401;
          }
          if (pairing && res.statusCode === 200) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ code: require('node:crypto').randomUUID() }));
          }
          res.end('<html>Agent Web UI</html>');
        }).listen(port, '127.0.0.1', () => {
          if (args.includes('web')) {
            process.stdout.write('Kimi server: http://127.0.0.1:' + port + '/#token=' + token.slice(0, 8));
            setTimeout(() => process.stdout.write(token.slice(8) + ' (local)\\n'), 20);
          }
        });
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
let service: LocalAgentWebUiService
const config = { enabled: true, args: [], env: {} }
beforeEach(async () => {
  BaseService.resetInstances()
  manager = new ProcessManager()
  MockApplicationUtils.setService('ProcessManager', manager)
  home = await mkdtemp(path.join(tmpdir(), 'agent-web-'))
  vi.mocked(application.getPath).mockReturnValue(home)
  service = new LocalAgentWebUiService()
  vi.mocked(app.on).mockClear()
  await service._doInit()
})
afterEach(async () => {
  await service._doStop()
  await manager._doStop()
  MockApplicationUtils.resetServices()
  await rm(home, { recursive: true, force: true })
})

const event = { preventDefault: vi.fn() }
const guest = { getType: () => 'webview', session: session.fromPartition('persist:webview') }
const auth = { isProxy: false, scheme: 'basic' }

function loginHandler() {
  return (vi.mocked(app.on).mock.calls as unknown as [string, unknown][]).find(([event]) => event === 'login')![1] as (
    event: { preventDefault(): void },
    contents: unknown,
    details: { url: string },
    auth: { isProxy: boolean; scheme: string },
    callback: (username?: string, password?: string) => void
  ) => void
}

function webviewCredentials(url: string) {
  let credentials: { username?: string; password?: string } | undefined
  loginHandler()(event, guest, { url }, auth, (username, password) => (credentials = { username, password }))
  return credentials
}

const basic = (username?: string, password?: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`

it('keeps the OpenCode process and pairing URL private to its owner until archive stops it', async () => {
  const launch = { ...config, presetId: 'opencode' as const }
  const first = await service.start(launch, 'primary')
  await expect(service.openUrl('opencode', 'sibling')).rejects.toThrow()
  await expect(service.start(launch, 'sibling')).rejects.toThrow()
  await service.stopForAgent('sibling')
  expect(await service.openUrl('opencode', 'primary')).toContain('/auth/connect/')
  await service.stopForAgent('primary')
  expect(service.isRunning('opencode')).toBe(false)
  await expect(fetch(first.url!)).rejects.toThrow()
  await expect(service.openUrl('opencode', 'sibling')).rejects.toThrow()
  await service.start(launch, 'sibling')
  await expect(service.openUrl('opencode', 'primary')).rejects.toThrow()
})

it('protects the opencode server with a generated password when the user configured none', async () => {
  const status = await service.start({ ...config, presetId: 'opencode' })
  expect((await fetch(status.url!)).status).toBe(401)

  const credentials = webviewCredentials(status.url!)
  expect(credentials?.username).toBe('opencode')
  expect(credentials?.password).toBeTruthy()
  expect(JSON.stringify(status)).not.toContain(credentials!.password)
  const authorization = basic(credentials?.username, credentials?.password)
  expect((await fetch(status.url!, { headers: { authorization } })).ok).toBe(true)
})

it('protects the kilo server and hands Kilo Console the same credentials through its server URL', async () => {
  const status = await service.start({ ...config, presetId: 'kilo' })
  const url = new URL(status.url!)
  expect(url.pathname).toBe('/console')
  expect((await fetch(`${url.origin}/`)).status).toBe(401)

  const server = new URL(url.searchParams.get('server')!)
  expect(server.origin).toBe(url.origin)
  const credentials = webviewCredentials(status.url!)
  expect(credentials).toEqual({ username: 'kilo', password: decodeURIComponent(server.password) })
  expect(server.username).toBe('kilo')
  const authorization = basic(credentials?.username, credentials?.password)
  expect((await fetch(`${url.origin}/`, { headers: { authorization } })).ok).toBe(true)
})

it('signs OpenCode 2.x pages in with a fresh pairing link on every open', async () => {
  const status = await service.start({ ...config, presetId: 'opencode' })
  const origin = new URL(status.url!).origin
  const first = await service.openUrl('opencode')
  const second = await service.openUrl('opencode')
  expect(first.startsWith(`${origin}/auth/connect/`)).toBe(true)
  expect(second.startsWith(`${origin}/auth/connect/`)).toBe(true)
  expect(second).not.toBe(first)
})

it('opens the status URL for servers without pairing and refuses a stopped server', async () => {
  const opencode = await service.start({ ...config, presetId: 'opencode', env: { FAKE_OPENCODE_V1: '1' } })
  expect(await service.openUrl('opencode')).toBe(opencode.url)
  const kilo = await service.start({ ...config, presetId: 'kilo' })
  expect(await service.openUrl('kilo')).toBe(kilo.url)
  await service.stop('kilo')
  await expect(service.openUrl('kilo')).rejects.toThrow('Web UI is not running')
})

it('opens a password-protected server without exposing credentials in shared status or other guests', async () => {
  const username = 'audit-user'
  const password = 'audit-password'
  const status = await service.start({
    ...config,
    presetId: 'opencode',
    env: { OPENCODE_SERVER_USERNAME: username, OPENCODE_SERVER_PASSWORD: password }
  })
  expect(status.status).toBe('running')
  expect(new URL(status.url!).username).toBe('')
  expect(JSON.stringify(status)).not.toContain(password)
  expect((await fetch(status.url!)).status).toBe(401)

  const login = loginHandler()
  let credentials: [string | undefined, string | undefined] | undefined
  const receive = (username?: string, password?: string) => {
    credentials = [username, password]
  }
  login(event, guest, { url: 'https://unrelated.example/' }, auth, receive)
  login(event, guest, { url: status.url! }, { ...auth, isProxy: true }, receive)
  login(event, { ...guest, session: session.fromPartition('persist:other') }, { url: status.url! }, auth, receive)
  expect(credentials).toBeUndefined()

  login(event, guest, { url: status.url! }, auth, receive)
  expect(credentials).toEqual([username, password])
  const authorization = `Basic ${Buffer.from(`${credentials![0]}:${credentials![1]}`).toString('base64')}`
  expect(await (await fetch(status.url!, { headers: { authorization } })).text()).toContain('Agent Web UI')

  await service.stop('opencode')
  credentials = undefined
  login(event, guest, { url: status.url! }, auth, receive)
  expect(credentials).toBeUndefined()
})

it('keeps agents isolated, reuses running servers and releases only the stopped agent port', async () => {
  const first = await service.start({ ...config, presetId: 'kimi' })
  const second = await service.start({ ...config, presetId: 'opencode' })
  expect(first.status).toBe('running')
  expect(second.url).not.toBe(first.url)
  expect(await service.start({ ...config, presetId: 'kimi' })).toEqual(first)
  await service.stop('kimi')
  await expect(fetch(first.url!)).rejects.toThrow()
  const credentials = webviewCredentials(second.url!)
  const authorization = basic(credentials?.username, credentials?.password)
  expect((await fetch(second.url!, { headers: { authorization } })).ok).toBe(true)
})

it.each(['qwen', 'kimi'])('passes %s authentication to the page via its URL fragment', async (presetId) => {
  const status = await service.start({ ...config, presetId })
  const url = new URL(status.url!)
  const token = new URLSearchParams(url.hash.slice(1)).get('token')
  expect(token).toBeTruthy()
  expect((await fetch(`${url.origin}/auth`)).status).toBe(401)
  expect((await fetch(`${url.origin}/auth`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
})

it('cancels in-flight and queued starts before stop resolves', async () => {
  const start = service.start({ ...config, presetId: 'kimi' })
  const queued = service.start({ ...config, presetId: 'kimi' })
  const results = Promise.allSettled([start, queued])
  await service.stop('kimi')
  expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect((await service.start({ ...config, presetId: 'kimi' })).status).toBe('running')
})

it('starts servers again after a lifecycle restart', async () => {
  await service._doStop()
  await service._doInit()
  expect((await service.start({ ...config, presetId: 'kimi' })).status).toBe('running')
})

it('rejects a preset without a supported Web UI', async () => {
  await expect(service.start({ ...config, presetId: 'claude' })).rejects.toThrow('Unsupported Web UI agent')
})

it('retires all remaining Web UI ports and credentials on manager shutdown', async () => {
  const [kimi, opencode] = await Promise.all(
    ['kimi', 'opencode'].map((presetId) => service.start({ ...config, presetId }))
  )
  await manager._doStop()
  await expect(fetch(kimi.url!)).rejects.toThrow()
  await expect(fetch(opencode.url!)).rejects.toThrow()
  expect(webviewCredentials(opencode.url!)).toBeUndefined()
  await expect(service.openUrl('kimi')).rejects.toThrow('Web UI is not running')
})

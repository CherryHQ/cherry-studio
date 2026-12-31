import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest'

import { hostSdkVersion } from '@cherrystudio/agent-plugin-format/extension'
import { parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'
import {
  invokePluginRpc,
  isDefinedServerPlugin,
  type ServerPluginContext,
  resolveRouterProcedure
} from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'

import { pluginServerFixture } from '../../../tests/helpers/pluginServer'
import type { ReviewSummaryProps } from '../src/reviewSummary'
import { createMockVcs } from '../src/server/__tests__/mockVcs'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFile: vi.fn()
}))

async function load() {
  const manifest = JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))
  const path = join(output, manifest.extensions['com.cherryai.studio'].native.server)
  const entry = (await import(/* @vite-ignore */ path)).default
  expect(entry).toMatchObject({ id: manifest.name, version: manifest.version })
  return entry
}

let output: string
beforeAll(() => {
  // Build inside the workspace so the entry resolves the same host SDK as the test.
  output = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  execFileSync(process.execPath, ['--run', 'build'], {
    cwd: 'plugins/github',
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
  })
}, 60000)

afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

it('ships one server, its summary Worker and one isolated GitHub page from the checked-in manifest', async () => {
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version, extensions } = JSON.parse(manifest.toString())
  const root = join(output, 'com.cherryai.studio')
  expect(Object.keys(extensions['com.cherryai.studio'].native)).toEqual(['server'])
  expect(extensions['com.cherryai.studio'].hostAccess.toSorted()).toEqual([
    'agent.context.provide',
    'agent.conversation.embed',
    'agent.list',
    'agent.sessions.archive',
    'agent.sessions.create',
    'agent.sessions.get',
    'agent.turns.submit',
    'ui.worker',
    'workspace.list',
    'workspace.register'
  ])
  expect(readdirSync(root).sort()).toEqual(['apps', 'assets', 'server', 'workers'])
  const artwork = readdirSync(join(root, 'assets')).sort()
  expect(artwork).toEqual(['icon.svg', 'issues.svg', 'pr-review.svg'])
  expect(new Set(artwork.map((file) => readFileSync(join(root, 'assets', file), 'utf8'))).size).toBe(3)
  const server = readFileSync(join(root, 'server/index.mjs'), 'utf8')
  expect(server).not.toContain('builtin.github')
  expect(server).not.toMatch(/@tanstack\/query-core|class QueryClient|class QueryObserver/)
  expect(server).toContain(name)
  expect(server).toContain(version)
  expect(server).toContain('vcs.repository')
  expect(server).toContain('@cherrystudio/plugin-sdk/server')
  expect(server).toContain('@modelcontextprotocol/server')
  expect(server).not.toMatch(/@cherrystudio\/(plugin-vcs|plugin-sdk\/ui|ui)|from ['"]react/)
  const registerSurfaces = vi.fn()
  const registerMcpServer = vi.fn()
  await (
    await load()
  ).setup({
    ...pluginServerFixture(),
    system: {},
    paths: {},
    storage: {},
    registerRpcRouter: vi.fn(),
    registerSurfaces,
    registerMcpServer,
    hooks: { tap: vi.fn() }
  })
  expect(registerMcpServer).toHaveBeenCalledExactlyOnceWith('review', expect.any(Function))
  expect(extensions['com.cherryai.studio'].contributes?.mcpServers).toBeUndefined()
  expect(registerSurfaces).toHaveBeenCalledOnce()
  const { declaration } = registerSurfaces.mock.calls[0][0]
  expect(extensions['com.cherryai.studio'].$schema).toContain('/schema-v1.4.0/')
  expect(extensions['com.cherryai.studio'].engines.sdk).toBe('^1.2.0')
  expect(parseOfficialManifest(manifest, { sdk: hostSdkVersion, cherry: '2.2.12' }).version).toBe(version)
  expect(() => parseOfficialManifest(manifest, { sdk: '1.1.0', cherry: '2.2.12' })).toThrow(/Incompatible engine/)
  expect(extensions['com.cherryai.studio'].workers.protocol).toBe(2)
  const reviewView = extensions['com.cherryai.studio'].workers.views.find(
    (view: { id: string }) => view.id === 'pr-review-list'
  )
  expect(reviewView).toBeDefined()
  expect(declaration.summary.id).toBe('github-pr-summary')
  expect(declaration.summary.viewId).toBe(reviewView.id)
  expect(declaration).toMatchObject({
    launchpad: [
      { id: 'pr-review', route: 'inbox', artwork: 'pr-review.svg' },
      { id: 'issues', route: 'issues', artwork: 'issues.svg' }
    ],
    header: { id: 'github-header-actions' },
    badge: { id: 'pr-status', defaultVisible: false },
    workspace: { id: 'github-repo' },
    panel: { id: 'github-pr', requiresWorkspace: true }
  })
  const locales = 'plugins/github/src/locales'
  const sources = readdirSync(locales).filter((file) => file.endsWith('.json'))
  expect(Object.keys(declaration.i18n)).toHaveLength(sources.length)
  for (const file of sources) {
    const resolved = declaration.i18n[file.slice(0, -5)]
    expect(resolved[declaration.header.labelKey]).toBeTruthy()
    expect(resolved[declaration.settings.descriptionKey]).toBeTruthy()
    expect(resolved['setup.install_hint']).toBeTruthy()
    expect(resolved['header.quick.create_pr']).toBeTruthy()
    expect(resolved['pr.checks.state.failure']).toBeTruthy()
    expect(resolved['details.pr.show_all']).toBeTruthy()
    expect(resolved['details.pr.show_less']).toBeTruthy()
    expect(resolved['pr.state.closed']).toBeTruthy()
    expect(resolved).toEqual(JSON.parse(readFileSync(join(locales, file), 'utf8')))
  }
})

it('scopes the packaged review tool to one repository and credential per call without opening a page', async () => {
  const plugin = await load()
  const registerMcpServer = vi.fn()
  const remote = (name: string, host = 'github.com') => ({ name: 'origin', url: `https://${host}/trial/${name}.git` })
  const remotes = new Map([
    ['/one', [remote('widgets'), { name: 'mirror', url: 'git@github.com:TRIAL/widgets.git' }]],
    ['/two', [remote('tools', 'trial.ghe.com')]],
    ['/ambiguous', [remote('widgets'), { ...remote('fork'), name: 'upstream' }]]
  ])
  const vcs = { id: 'cherry.git', detectRepository: async (path: string) => ({ remotes: remotes.get(path) ?? [] }) }
  const host = pluginServerFixture()
  await plugin.setup({
    ...host,
    system: { findExecutable: async () => 'fixture-gh', shellEnv: async () => ({}) },
    paths: {},
    storage: { kv: { list: async () => [{ key: 'settings.github.host', record: { value: 'trial.ghe.com' } }] } },
    getProviders: () => [vcs],
    registerRpcRouter: vi.fn(),
    registerSurfaces: vi.fn(),
    registerMcpServer,
    hooks: { tap: vi.fn() }
  })
  const factory: Parameters<ServerPluginContext['registerMcpServer']>[1] = registerMcpServer.mock.calls[0][1]
  const connect = async (...paths: string[]) => {
    const [transport, wire] = InMemoryTransport.createLinkedPair()
    const server = serveStdio(factory, { transport: wire, legacy: 'reject' })
    const client = new Client(
      { name: 'review-test', version: '1' },
      {
        capabilities: { roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        inputRequired: { autoFulfill: true }
      }
    )
    client.setRequestHandler('roots/list', async () => ({
      roots: paths.map((path) => ({ uri: pathToFileURL(path).href }))
    }))
    onTestFinished(async () => {
      await client.close()
      await server.close()
    })
    await client.connect(transport)
    return client
  }
  const [one, two] = await Promise.all([connect('/one'), connect('/two')])
  const call = (client: Client, signal?: AbortSignal, args: Record<string, unknown> = { number: 42 }) =>
    client.callTool({ name: 'get_pull_request', arguments: args }, { signal })
  const { tools } = await one.listTools()
  expect(tools.map((tool) => tool.name)).toEqual(['get_pull_request'])
  expect(tools[0].inputSchema).toMatchObject({ required: ['number'], additionalProperties: false })
  for (const args of [{ number: 0 }, { number: 1.5 }, { number: 2 ** 31 }, { number: 42, workspacePath: '/two' }]) {
    await expect(call(one, undefined, args)).resolves.toMatchObject({ isError: true })
  }
  for (const roots of [[], ['/one', '/two'], ['/ambiguous'], ['/missing']]) {
    await expect(call(await connect(...roots))).resolves.toMatchObject({ isError: true })
  }
  expect(execFile).not.toHaveBeenCalled()

  let token = 'first'
  let viewer = 'alice'
  const pending = new Map<string, () => void>()
  vi.mocked(execFile).mockImplementation((_file, args, options: any, done: any) => {
    const host = options.env.GH_HOST
    if (args[0] === '--version') done(null, 'gh version 2.80.0', '')
    else if (args[0] === 'auth' && args[1] === 'status') done(null, `Logged in to ${host} account alice`, '')
    else if (args[0] === 'auth' && args[1] === 'token') done(null, token, '')
    else {
      const name = args.find((arg) => arg.startsWith('name='))?.slice(5)
      if (!name) throw new Error('Missing repository name')
      expect(args).toEqual(expect.arrayContaining(['api', 'graphql', 'owner=trial', 'number=42']))
      expect(host).toBe(name === 'tools' ? 'trial.ghe.com' : 'github.com')
      expect(options.env.GH_TOKEN).toBe(token)
      expect(options.env.GH_ENTERPRISE_TOKEN).toBe(token)
      const repository = {
        nameWithOwner: `trial/${name}`,
        pullRequest: { number: 42, title: name, state: 'OPEN', body: 'private' }
      }
      pending.set(name, () => done(null, JSON.stringify({ data: { viewer: { login: viewer }, repository } }), ''))
      options.signal.addEventListener('abort', () => done(new DOMException('Cancelled', 'AbortError')), { once: true })
    }
    return {} as ReturnType<typeof execFile>
  })
  const first = call(one)
  const second = call(two)
  await vi.waitFor(() => expect(pending.size).toBe(2))
  pending.get('tools')!()
  pending.get('widgets')!()
  const [a, b] = await Promise.all([first, second])
  if (a.content[0].type !== 'text' || b.content[0].type !== 'text') throw new Error('Missing review result')
  expect(JSON.parse(a.content[0].text)).toEqual({ number: 42, title: 'widgets', state: 'OPEN' })
  expect(JSON.parse(b.content[0].text)).toEqual({ number: 42, title: 'tools', state: 'OPEN' })

  pending.clear()
  await expect(call(one)).resolves.toEqual(a)
  expect(pending.size).toBe(0)
  remotes.set('/one', [remote('widgets'), { ...remote('fork'), name: 'fork' }])
  await expect(call(one)).resolves.toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('Cannot verify') }]
  })
  remotes.set('/one', [remote('widgets')])
  await expect(call(one, AbortSignal.abort())).rejects.toThrow()
  host.clearCache()
  const abort = new AbortController()
  const cancelled = call(one, abort.signal)
  const other = call(two)
  await vi.waitFor(() => expect(pending.size).toBe(2))
  abort.abort()
  pending.get('tools')!()
  await expect(cancelled).rejects.toThrow()
  await expect(other).resolves.toEqual(b)
  for (const change of ['login', 'viewer', 'repository']) {
    host.clearCache()
    pending.clear()
    const stale = call(one)
    await vi.waitFor(() => expect(pending.has('widgets')).toBe(true))
    if (change === 'login') token = 'new-login'
    if (change === 'viewer') viewer = 'bob'
    if (change === 'repository') remotes.set('/one', [remote('other')])
    pending.get('widgets')!()
    await expect(stale).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('Cannot verify') }]
    })
    viewer = 'alice'
  }
})

it('runs the packaged React filter in independent Workers and rejects retired handlers', async ({ onTestFinished }) => {
  const manifest = JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))
  const { workers } = manifest.extensions['com.cherryai.studio']
  const reviewView = workers.views.find((view: { id: string; entry: string }) => view.id === 'pr-review-list')
  expect(reviewView).toBeDefined()
  const entry = pathToFileURL(join(output, reviewView.entry))
  // Supply the two Web Worker endpoints to the unmodified production bundle.
  function mount(mountId: string) {
    const bridge = `
      import {parentPort} from 'node:worker_threads'
      globalThis.postMessage = message => parentPort.postMessage(message)
      await import(${JSON.stringify(entry.href)})
      parentPort.on('message', data => globalThis.onmessage({data}))
    `
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(bridge)))
    onTestFinished(async () => {
      await worker.terminate()
    })
    return async (...messages: object[]) => {
      const result = once(worker, 'message')
      for (const message of messages) worker.postMessage({ mountId, ...message })
      const [data] = await result
      const frame = JSON.parse(data)
      expect(frame.mountId).toBe(mountId)
      return {
        click: { kind: 'click', revision: frame.revision, frame: frame.frame, eventId: frame.events[0]?.eventId },
        labels: frame.elements
          .filter((node: { type: string }) => node.type === 'Button')
          .map((node: { props: { label: string } }) => node.props.label)
      }
    }
  }
  const item = (n: number, failed: boolean) => ({ id: 'review-' + n, openRef: 'open-' + n, label: '#' + n, failed })
  const render = (revision: number, ...items: ReviewSummaryProps['items']) => ({
    kind: 'render',
    revision,
    props: {
      items,
      showAll: 'All',
      showFailed: 'Failed',
      resetFilter: 'Reset',
      showLess: 'Less',
      empty: 'None'
    } satisfies ReviewSummaryProps
  })
  const a = mount('first')
  const b = mount('second')
  const start = render(1, item(42, true), item(7, false))
  const first = await a(start)
  expect(first.labels).toEqual(['Failed', '#42', '#7'])
  expect((await a(first.click)).labels).toEqual(['Reset', '#42'])
  expect((await b(start)).labels).toEqual(first.labels)
  const next = render(2, item(7, false), item(17, true))
  const filtered = await a(first.click, next)
  expect(filtered.labels).toEqual(['Reset', '#17'])
  const unfiltered = await b(next)
  expect(unfiltered.labels).toEqual(['Failed', '#7', '#17'])
  expect((await a(first.click, filtered.click)).labels).toEqual(['Failed', '#7', '#17'])
  const single = render(3, item(7, false))
  expect((await a(single)).labels).toEqual(['#7'])
  expect((await b(unfiltered.click)).labels).toEqual(['Reset', '#17'])
  expect((await b(single)).labels).toEqual(['#7'])
}, 60000)

it('preserves GitHub actions and Agent context preferences in the built server', async () => {
  const server = await load()
  expect(isDefinedServerPlugin(server)).toBe(true)
  const registerRpcRouter = vi.fn()
  const getProviders = vi.fn((): unknown[] => [])
  const tap = vi.fn()
  let inject = true
  const host = pluginServerFixture()
  await server.setup({
    ...host,
    system: { findExecutable: async () => 'fixture-gh', shellEnv: async () => ({}) },
    paths: { data: output, userAssets: output },
    getProviders,
    registerRpcRouter,
    registerSurfaces: vi.fn(),
    registerMcpServer: vi.fn(),
    hooks: { tap },
    storage: { kv: { list: async () => [{ key: 'settings.agent.injectContext', record: { value: inject } }] } }
  })
  expect(resolveRouterProcedure(registerRpcRouter.mock.calls[0][0], ['pr', 'merge'])).toBeDefined()
  const result = await invokePluginRpc(
    registerRpcRouter.mock.calls[0][0],
    ['action', 'pull'],
    { workspacePath: output },
    { pluginId: server.id, generation: 1, signal: new AbortController().signal }
  )
  expect(getProviders).toHaveBeenCalledWith(expect.objectContaining({ id: 'vcs.repository' }))
  expect(result).toMatchObject({ ok: false, error: { code: 'VCS_UNAVAILABLE' } })
  const [hook, provide] = tap.mock.calls[0]
  expect(hook).toBe(agentContextProviderHook)
  getProviders.mockReturnValue([createMockVcs().provider])
  let loads = 0
  vi.mocked(execFile).mockImplementation((_file, args, _options, done: any) => {
    if (args[0] === '--version') done(null, 'gh version 2.80.0', '')
    else if (args[0] === 'auth') done(null, 'Logged in to github.com account alice', '')
    else {
      loads++
      const pr = {
        number: 42,
        title: 'Archive test',
        state: 'OPEN',
        url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
        headRefName: 'feat/test-pr',
        baseRefName: 'main',
        headRepositoryOwner: { login: 'CherryHQ' }
      }
      done(null, JSON.stringify({ data: { repository: { pullRequests: { nodes: [pr] } } } }), '')
    }
    return {} as ReturnType<typeof execFile>
  })
  const context = () => provide({ workspacePath: output }, { signal: new AbortController().signal })
  expect(await context()).toMatchObject({ id: 'github.pr', content: expect.stringContaining('#42') })
  expect(await context()).toMatchObject({ id: 'github.pr' })
  expect(loads).toBe(1)
  inject = false
  expect(await context()).toBeNull()
})

it('restores a validated review only for the account that selected it in the session', async () => {
  const server = await load()
  const registerSurfaces = vi.fn()
  const target = { host: 'tenant.ghe.com', owner: 'CherryHQ', repo: 'studio', number: 42 }
  const account = 'tenant.ghe.com::alice'
  const host = pluginServerFixture()
  const set = vi.fn()
  const get = vi.fn(async () => ({ value: set.mock.calls[0][4] }))
  await server.setup({
    ...host,
    system: { findExecutable: async () => 'fixture-gh', shellEnv: async () => ({}) },
    paths: {},
    storage: {
      kv: { list: async () => [{ key: 'settings.github.host', record: { value: target.host } }] },
      entity: { get, set }
    },
    registerRpcRouter: vi.fn(),
    registerSurfaces,
    registerMcpServer: vi.fn(),
    hooks: { tap: vi.fn() }
  })
  const { rememberSelection, read } = registerSurfaces.mock.calls[0][0]
  let username = 'alice'
  let detailLoads = 0
  vi.mocked(execFile).mockImplementation((_file, args, _options, done: any) => {
    if (args[0] === '--version') done(null, 'gh version 2.80.0', '')
    else if (args[0] === 'auth')
      done(null, args[1] === 'token' ? username : 'Logged in to ' + target.host + ' account ' + username, '')
    else {
      detailLoads++
      const data = {
        viewer: { login: username },
        repository: { pullRequest: { number: 42, title: 'Saved review', state: 'OPEN' } }
      }
      done(null, JSON.stringify({ data }), '')
    }
    return {} as ReturnType<typeof execFile>
  })
  const action = { route: 'detail', target: { ...target, account } }
  const signal = new AbortController().signal
  await rememberSelection('s', action, signal)
  expect(set).toHaveBeenCalledExactlyOnceWith('session', 's', 'review', 'last', {
    account,
    target
  })
  const scope = { sessionId: 's', workspaceId: 'w', workspacePath: null, environmentId: null, locale: 'en-us' }
  const snapshot = await read(scope, signal)
  expect(snapshot.actions).toMatchObject([action])
  expect(snapshot.viewProps.summary.items).toMatchObject([
    { label: expect.stringContaining('Saved review'), openRef: snapshot.actions[0].ref }
  ])
  expect(get).toHaveBeenCalledWith('session', 's', 'review', 'last')
  username = 'bob'
  await registerSurfaces.mock.calls[0][0].identity(signal)
  expect((await read(scope, signal)).actions).toEqual([])
  expect(detailLoads).toBe(1)
  await expect(
    rememberSelection('s', { route: 'detail', target: { ...target, account, number: -1 } }, signal)
  ).rejects.toThrow()
  await expect(rememberSelection('s', action, AbortSignal.abort())).rejects.toThrow()
  await expect(rememberSelection('s', { route: 'detail', target }, signal)).rejects.toThrow()
  await expect(
    rememberSelection('s', { route: 'detail', target: { ...target, account: 'github.com::alice' } }, signal)
  ).rejects.toThrow()
  expect(set).toHaveBeenCalledOnce()
})

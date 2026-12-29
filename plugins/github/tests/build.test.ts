import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import {
  createPluginCache,
  invokePluginRpc,
  isDefinedServerPlugin,
  resolveRouterProcedure
} from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'

import type { ReviewSummaryProps } from '../src/reviewSummary'

async function load(dir = output) {
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))
  const path = join(dir, manifest.extensions['com.cherryai.studio'].native.server)
  const entry = (await import(/* @vite-ignore */ path)).default
  expect(entry).toMatchObject({ id: manifest.name, version: manifest.version })
  return entry
}

function build(cwd: string, dir: string) {
  execFileSync(process.execPath, ['--run', 'build'], {
    cwd,
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: dir, NODE_ENV: 'production' }
  })
}

let output: string
beforeAll(() => {
  // Build inside the workspace so the entry resolves the same host SDK as the test.
  output = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  build('plugins/github', output)
}, 60000)

afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

it('ships one server, its summary Worker and isolated GitHub pages from the checked-in manifest', async () => {
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version, extensions } = JSON.parse(manifest.toString())
  const root = join(output, 'com.cherryai.studio')
  expect(Object.keys(extensions['com.cherryai.studio'].native)).toEqual(['server'])
  expect(extensions['com.cherryai.studio'].hostAccess).toEqual(['agent.context.provide', 'ui.worker'])
  expect(readdirSync(root).sort()).toEqual(['apps', 'assets', 'server', 'workers'])
  const artwork = readdirSync(join(root, 'assets')).sort()
  expect(artwork).toEqual(['icon.svg', 'issues.svg', 'pr-review.svg'])
  expect(new Set(artwork.map((file) => readFileSync(join(root, 'assets', file), 'utf8'))).size).toBe(3)
  const server = readFileSync(join(root, 'server/index.mjs'), 'utf8')
  expect(server).not.toContain('builtin.github')
  expect(server).toContain(name)
  expect(server).toContain(version)
  expect(server).toContain('vcs.repository')
  expect(server).toContain('@cherrystudio/plugin-sdk/server')
  expect(server).not.toMatch(/@cherrystudio\/(plugin-vcs|plugin-sdk\/ui|ui)|from ['"]react/)
  const registerSurfaces = vi.fn()
  await (
    await load()
  ).setup({ system: {}, paths: {}, storage: {}, registerRpcRouter: vi.fn(), registerSurfaces, hooks: { tap: vi.fn() } })
  expect(registerSurfaces).toHaveBeenCalledOnce()
  const { declaration } = registerSurfaces.mock.calls[0][0]
  expect(declaration.summary.id).toBe(extensions['com.cherryai.studio'].workers.summary.id)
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
  expect(declaration.routes.map(({ id }: { id: string }) => id)).toEqual(['detail', 'inbox', 'issues', 'create'])
  for (const { id } of declaration.routes) {
    const page = readFileSync(join(root, 'apps', id + '.html'), 'utf8')
    expect(page).toContain('/model')
    expect(page).not.toMatch(/<script[^>]+src=|@cherrystudio|window\.api/)
  }
  const locales = 'plugins/github/src/locales'
  const sources = readdirSync(locales).filter((file) => file.endsWith('.json'))
  expect(Object.keys(declaration.i18n)).toHaveLength(sources.length)
  for (const file of sources) {
    const resolved = declaration.i18n[file.slice(0, -5)]
    expect(resolved[declaration.header.labelKey]).toBeTruthy()
    expect(resolved[declaration.settings.descriptionKey]).toBeTruthy()
    expect(resolved['setup.install_hint']).toBeTruthy()
    expect(resolved['header.quick.create_pr']).toBeTruthy()
    expect(resolved['header.quick.view_pr']).toBeTruthy()
    expect(resolved['details.pr.show_all']).toBeTruthy()
    expect(resolved['details.pr.show_less']).toBeTruthy()
    expect(resolved['pr.state.closed']).toBeTruthy()
    expect(JSON.parse(readFileSync(join(locales, file), 'utf8'))).toMatchObject(resolved)
  }
})

it('ships a new route without granting a placement and uses the manifest Worker ID', async ({ onTestFinished }) => {
  const fixture = mkdtempSync(join(process.cwd(), 'plugins/github/.plugin-test-'))
  onTestFinished(() => rmSync(fixture, { recursive: true, force: true }))
  for (const path of ['package.json', 'build.mjs', 'vite.config.ts', 'src']) {
    cpSync(join('plugins/github', path), join(fixture, path), { recursive: true })
  }
  const manifest = JSON.parse(readFileSync('plugins/github/plugin.json', 'utf8'))
  manifest.extensions['com.cherryai.studio'].workers.summary.id = 'review-fixture'
  writeFileSync(join(fixture, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(fixture, 'src/routes.json'), JSON.stringify(['detail', 'inbox', 'issues', 'create', 'extra-page']))
  const dir = join(fixture, 'dist')
  build(fixture, dir)
  const registerSurfaces = vi.fn()
  await (
    await load(dir)
  ).setup({ system: {}, paths: {}, storage: {}, registerRpcRouter: vi.fn(), registerSurfaces, hooks: { tap: vi.fn() } })
  const { declaration } = registerSurfaces.mock.calls[0][0]
  expect(declaration.summary.id).toBe('review-fixture')
  expect(declaration.routes).toContainEqual({ id: 'extra-page' })
  expect(readdirSync(join(dir, 'com.cherryai.studio/apps')).sort()).toEqual(
    declaration.routes.map(({ id }: { id: string }) => id + '.html').sort()
  )
  expect(declaration.launchpad.map(({ route }: { route: string }) => route)).toEqual(['inbox', 'issues'])
}, 60000)

it('runs the packaged React filter in independent Workers and rejects retired handlers', async ({ onTestFinished }) => {
  const manifest = JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))
  const { workers } = manifest.extensions['com.cherryai.studio']
  const entry = pathToFileURL(join(output, workers.summary.entry))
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
        click: { kind: 'click', revision: frame.revision, frame: frame.frame, eventId: frame.events[0].eventId },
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
  expect((await b(next)).labels).toEqual(['Failed', '#7', '#17'])
  expect((await a(first.click, filtered.click)).labels).toEqual(['Failed', '#7', '#17'])
}, 60000)

it('preserves GitHub actions and Agent context preferences in the built server', async () => {
  const server = await load()
  expect(isDefinedServerPlugin(server)).toBe(true)
  const registerRpcRouter = vi.fn()
  const getProviders = vi.fn(() => [])
  const tap = vi.fn()
  let inject = true
  const status = {
    isGitHubRepo: true,
    pr: { state: 'OPEN', number: 42, title: 'Archive test', headRefName: 'feature', baseRefName: 'main' }
  }
  const cache = createPluginCache({ memoryCache: new Map() })
  await server.setup({
    system: {},
    paths: { data: output, userAssets: output },
    getProviders,
    registerRpcRouter,
    registerSurfaces: vi.fn(),
    hooks: { tap },
    cache,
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
  cache.namespace('workspace').set([output, '', 'github.com', ''].join('\0'), status)
  const context = () => provide({ workspacePath: output }, { signal: new AbortController().signal })
  expect(await context()).toMatchObject({ id: 'github.pr', content: expect.stringContaining('#42') })
  inject = false
  expect(await context()).toBeNull()
})

it('restores a validated review only for the account that selected it in the session', async () => {
  const server = await load()
  const registerSurfaces = vi.fn()
  const target = { host: 'tenant.ghe.com', owner: 'CherryHQ', repo: 'studio', number: 42 }
  const account = 'tenant.ghe.com::alice'
  const cache = createPluginCache({ memoryCache: new Map() })
  const set = vi.fn()
  const get = vi.fn(async () => ({ value: set.mock.calls[0][4] }))
  await server.setup({
    system: {},
    paths: {},
    storage: {
      kv: { list: async () => [{ key: 'settings.github.host', record: { value: target.host } }] },
      entity: { get, set }
    },
    cache,
    registerRpcRouter: vi.fn(),
    registerSurfaces,
    hooks: { tap: vi.fn() }
  })
  const { rememberSelection, read } = registerSurfaces.mock.calls[0][0]
  const signIn = (username: string) =>
    cache
      .namespace('auth')
      .set(target.host + '\0', { host: target.host, installed: true, authenticated: true, username })
  signIn('alice')
  const details = cache.namespace('prDetail')
  details.set(`${target.host}:${target.owner}/${target.repo}#${target.number}`, {
    ...target,
    viewerLogin: 'alice',
    title: 'Saved review',
    checks: []
  })
  const readDetail = vi.spyOn(details, 'read')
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
  signIn('bob')
  expect((await read(scope, signal)).actions).toEqual([])
  expect(readDetail).toHaveBeenCalledOnce()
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

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import {
  createPluginCache,
  invokePluginRpc,
  isDefinedServerPlugin,
  resolveRouterProcedure
} from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
async function load() {
  const manifest = JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))
  const path = join(output, manifest.extensions['com.cherryai.studio'].native.server)
  const entry = (await import(/* @vite-ignore */ path)).default
  expect(entry).toMatchObject({ id: manifest.name, version: manifest.version })
  return entry
}

let output: string
beforeAll(() => {
  // Build once inside the workspace so the entry resolves the same host SDK as the test.
  output = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  execFileSync(process.execPath, ['--run', 'build'], {
    cwd: 'plugins/github',
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
  })
}, 60000)

afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

it('ships one server and only isolated HTML for the GitHub pages', async () => {
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version, extensions } = JSON.parse(manifest.toString())
  const root = join(output, 'com.cherryai.studio')
  expect(Object.keys(extensions['com.cherryai.studio'].native)).toEqual(['server'])
  expect(extensions['com.cherryai.studio'].hostAccess).toEqual(['agent.context.provide'])
  expect(readdirSync(root).sort()).toEqual(['apps', 'server'])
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
    expect(resolved[declaration.header.label]).toBeTruthy()
    expect(resolved['header.quick.create_pr']).toBeTruthy()
    expect(resolved['header.quick.view_pr']).toBeTruthy()
    expect(resolved['details.pr.show_all']).toBeTruthy()
    expect(resolved['details.pr.show_less']).toBeTruthy()
    expect(resolved['pr.state.closed']).toBeTruthy()
    expect(JSON.parse(readFileSync(join(locales, file), 'utf8'))).toMatchObject(resolved)
  }
})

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
  expect((await read(scope, signal)).actions).toMatchObject([action])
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

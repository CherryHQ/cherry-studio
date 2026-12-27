// @vitest-environment jsdom
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { invokePluginRpc, isDefinedServerPlugin, resolveRouterProcedure } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { appLaunchpadPageSlot, isDefinedUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import {
  agentRightPanelSlot,
  agentSessionDetailsSlot,
  agentSessionHeaderSlot,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceSourceSlot
} from '@cherrystudio/plugin-sdk/ui/agent'

async function load(side: 'server' | 'ui') {
  const manifest = JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))
  const path = join(output, manifest.extensions['com.cherryai.studio'].native[side])
  const entry = (await import(/* @vite-ignore */ path)).default
  expect(entry).toMatchObject({ id: manifest.name, version: manifest.version })
  return entry
}

let output: string
beforeAll(() => {
  // Build once inside the workspace so both entries resolve the same host SDK as the test.
  output = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  execFileSync(process.execPath, ['--run', 'build'], {
    cwd: 'plugins/github',
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
  })
}, 60000)

afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

it('builds the reviewed GitHub sources with local utilities and external host dependencies', () => {
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version } = JSON.parse(manifest.toString())
  const read = (file: string) => readFileSync(join(output, 'com.cherryai.studio', file), 'utf8')
  const ui = read('ui/index.mjs')
  const server = read('server/index.mjs')
  for (const code of [server, ui]) {
    expect(code).not.toContain('builtin.github')
    expect(code).toContain(name)
    expect(code).toContain(version)
    expect(code).not.toContain('@cherrystudio/plugin-vcs/contract')
  }
  expect(server).toContain('vcs.repository')
  expect(server).toContain('@cherrystudio/plugin-sdk/server')
  expect(ui).toContain('@cherrystudio/plugin-sdk/ui')
  expect(ui).toContain('@cherrystudio/ui')
  expect(ui).not.toContain('node:')
  const css = read('ui/styles.css')
  expect(css).toContain(`@scope ([data-cherry-plugin="${name}"])`)
  expect(css).toContain('max-width: 130px')
  expect(css).toContain('.bg-warning-subtle')
  for (const utility of ['animate-in', 'fade-in-0', 'slide-in-from-right-4', 'slide-in-from-top-1', 'zoom-in-50']) {
    expect(css).toContain(`.motion-safe\\:${utility}`)
  }
  expect(css).toContain('@property --cherry_github__tw-enter-opacity')
  expect(css).toContain('var(--cherry_github__tw-enter-opacity, 1)')
  for (const animation of ['enter', 'spin', 'pulse']) {
    expect(css).toContain('@keyframes cherry_github__' + animation)
    expect(css).toMatch(new RegExp('animation: .*cherry_github__' + animation))
  }
  expect(css).not.toContain('box-sizing: border-box')
})

it('preserves GitHub actions and Agent context preferences in the built server', async () => {
  const server = await load('server')
  expect(isDefinedServerPlugin(server)).toBe(true)
  const registerRpcRouter = vi.fn()
  const getProviders = vi.fn(() => [])
  const tap = vi.fn()
  let inject = true
  const status = {
    isGitHubRepo: true,
    pr: { state: 'OPEN', number: 42, title: 'Archive test', headRefName: 'feature', baseRefName: 'main' }
  }
  const memoryCache = { get: (key: string) => (key.startsWith('workspace:') ? status : undefined), set: vi.fn() }
  await server.setup({
    system: {},
    paths: { data: output, userAssets: output },
    getProviders,
    registerRpcRouter,
    hooks: { tap },
    memoryCache,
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
  const context = () => provide({ workspacePath: output }, { signal: new AbortController().signal })
  expect(await context()).toMatchObject({ id: 'github.pr', content: expect.stringContaining('#42') })
  inject = false
  expect(await context()).toBeNull()
})

it('preserves GitHub slots, icons and translations in the built UI', async () => {
  const ui = await load('ui')
  expect(isDefinedUiPlugin(ui)).toBe(true)
  const register = vi.fn()
  const onDispose = vi.fn()
  const onCacheCleared = vi.fn()
  await ui.setup({ slots: { register }, onDispose, onCacheCleared })
  const slots = new Map(register.mock.calls.map(([token, item]) => [item.id, { token, item }]))
  expect(slots.get('pr-status')?.token).toBe(agentSessionSidebarBadgeSlot)
  expect(slots.get('github-repo')?.token).toBe(agentWorkspaceSourceSlot)
  expect(slots.get('pr-review')?.token).toBe(appLaunchpadPageSlot)
  expect(slots.get('issues')?.token).toBe(appLaunchpadPageSlot)
  expect(slots.get('github-header-actions')?.token).toBe(agentSessionHeaderSlot)
  expect(slots.get('github-pr-summary')?.token).toBe(agentSessionDetailsSlot)
  expect(slots.get('github-pr')?.token).toBe(agentRightPanelSlot)
  for (const icon of [ui.svgIcon, slots.get('pr-review')?.item.svgIcon, slots.get('issues')?.item.svgIcon]) {
    expect(icon).toMatch(/^data:image\/svg\+xml/)
  }
  const locales = 'plugins/github/src/locales'
  const sources = readdirSync(locales).filter((file) => file.endsWith('.json'))
  expect(Object.keys(ui.i18n.loaders)).toHaveLength(sources.length)
  for (const file of sources) {
    const locale = await ui.i18n.loaders[file.slice(0, -5)]()
    expect(locale.default).toEqual(JSON.parse(readFileSync(join(locales, file), 'utf8')))
  }
  await onCacheCleared.mock.calls[0][0]()
  await onDispose.mock.calls[0][0]()
})

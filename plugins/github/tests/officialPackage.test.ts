// @vitest-environment jsdom
import { execFileSync, execSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { unzipSync } from 'fflate'
import { expect, it, onTestFinished, vi } from 'vitest'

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

function cli(...args: string[]) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'scripts/official-plugins/cli.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' }
  })
}

it('loads both entries from a fresh GitHub archive with the host SDK and no built-in registry', async () => {
  // Keep imports within the project so Vitest resolves the same public host modules for both sides.
  const root = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  execSync('pnpm --dir plugins/github run build', {
    env: { ...process.env, GITHUB_PLUGIN_OUT_DIR: build, NODE_ENV: 'production' }
  })
  const packed = JSON.parse(cli('pack', build, root))
  expect(JSON.parse(cli('verify', packed.path, packed.sha256))).toMatchObject({
    unsigned: true,
    sha256: packed.sha256,
    inventory: packed.inventory
  })
  rmSync(build, { recursive: true })

  // Execute only this checkout's test build. Production verification never imports archive content.
  const files = unzipSync(readFileSync(packed.path))
  const manifest = JSON.parse(Buffer.from(files['plugin.json']).toString('utf8'))
  const identity = { id: manifest.name, version: manifest.version }
  async function load(side: 'server' | 'ui') {
    const entry = manifest.extensions['com.cherryai.studio'].native[side]
    const path = join(root, side + '.mjs')
    writeFileSync(path, files[entry.slice(2)])
    return (await import(/* @vite-ignore */ path)).default
  }
  const server = await load('server')
  expect(isDefinedServerPlugin(server)).toBe(true)
  expect(server).toMatchObject(identity)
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
    paths: { data: root, userAssets: root },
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
    { workspacePath: root },
    { pluginId: identity.id, generation: 1, signal: new AbortController().signal }
  )
  expect(getProviders).toHaveBeenCalledWith(expect.objectContaining({ id: 'vcs.repository' }))
  expect(result).toMatchObject({ ok: false, error: { code: 'VCS_UNAVAILABLE' } })
  const [hook, provide] = tap.mock.calls[0]
  expect(hook).toBe(agentContextProviderHook)
  const context = () => provide({ workspacePath: root }, { signal: new AbortController().signal })
  expect(await context()).toMatchObject({ id: 'github.pr', content: expect.stringContaining('#42') })
  inject = false
  expect(await context()).toBeNull()

  const ui = await load('ui')
  expect(isDefinedUiPlugin(ui)).toBe(true)
  expect(ui).toMatchObject(identity)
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
}, 60000)

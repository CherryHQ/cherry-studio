import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInContext } from 'node:vm'

import { JSDOM } from 'jsdom'
import { expect, it, onTestFinished, vi } from 'vitest'

import { cherryPlugin, definePluginConfig } from '@cherrystudio/plugin-cli/vite'
import { allowedImports } from '@cherrystudio/plugin-sdk/build'
import type { ServerPluginContext, ServerPluginModule } from '@cherrystudio/plugin-sdk/server'

import { pluginServerFixture } from '../../../tests/helpers/pluginServer'

function tempDir(parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, 'plugin-build-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('checks provider imports before Vite bundles them, independent of the contract directory name', async () => {
  const { build } = await import('vite')
  const root = tempDir()
  const entry = join(root, 'example.ts')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@example/provider': '1.0.0' } }))
  const peer = join(root, 'node_modules/@example/provider')
  mkdirSync(join(peer, 'dist/public'), { recursive: true })
  writeFileSync(join(peer, 'package.json'), JSON.stringify({ exports: { './contract': './dist/public/api.js' } }))
  const contract = join(peer, 'dist/public/api.js')
  writeFileSync(join(peer, 'dist/server.js'), 'export const token = "private"')
  const compile = () =>
    build({
      root,
      configFile: false,
      logLevel: 'silent',
      mode: 'server',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'probe' } }
    })
  for (const id of [
    'node:net',
    '@cherrystudio/plugin-sdk/ui',
    '@cherrystudio/plugin-sdk/ui/agent',
    '@cherrystudio/plugin-sdk/host',
    '@cherrystudio/plugin-sdk/build',
    '@cherrystudio/plugin-vcs/contract',
    '@cherrystudio/plugin-vcs/server',
    '@cherrystudio/plugin-vcs/ui',
    '@cherrystudio/plugin-vcs/src/contract'
  ]) {
    writeFileSync(entry, `import * as dep from '${id}'; export default dep`)
    await expect(compile()).rejects.toThrow(`Unsupported server import: ${id}`)
  }
  writeFileSync(entry, "export {token} from '@example/provider/contract'")
  writeFileSync(contract, 'export {token} from "../server.js"')
  await expect(compile()).rejects.toThrow(/outside contract/)
  writeFileSync(contract, 'export { defineUiPlugin as token } from "@cherrystudio/plugin-sdk/ui"')
  await expect(compile()).rejects.toThrow('Unsupported contract import')
  writeFileSync(contract, 'export const token = "sample.public"')
  const result = await compile()
  const output = [result].flat()[0]
  if (!('output' in output)) throw new Error('Expected a Vite bundle')
  expect(output.output[0].code).toContain('sample.public')
})

it('rejects the retired React UI build instead of emitting a host-linked bundle', async () => {
  const { build } = await import('vite')
  const root = tempDir()
  const entry = join(root, 'ui.ts')
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(entry, "export { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'")
  await expect(
    build({
      root,
      mode: 'ui',
      configFile: false,
      logLevel: 'silent',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'probe' } }
    })
  ).rejects.toThrow('Use --mode server')
})

it('keeps only the server host imports external', async () => {
  const mode = 'server'
  const { build } = await import('vite')
  const root = tempDir()
  const entry = join(root, 'index.ts')
  writeFileSync(join(root, 'package.json'), '{}')
  const compile = (names: string[]) => {
    const imports = names.map((id, i) => `import * as m${i} from '${id}'`)
    writeFileSync(entry, [...imports, `export default [${names.map((_, i) => 'm' + i)}]`].join('\n'))
    return build({
      root,
      mode,
      configFile: false,
      logLevel: 'silent',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'probe' } }
    })
  }
  for (const id of ['node:net', 'react', 'react-dom', 'react/jsx-runtime', '@cherrystudio/plugin-sdk/build']) {
    await expect(compile([id])).rejects.toThrow(`Unsupported ${mode} import: ${id}`)
  }
  const names = [...allowedImports(mode)]
  const [bundle] = [await compile(names)].flat()
  if (!('output' in bundle)) throw new Error('Expected a Vite bundle')
  expect(new Set(bundle.output[0].imports)).toEqual(new Set(names))
})

it('runs the SDK query example with one host import and keeps the startup snapshot after a live refresh', async () => {
  const { build } = await import('vite')
  const { linkPluginEntry, serverHostModules } =
    await import('../../../src/main/features/plugins/package/official/link')
  const { instantiatePluginModule } = await import('../../../src/shared/utils/officialPluginModule')
  const root = tempDir()
  const entry = join(root, 'index.ts')
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(entry, readFileSync(new URL('../../plugin-sdk/tests/boundary/query.consumer.ts', import.meta.url)))
  const [bundle] = [
    await build({
      root,
      mode: 'server',
      configFile: false,
      logLevel: 'silent',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'example' } }
    })
  ].flat()
  if (!('output' in bundle)) throw new Error('Expected a Vite bundle')
  expect(bundle.output[0].imports).toEqual(['@cherrystudio/plugin-sdk/server'])
  const linked = linkPluginEntry(bundle.output[0].code)
  const plugin = instantiatePluginModule(linked, new Map(Object.entries(serverHostModules))) as ServerPluginModule
  const server = pluginServerFixture()
  onTestFinished(server.dispose)
  const list = vi.fn().mockResolvedValueOnce([{}]).mockResolvedValue([{}, {}])
  const debug = vi.fn()
  let stop!: () => void
  await plugin.setup!({
    ...server,
    logger: { debug },
    api: { workspace: { list } },
    onDispose(cleanup: () => void) {
      stop = cleanup
    }
  } as unknown as ServerPluginContext)
  expect(list).toHaveBeenCalledOnce()
  await server.query.invalidateQueries()
  expect(debug).toHaveBeenLastCalledWith('Current workspace count', { count: 2 })
  expect(server.cache.namespace('history', { persist: true }).get('at-startup')).toBe(1)
  stop()
  await server.query.invalidateQueries()
  expect(list).toHaveBeenCalledTimes(2)
})

it('builds a TSX server producer that links and runs without React or a compiler service', async () => {
  const { build } = await import('vite')
  const { linkPluginEntry, serverHostModules } =
    await import('../../../src/main/features/plugins/package/official/link')
  const { instantiatePluginModule } = await import('../../../src/shared/utils/officialPluginModule')
  const root = tempDir()
  const entry = join(root, 'checks.tsx')
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(
    entry,
    `/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
    import {genUi, ui} from '@cherrystudio/plugin-sdk/gen-ui'
    const list = { id: 'tasks' }
    const title = { id: 'title', text: 'Build' }
    const action = { key: 'button', id: 'action', actionRef: 'open' }
    export default (label) => genUi(
      <ui.List {...list} key="list">
        <ui.Text {...title} key="heading" />
        <ui.Button {...action} label={label} />
      </ui.List>
    )`
  )
  const [bundle] = [
    await build({
      root,
      mode: 'server',
      configFile: false,
      logLevel: 'silent',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'checks' } }
    })
  ].flat()
  if (!('output' in bundle)) throw new Error('Expected a Vite bundle')
  const linked = linkPluginEntry(bundle.output[0].code)
  const produce = instantiatePluginModule(linked, new Map(Object.entries(serverHostModules))) as (
    label: string
  ) => unknown
  expect(produce('Open')).toEqual({
    elements: [
      { id: 'tasks', type: 'List', props: {}, children: ['title', 'action'] },
      { id: 'title', type: 'Text', props: { text: 'Build' } },
      { id: 'action', type: 'Button', props: { label: 'Open', actionRef: 'open' } }
    ]
  })
})

it('builds the declared Worker and a self-contained page at the paths the host accepts', async () => {
  const { build } = await import('vite')
  const root = tempDir()
  const manifest = JSON.stringify({
    extensions: {
      'com.cherryai.studio': {
        native: { server: './com.cherryai.studio/server/index.mjs' },
        workers: { protocol: 1, summary: { id: 'summary', entry: './com.cherryai.studio/workers/summary.mjs' } }
      }
    }
  })
  writeFileSync(join(root, 'plugin.json'), manifest)
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'server.ts'), 'export default {}')
  writeFileSync(join(root, 'summary.ts'), 'self.onmessage = () => self.postMessage("filter")')
  writeFileSync(join(root, 'local.woff2'), 'bundled font')
  writeFileSync(join(root, 'page.css'), 'body {color: red}@font-face{font-family:Trial;src:url("./local.woff2")}')
  writeFileSync(join(root, 'page.ts'), 'import "./page.css";document.title = "</script>review"')
  const compile = () =>
    build({
      ...definePluginConfig({ server: 'server.ts', workers: { summary: 'summary.ts' }, page: 'page.ts' }),
      root,
      configFile: false,
      mode: 'server',
      logLevel: 'silent'
    })
  await compile()
  const output = join(root, 'dist', 'com.cherryai.studio')
  const page = readFileSync(join(output, 'apps/index.html'), 'utf8')
  expect(page).toContain('review')
  expect(page).toContain('color:')
  expect(page).toContain('data:font/woff2;base64,')
  expect(page).not.toContain('local.woff2')
  expect(page.match(/<\/script>/gi)).toHaveLength(1)
  expect(page).not.toMatch(/<script[^>]+src=|<link/)
  expect(readFileSync(join(output, 'workers/summary.mjs'), 'utf8')).toContain('filter')
  writeFileSync(join(root, 'page.css'), '@font-face{font-family:Trial;src:url("./missing.woff2")}')
  await expect(compile()).rejects.toThrow(/missing.woff2/)
  writeFileSync(join(root, 'page.ts'), 'import { readFile } from "node:fs"; window.read = readFile')
  await expect(compile()).rejects.toThrow(/node:fs/)
})

it('builds workers.protocol = 2 named views and scaffolds v2 manifests in initProject', async () => {
  const { build } = await import('vite')
  const { initProject } = await import('../src/init')
  const scaffold = tempDir()
  initProject(scaffold, { name: 'alice.notes', worker: true })
  const scaffoldManifest = JSON.parse(readFileSync(join(scaffold, 'plugin.json'), 'utf8'))
  expect(scaffoldManifest.extensions['com.cherryai.studio'].workers).toEqual({
    protocol: 2,
    views: [{ id: 'notes', entry: './com.cherryai.studio/workers/notes.mjs' }]
  })

  const root = tempDir()
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'server.ts'), 'export default {}')
  writeFileSync(join(root, 'reviews.ts'), 'self.onmessage = () => self.postMessage("reviews")')
  writeFileSync(join(root, 'settings.ts'), 'self.onmessage = () => self.postMessage("settings")')
  const writeManifest = (views: unknown) =>
    writeFileSync(
      join(root, 'plugin.json'),
      JSON.stringify({
        extensions: {
          'com.cherryai.studio': {
            native: { server: './com.cherryai.studio/server/index.mjs' },
            workers: { protocol: 2, views }
          }
        }
      })
    )
  writeManifest([
    { id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' },
    { id: 'settings-panel', entry: './com.cherryai.studio/workers/settings-panel.mjs' }
  ])
  await build({
    ...definePluginConfig({
      server: 'server.ts',
      workers: { 'pr-review-list': 'reviews.ts', 'settings-panel': 'settings.ts' }
    }),
    root,
    configFile: false,
    mode: 'server',
    logLevel: 'silent'
  })
  const output = join(root, 'dist', 'com.cherryai.studio', 'workers')
  expect(readFileSync(join(output, 'pr-review-list.mjs'), 'utf8')).toContain('reviews')
  expect(readFileSync(join(output, 'settings-panel.mjs'), 'utf8')).toContain('settings')

  // Mismatched Worker entry count or wrong entry path fails closed.
  await expect(
    build({
      ...definePluginConfig({ server: 'server.ts', workers: { 'pr-review-list': 'reviews.ts' } }),
      root,
      configFile: false,
      mode: 'server',
      logLevel: 'silent'
    })
  ).rejects.toThrow(/Worker entries must match/)
  writeManifest([{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/other.mjs' }])
  await expect(
    build({
      ...definePluginConfig({ server: 'server.ts', workers: { 'pr-review-list': 'reviews.ts' } }),
      root,
      configFile: false,
      mode: 'server',
      logLevel: 'silent'
    })
  ).rejects.toThrow(/No matching Worker entry/)
})

it('mounts a default React export and asks the host to recover an unhandled render failure', async () => {
  const { build } = await import('vite')
  const root = tempDir(process.cwd())
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(
    join(root, 'plugin.json'),
    JSON.stringify({
      extensions: { 'com.cherryai.studio': { native: { server: './com.cherryai.studio/server/index.mjs' } } }
    })
  )
  writeFileSync(join(root, 'server.ts'), 'export default {}')
  writeFileSync(
    join(root, 'App.tsx'),
    `
    import { useState } from 'react'
    export default function App() {
      const [broken, setBroken] = useState(false)
      if (broken) throw new Error('Failed to render details')
      return <button onClick={() => setBroken(true)}>Open details</button>
    }`
  )
  await build({
    ...definePluginConfig({ server: 'server.ts', page: { react: 'App.tsx' } }),
    root,
    configFile: false,
    mode: 'server',
    logLevel: 'silent'
  })
  const html = readFileSync(join(root, 'dist/com.cherryai.studio/apps/index.html'), 'utf8')
  const dom = new JSDOM(html, { runScripts: 'outside-only' })
  const close = vi.spyOn(dom.window, 'close').mockImplementation(() => {})
  onTestFinished(() => {
    close.mockRestore()
    dom.window.close()
  })
  const { document } = dom.window
  runInContext(document.querySelector('script')!.textContent, dom.getInternalVMContext())
  await expect.poll(() => document.querySelector('button')?.textContent).toBe('Open details')
  expect(close).not.toHaveBeenCalled()
  document.querySelector('button')!.click()
  await expect.poll(() => close.mock.calls.length).toBe(1)
})

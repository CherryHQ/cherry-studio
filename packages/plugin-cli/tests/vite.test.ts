import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { cherryPlugin } from '@cherrystudio/plugin-cli/vite'
import { allowedImports } from '@cherrystudio/plugin-sdk/build'

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-build-'))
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
      mode: 'ui',
      plugins: [cherryPlugin()],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'probe' } }
    })
  for (const id of [
    'node:fs',
    '@cherrystudio/plugin-sdk/host',
    '@cherrystudio/plugin-sdk/build',
    '@cherrystudio/plugin-vcs/contract',
    '@cherrystudio/plugin-vcs/server',
    '@cherrystudio/plugin-vcs/ui',
    '@cherrystudio/plugin-vcs/src/contract'
  ]) {
    writeFileSync(entry, `import * as dep from '${id}'; export default dep`)
    await expect(compile()).rejects.toThrow(`Unsupported ui import: ${id}`)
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

it.each(['server', 'ui'] as const)('keeps only the %s host imports external', async (mode) => {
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
  for (const id of ['node:net', mode === 'server' ? 'react' : 'node:path', '@cherrystudio/plugin-sdk/build']) {
    await expect(compile([id])).rejects.toThrow(`Unsupported ${mode} import: ${id}`)
  }
  const names = [...allowedImports(mode)]
  const [bundle] = [await compile(names)].flat()
  if (!('output' in bundle)) throw new Error('Expected a Vite bundle')
  expect(new Set(bundle.output[0].imports)).toEqual(new Set(names))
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
  const linked = linkPluginEntry(bundle.output[0].code, 'server')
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

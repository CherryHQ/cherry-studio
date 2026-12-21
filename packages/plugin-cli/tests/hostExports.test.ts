// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { allowedImports } from '@cherrystudio/plugin-sdk/build'

// React selects different exports at build time. Inspect the bundled production namespaces, not Vitest's cache.
async function productionReactExports(ids: string[]): Promise<Record<string, string[]>> {
  const { build } = await import('vite')
  const root = mkdtempSync(join(process.cwd(), '.plugin-test-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const entry = join(root, 'probe.mjs')
  const imports = ids.map((id, i) => `import * as m${i} from '${id}'`)
  const exports = ids.map((id, i) => `'${id}': Object.keys(m${i}).sort()`)
  writeFileSync(entry, imports.join('\n') + '\nexport default {' + exports.join(',') + '}')
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: { lib: { entry, formats: ['es'], fileName: () => 'probe.mjs' } }
  })
  return (await import(/* @vite-ignore */ join(root, 'dist/probe.mjs'))).default
}

it('keeps the offline linker in sync with the host module namespaces', async () => {
  const names = new Set([...allowedImports('server'), ...allowedImports('ui')])
  const react = [...names].filter((id) => id === 'react' || id.startsWith('react/') || id === 'react-dom')
  const inventory: Record<string, string[]> = {}
  for (const id of names) {
    if (id.startsWith('node:') || react.includes(id)) continue
    inventory[id] = Object.keys(await import(/* @vite-ignore */ id)).sort()
  }
  Object.assign(inventory, await productionReactExports(react))
  const file = 'src/main/features/plugins/package/official/hostExports.json'
  if (process.env.UPDATE_PLUGIN_EXPORTS === '1') writeFileSync(file, JSON.stringify(inventory, null, 2) + '\n')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(inventory)
}, 30000)

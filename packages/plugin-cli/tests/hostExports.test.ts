// @vitest-environment jsdom
import { readFileSync, writeFileSync } from 'node:fs'

import { expect, it } from 'vitest'

import { allowedImports } from '@cherrystudio/plugin-sdk/build'

it('keeps the offline linker in sync with the host module namespaces', async () => {
  const names = new Set([...allowedImports('server'), ...allowedImports('ui')])
  const inventory: Record<string, string[]> = {}
  for (const id of names) {
    if (id.startsWith('node:')) continue
    const mod = await import(/* @vite-ignore */ id)
    // Node adds synthetic CommonJS names that the bundled renderer does not expose.
    inventory[id] = (
      id === 'react' || id.startsWith('react/') || id === 'react-dom'
        ? ['default', ...Object.keys(mod.default)]
        : Object.keys(mod)
    ).sort()
  }
  const file = 'src/main/features/plugins/package/official/hostExports.json'
  if (process.env.UPDATE_PLUGIN_EXPORTS === '1') writeFileSync(file, JSON.stringify(inventory, null, 2) + '\n')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(inventory)
})

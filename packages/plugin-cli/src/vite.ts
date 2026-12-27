import { readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'

import { normalizePath, type Plugin } from 'vite'

import { allowedImports, type PluginSide } from '@cherrystudio/plugin-sdk/build'

export { pluginCssPrefix } from '@cherrystudio/plugin-sdk/build'

/** Check contract provenance before bundling erases the source paths. */
export function cherryPlugin(): Plugin {
  let local: string
  let side: PluginSide
  let allowed: ReadonlySet<string>
  let opposite: ReadonlySet<string>
  let contracts: Set<string>
  const contractFiles = new Map<string, string>()
  return {
    name: 'cherry-plugin',
    apply: 'build',
    enforce: 'pre',
    configResolved({ root, mode }) {
      if (mode !== 'server' && mode !== 'ui') throw new Error('Use --mode server or --mode ui for a Cherry plugin')
      side = mode
      allowed = allowedImports(side)
      opposite = allowedImports(side === 'ui' ? 'server' : 'ui')
      local = normalizePath(realpathSync(root)) + '/'
      const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      contracts = new Set(Object.keys(dependencies ?? {}).map((name) => name + '/contract'))
      contractFiles.clear()
    },
    async resolveId(id, importer) {
      const parent = importer && contractFiles.get(importer)
      const entry = contracts.has(id)
      if (entry || (parent && id.startsWith('.'))) {
        const resolved = await this.resolve(id, importer, { skipSelf: true })
        if (!resolved) throw new Error(`Cannot resolve contract import: ${id}`)
        const directory = entry ? normalizePath(dirname(resolved.id)) + '/' : parent
        if (!directory || !resolved.id.startsWith(directory)) throw new Error(`Import outside contract: ${id}`)
        contractFiles.set(resolved.id, directory)
        return resolved
      }
      if (parent && id !== '@cherrystudio/plugin-sdk') throw new Error(`Unsupported contract import: ${id}`)
      if (allowed.has(id)) return { id, external: true }
      if (opposite.has(id) || isBuiltin(id) || id.startsWith('node:') || id.startsWith('@cherrystudio/')) {
        throw new Error(`Unsupported ${side} import: ${id}`)
      }
      return null
    },
    load(id) {
      if (contractFiles.has(id) || id.startsWith('\0')) return null
      if (
        id.includes('/node_modules/@cherrystudio/plugin-') ||
        (!id.startsWith(local) && !id.includes('/node_modules/'))
      ) {
        throw new Error(`Unexpected module outside plugin source: ${id}`)
      }
      return null
    }
  }
}

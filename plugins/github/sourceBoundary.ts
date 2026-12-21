import { realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname } from 'node:path'

import { normalizePath, type Plugin } from 'vite'

/** Check source imports here, before bundling erases the provenance of the VCS helpers. */
export function sourceBoundary(root: string, dependencies: string[], side: 'server' | 'ui'): Plugin {
  const local = normalizePath(realpathSync(root)) + '/'
  const contracts = new Set(dependencies.map((name) => name + '/contract'))
  const contractFiles = new Map<string, string>()
  return {
    name: 'github-source-boundary',
    enforce: 'pre',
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
      if (
        id === '@cherrystudio/plugin-sdk' ||
        id === '@cherrystudio/plugin-sdk/api' ||
        id === `@cherrystudio/plugin-sdk/${side}` ||
        id === `@cherrystudio/plugin-sdk/${side}/agent` ||
        (side === 'ui' && ['react', 'react/jsx-runtime', 'react-dom', '@cherrystudio/ui'].includes(id)) ||
        (side === 'server' && id.startsWith('node:'))
      )
        return { id, external: true }
      if (isBuiltin(id) || id.startsWith('node:') || id.startsWith('@cherrystudio/')) {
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

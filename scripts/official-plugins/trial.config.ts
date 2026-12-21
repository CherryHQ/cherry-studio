import { resolve } from 'node:path'

import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

import desktop from '../../electron.vite.config'

const root = resolve('.context/official-plugins/trial/out')
const { main, renderer, preload } = desktop
if (!main || !preload || !renderer || process.env.CHERRY_BUILD_TARGETS || process.env.CHERRY_RENDERER_GROUP)
  throw new Error('Expected a complete desktop build')

function isolatedHost(side: 'server' | 'ui'): Plugin {
  const source = '@cherrystudio/plugin-github/' + side
  const empty = '\0cherry:unbundled-' + side
  let excludedStyles = false
  return {
    name: 'cherry-isolated-plugin-host',
    enforce: 'pre',
    apply: 'build',
    resolveId(id) {
      if (id === source) return empty
      return null
    },
    load(id) {
      if (id === empty)
        return 'export const ' + (side === 'server' ? 'githubServerPlugin' : 'githubUiPlugin') + ' = undefined'
      return null
    },
    transform(code, id) {
      if (id.endsWith('/src/renderer/assets/styles/tailwind.css')) {
        excludedStyles = true
        return code + "\n@source not '../../../../plugins/github/src/**';\n"
      }
      return null
    },
    generateBundle() {
      const ids = [...this.getModuleIds()]
      if (
        !ids.includes(empty) ||
        ids.some((id) => id.includes('/plugins/github/') || id.includes('/@cherrystudio/plugin-github/'))
      )
        this.error('Expected an isolated host without GitHub modules')
      if (side === 'ui' && !excludedStyles) this.error('Expected isolated plugin styles')
    }
  }
}

const serverAliases = main.resolve?.alias
const uiAliases = renderer.resolve?.alias
if (!Array.isArray(serverAliases) || !uiAliases || Array.isArray(uiAliases))
  throw new Error('Unexpected desktop aliases')
main.resolve = {
  ...main.resolve,
  alias: serverAliases.filter((alias) => alias.find !== '@cherrystudio/plugin-github/server')
}
renderer.resolve = {
  ...renderer.resolve,
  alias: Object.fromEntries(Object.entries(uiAliases).filter(([name]) => name !== '@cherrystudio/plugin-github/ui'))
}
main.build = { ...main.build, lib: { entry: { main: resolve('scripts/official-plugins/trialMain.ts') } } }
main.plugins = [isolatedHost('server'), ...(main.plugins ?? [])]
renderer.plugins = [isolatedHost('ui'), ...(renderer.plugins ?? [])]
for (const [name, target] of Object.entries({ main, preload, renderer })) {
  target.build = { ...target.build, outDir: resolve(root, name), emptyOutDir: true }
}

export default defineConfig({ main, preload, renderer })

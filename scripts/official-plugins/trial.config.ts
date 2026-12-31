import { resolve } from 'node:path'

import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

import desktop from '../../electron.vite.config'

const { main, renderer, preload } = desktop
if (!main || !preload || !renderer || process.env.CHERRY_BUILD_TARGETS || process.env.CHERRY_RENDERER_GROUP)
  throw new Error('Expected a complete desktop build')

function assertIsolatedHost(): Plugin {
  return {
    name: 'cherry-isolated-plugin-host',
    generateBundle() {
      if (
        [...this.getModuleIds()].some(
          (id) =>
            id.includes('/plugins/github/') ||
            id.includes('/@cherrystudio/plugin-github/') ||
            ((id.includes('/plugins/vcs/') || id.includes('/@cherrystudio/plugin-vcs/')) &&
              !id.includes('/src/contract/'))
        )
      )
        this.error('Expected an isolated host without Git or GitHub implementations')
    }
  }
}

main.build = { ...main.build, lib: { entry: { main: resolve('scripts/official-plugins/trialMain.ts') } } }
main.plugins = [assertIsolatedHost(), ...(main.plugins ?? [])]
renderer.plugins = [
  assertIsolatedHost(),
  {
    name: 'trial-slot-layout',
    buildStart() {
      this.emitFile({
        type: 'chunk',
        id: resolve('src/renderer/components/plugins/__tests__/slotLayoutFixture.tsx'),
        fileName: 'slot-layout.js',
        preserveSignature: 'strict'
      })
    }
  },
  ...(renderer.plugins ?? [])
]

export default defineConfig({ main, preload, renderer })

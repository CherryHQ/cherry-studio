import { readFileSync } from 'node:fs'

import { defineConfig } from 'vite'

import { cherryPlugin } from '@cherrystudio/plugin-cli/vite'

import manifest from './plugin.json' with { type: 'json' }

const namespace = 'com.cherryai.studio'

export default defineConfig({
  publicDir: false,
  envDir: false,
  plugins: [
    cherryPlugin(),
    {
      name: 'git-release',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'plugin.json', source: readFileSync('plugin.json') })
        this.emitFile({
          type: 'asset',
          fileName: namespace + '/assets/icon.svg',
          source: readFileSync('src/assets/icon.svg')
        })
      }
    }
  ],
  build: {
    outDir: process.env.CHERRY_PLUGIN_OUT_DIR ?? 'dist',
    emptyOutDir: !process.env.CHERRY_PLUGIN_OUT_DIR,
    target: 'es2022',
    minify: false,
    lib: {
      entry: 'src/server/index.ts',
      formats: ['es'],
      fileName: () => manifest.extensions[namespace].native.server.slice(2)
    },
    rolldownOptions: { output: { codeSplitting: false } }
  }
})

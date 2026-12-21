import { readFileSync } from 'node:fs'

import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

import pkg from './package.json' with { type: 'json' }
import manifest from './plugin.json' with { type: 'json' }
import { sourceBoundary } from './sourceBoundary.ts'

const namespace = 'com.cherryai.studio'
const { native } = manifest.extensions[namespace]

export default defineConfig(({ mode }) => {
  const side = mode === 'server' ? 'server' : 'ui'
  const ui = side === 'ui'
  return {
    publicDir: false,
    envDir: false,
    define: { __GITHUB_RELEASE__: JSON.stringify({ id: manifest.name, version: manifest.version }) },
    plugins: [
      sourceBoundary(import.meta.dirname, Object.keys(pkg.dependencies), side),
      ui && tailwindcss(),
      {
        name: 'github-release',
        enforce: 'post',
        generateBundle(_, bundle) {
          if (!ui) {
            this.emitFile({ type: 'asset', fileName: 'plugin.json', source: readFileSync('plugin.json') })
            return
          }
          const css = bundle[namespace + '/ui/styles.css']
          if (css?.type !== 'asset') throw new Error('Missing GitHub stylesheet')
          css.source = `@scope ([data-cherry-plugin="${manifest.name}"]) {\n${css.source}\n}\n`
        }
      }
    ],
    build: {
      outDir: process.env.CHERRY_PLUGIN_OUT_DIR ?? 'dist',
      emptyOutDir: !ui && !process.env.CHERRY_PLUGIN_OUT_DIR,
      target: 'es2022',
      minify: false,
      cssMinify: false,
      cssCodeSplit: true,
      lib: {
        entry: ui ? 'officialUi.ts' : pkg.exports['./server'].default,
        formats: ['es'],
        fileName: () => native[side].slice(2),
        cssFileName: 'styles'
      },
      rolldownOptions: { output: { codeSplitting: false, assetFileNames: namespace + '/ui/styles[extname]' } }
    }
  }
})

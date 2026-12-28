// Build the opt-in trial variant separately so the regular server package still works on SDK 1.0.
import { readFileSync } from 'node:fs'

import { build } from 'vite'

const manifest = JSON.parse(readFileSync('plugin.json', 'utf8'))
const extension = manifest.extensions['com.cherryai.studio']
const entry = './com.cherryai.studio/workers/summary.mjs'
extension.$schema =
  'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.1.0/extension.schema.json'
extension.engines.sdk = '^1.1.0'
extension.hostAccess.push('ui.worker')
extension.workers = { protocol: 1, summary: { id: 'reviews', entry } }

await build({ mode: 'server', define: { __GITHUB_LIVE__: 'true' } })
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [
    {
      name: 'github-worker',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'plugin.json', source: JSON.stringify(manifest, null, 2) + '\n' })
      }
    }
  ],
  build: {
    outDir: process.env.CHERRY_PLUGIN_OUT_DIR ?? 'dist',
    emptyOutDir: false,
    target: 'es2022',
    lib: { entry: 'src/worker/ReviewSummary.tsx', formats: ['es'], fileName: () => entry.slice(2) },
    rolldownOptions: { output: { codeSplitting: false } }
  }
})

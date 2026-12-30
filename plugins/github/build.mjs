import { build } from 'vite'

import manifest from './plugin.json' with { type: 'json' }

const { entry } = manifest.extensions['com.cherryai.studio'].workers.summary

await build({ mode: 'server' })
// The Worker bundles its own React runtime and has no host module imports.
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: process.env.CHERRY_PLUGIN_OUT_DIR ?? 'dist',
    emptyOutDir: false,
    target: 'es2022',
    lib: { entry: 'src/worker/ReviewSummary.tsx', formats: ['es'], fileName: () => entry.slice(2) },
    rolldownOptions: { output: { codeSplitting: false } }
  }
})

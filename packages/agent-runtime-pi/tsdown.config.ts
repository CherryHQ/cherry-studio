import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/extension.ts'],
  format: ['esm'],
  platform: 'node',
  clean: true,
  dts: true,
  // Keep the RPC types, discarding unrelated provider catalogs and their JSON imports.
  treeshake: { moduleSideEffects: false },
  deps: { dts: { neverBundle: [/\.json$/, /^(?!@earendil-works\/)[^./]/] } }
})

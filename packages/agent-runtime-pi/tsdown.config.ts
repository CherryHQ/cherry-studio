import { isAbsolute } from 'node:path'

import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/extension.ts'],
  format: ['esm'],
  platform: 'node',
  clean: true,
  dts: true,
  // Keep the RPC types, discarding unrelated provider catalogs and their JSON imports.
  treeshake: { moduleSideEffects: false },
  deps: {
    dts: {
      neverBundle: (id) =>
        id.endsWith('.json') || (!id.startsWith('.') && !isAbsolute(id) && !id.startsWith('@earendil-works/'))
    }
  }
})

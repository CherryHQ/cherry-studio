import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/commandMetadata.ts', 'src/tools.ts'],
  format: ['esm'],
  platform: 'node',
  dts: true,
  clean: true
})

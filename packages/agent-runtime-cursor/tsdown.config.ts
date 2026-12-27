import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/cli.ts', 'src/adapter.ts', 'src/tools.ts'],
  format: ['esm'],
  platform: 'node',
  dts: true,
  clean: true
})

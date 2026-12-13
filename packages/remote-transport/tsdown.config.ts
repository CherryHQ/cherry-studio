import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/p2p.ts'],
  format: ['esm'],
  platform: 'neutral',
  dts: true,
  clean: true
})

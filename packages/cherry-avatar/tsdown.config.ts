import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  dts: {
    generator: 'tsgo',
    tsgo: { moduleUrl: import.meta.resolve('@typescript/native') }
  },
  clean: true,
  platform: 'neutral'
})

import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    contracts: 'src/contracts/index.ts',
    catalog: 'src/catalog/index.ts',
    discovery: 'src/discovery/index.ts',
    adapters: 'src/adapters/index.ts'
  },
  format: ['esm'],
  dts: {
    generator: 'tsgo',
    tsgo: { moduleUrl: import.meta.resolve('@typescript/native') }
  },
  clean: true,
  platform: 'neutral'
})

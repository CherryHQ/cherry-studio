import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { cli: 'src/cli.ts', vite: 'src/vite.ts' },
  platform: 'node',
  format: ['esm'],
  dts: {
    generator: 'tsgo',
    tsgo: { moduleUrl: import.meta.resolve('@typescript/native') }
  },
  deps: { alwaysBundle: [/^@cherrystudio\/agent-plugin-format\//] },
  clean: true
})

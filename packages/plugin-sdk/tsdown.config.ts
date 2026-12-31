import { defineConfig } from 'tsdown'

import manifest from './package.json' with { type: 'json' }

// JSX runtime aliases share one entry. Use the same source files the desktop resolves.
const sources = Object.values(manifest.exports).map((entry) => entry.default)
export default defineConfig({
  entry: Object.fromEntries(sources.map((file) => [file.slice('./src/'.length, -'.ts'.length), file])),
  format: ['esm'],
  platform: 'neutral',
  dts: {
    generator: 'tsgo',
    tsgo: { moduleUrl: import.meta.resolve('@typescript/native') }
  },
  deps: { dts: { alwaysBundle: [/^@cherrystudio\/protocol\//] } },
  clean: true
})

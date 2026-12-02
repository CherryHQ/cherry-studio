import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    doctor: 'src/doctor.ts'
  },
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  clean: true,
  dts: false,
  external: ['bun:sqlite'],
  tsconfig: 'tsconfig.json'
})

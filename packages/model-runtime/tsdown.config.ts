import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    host: 'src/host.ts',
    errors: 'src/errors.ts',
    usage: 'src/usage.ts',
    tools: 'src/tools.ts',
    wire: 'src/wire.ts',
    middlewares: 'src/middlewares.ts',
    providers: 'src/providers.ts',
    types: 'src/types.ts',
    retry: 'src/retry.ts',
    runtime: 'src/runtime.ts'
  },
  outDir: 'dist',
  format: ['esm', 'cjs'],
  fixedExtension: true,
  platform: 'neutral',
  target: 'es2020',
  deps: { alwaysBundle: ['tokenx', 'ai-retry', /^ai-retry\//] },
  clean: true,
  dts: true,
  tsconfig: 'tsconfig.json'
})

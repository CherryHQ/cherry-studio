import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  test: {
    globals: true,
    setupFiles: [path.resolve(__dirname, './test_utils/setup.ts')]
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@test-utils': path.resolve(__dirname, './test_utils'),
      '@cherrystudio/model-runtime/host': path.resolve(__dirname, '../model-runtime/src/host.ts'),
      '@cherrystudio/model-runtime/errors': path.resolve(__dirname, '../model-runtime/src/errors.ts'),
      '@cherrystudio/model-runtime/usage': path.resolve(__dirname, '../model-runtime/src/usage.ts'),
      '@cherrystudio/model-runtime/tools': path.resolve(__dirname, '../model-runtime/src/tools.ts'),
      '@cherrystudio/model-runtime/wire': path.resolve(__dirname, '../model-runtime/src/wire.ts'),
      '@cherrystudio/model-runtime/middlewares': path.resolve(__dirname, '../model-runtime/src/middlewares.ts'),
      '@cherrystudio/model-runtime/providers': path.resolve(__dirname, '../model-runtime/src/providers.ts'),
      '@cherrystudio/model-runtime/providers-cloud': path.resolve(__dirname, '../model-runtime/src/providers-cloud.ts'),
      '@cherrystudio/model-runtime/types': path.resolve(__dirname, '../model-runtime/src/types.ts'),
      '@cherrystudio/model-runtime/route': path.resolve(__dirname, '../model-runtime/src/route.ts'),
      '@cherrystudio/model-runtime/routing': path.resolve(__dirname, '../model-runtime/src/routing.ts'),
      '@cherrystudio/model-runtime/retry': path.resolve(__dirname, '../model-runtime/src/retry.ts'),
      '@cherrystudio/model-runtime/runtime': path.resolve(__dirname, '../model-runtime/src/runtime.ts'),
      '@cherrystudio/model-runtime': path.resolve(__dirname, '../model-runtime/src/index.ts'),
      // Mock external packages that may not be available in test environment
      '@cherrystudio/ai-sdk-provider': path.resolve(__dirname, './test_utils/mocks/ai-sdk-provider.ts')
    }
  },
  oxc: {
    target: 'node18'
  }
})

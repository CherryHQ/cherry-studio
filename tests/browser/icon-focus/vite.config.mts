import { resolve } from 'node:path'

import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [tailwindcss()],
  esbuild: { jsx: 'automatic' },
  optimizeDeps: { entries: ['tests/browser/icon-focus/index.html'] },
  resolve: {
    alias: [
      // The grid now pulls in DynamicVirtualList, which reaches ScrollArea and the list barrel, so the
      // fixture has to load the package's source entry rather than a single primitive: aliasing to
      // input.tsx left the grid unable to resolve its own imports.
      { find: /^@cherrystudio\/ui$/, replacement: resolve('packages/ui/src/index.ts') },
      { find: '@cherrystudio/ui/styles', replacement: resolve('packages/ui/src/styles') },
      { find: '@cherrystudio/ui/lib', replacement: resolve('packages/ui/src/lib') }
    ]
  },
  server: { host: '127.0.0.1', port: 4178, strictPort: true }
})

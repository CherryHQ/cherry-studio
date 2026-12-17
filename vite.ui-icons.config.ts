import { dirname, posix, resolve } from 'node:path'

import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const VIRTUAL_JSX_RUNTIME = '\0ui-icons-jsx-runtime'
const VIRTUAL_REACT = '\0ui-icons-react'
const VIRTUAL_AVATAR = '\0ui-icons-avatar'
const VIRTUAL_UTILS = '\0ui-icons-utils'

const AVATAR_MODULE_BASE = resolve(__dirname, 'packages/ui/src/components/primitives/avatar')
const UTILS_MODULE_BASE = resolve(__dirname, 'packages/ui/src/lib/utils')

function stripExtension(filePath: string): string {
  return filePath.replace(/\.(?:tsx|ts|jsx|js|mjs|cjs)$/, '')
}

function uiIconsHostRuntimePlugin(): Plugin {
  return {
    name: 'cherry-ui-icons-host-runtime',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'react/jsx-runtime') return VIRTUAL_JSX_RUNTIME
      if (source === 'react') return VIRTUAL_REACT
      if (source === '@cherrystudio/ui/components/primitives/avatar') return VIRTUAL_AVATAR
      if (source === '@cherrystudio/ui/lib/utils') return VIRTUAL_UTILS
      if (importer && source.startsWith('.')) {
        const cleanImporter = importer.split('?')[0]
        const target = stripExtension(resolve(dirname(cleanImporter), source))
        if (target === AVATAR_MODULE_BASE) return VIRTUAL_AVATAR
        if (target === UTILS_MODULE_BASE) return VIRTUAL_UTILS
      }
      return null
    },
    load(id) {
      if (id === VIRTUAL_JSX_RUNTIME) {
        return [
          'const runtime = globalThis.__CHERRY_UI_ICONS_RUNTIME__;',
          'export const jsx = (...args) => runtime.jsx(...args);',
          'export const jsxs = (...args) => runtime.jsxs(...args);',
          'export const Fragment = runtime.Fragment;'
        ].join('\n')
      }
      if (id === VIRTUAL_REACT) {
        return [
          'const runtime = globalThis.__CHERRY_UI_ICONS_RUNTIME__;',
          'export default runtime;',
          'export const useId = (...args) => runtime.useId(...args);'
        ].join('\n')
      }
      if (id === VIRTUAL_AVATAR) {
        return [
          'const runtime = globalThis.__CHERRY_UI_ICONS_RUNTIME__;',
          'export const Avatar = runtime.Avatar;',
          'export const AvatarFallback = runtime.AvatarFallback;'
        ].join('\n')
      }
      if (id === VIRTUAL_UTILS) {
        return 'export const cn = (...args) => globalThis.__CHERRY_UI_ICONS_RUNTIME__.cn(...args);'
      }
      return null
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue
        for (const moduleId of Object.keys(item.modules)) {
          const normalized = moduleId.split(posix.sep).join('/').replace(/\\/g, '/')
          if (normalized.includes('/node_modules/react/')) {
            this.error(`ui-icons bundle must not inline React: ${moduleId}`)
          }
          if (normalized.endsWith('packages/ui/src/components/primitives/avatar.tsx')) {
            this.error(`ui-icons bundle must not inline Avatar primitive: ${moduleId}`)
          }
        }
      }
    }
  }
}

export default defineConfig({
  plugins: [uiIconsHostRuntimePlugin(), react()],
  build: {
    outDir: process.env.CHERRY_BUILD_OUT_DIR || resolve(__dirname, 'out/ui-icons'),
    emptyOutDir: true,
    target: 'esnext',
    modulePreload: false,
    sourcemap: false,
    rolldownOptions: {
      preserveEntrySignatures: 'allow-extension',
      input: {
        'model-loaders': resolve(__dirname, 'packages/ui/src/components/icons/models/loaders.ts'),
        'provider-loaders': resolve(__dirname, 'packages/ui/src/components/icons/providers/loaders.ts'),
        'provider-catalog': resolve(__dirname, 'packages/ui/src/components/icons/providers/catalog.ts')
      },
      output: {
        format: 'es',
        entryFileNames: '[name].mjs',
        chunkFileNames: 'chunks/[name]-[hash].mjs',
        comments: { legal: false },
        advancedChunks: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: 'icons-models',
              test: /packages\/ui\/src\/components\/icons\/models\/[^/]+\/(?:index|light|dark|avatar)\.tsx$/,
              maxSize: 150_000
            }
          ]
        }
      }
    }
  }
})

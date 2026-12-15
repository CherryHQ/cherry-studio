import { resolve } from 'node:path'

import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

const FORBIDDEN_SANDBOX_MODULES = [
  /src[\\/]main[\\/]core[\\/]/,
  /src[\\/]main[\\/](data|ipc)[\\/]/,
  /src[\\/]main[\\/]services[\\/]proxy[\\/]/,
  /src[\\/]renderer[\\/]/,
  /^(?:electron|better-sqlite3|drizzle-orm)(?:[\\/]|$)/
]

interface EmittedChunk {
  type: string
  fileName: string
  isEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
}

function sandboxPluginEntryGuard(): Plugin {
  return {
    name: 'sandbox-plugin-entry-guard',
    load(id: string) {
      if (FORBIDDEN_SANDBOX_MODULES.some((pattern) => pattern.test(id))) {
        throw new Error(`sandbox-plugin bundle must not include host-only module: ${id}`)
      }
      return null
    },
    generateBundle(_options: unknown, bundle: Record<string, EmittedChunk>) {
      const entries = new Set(
        Object.values(bundle)
          .filter((chunk) => chunk.type === 'chunk' && chunk.isEntry)
          .map((chunk) => chunk.fileName)
      )
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        if (/(^|\/)node_modules\//.test(chunk.fileName)) {
          throw new Error(`sandbox-plugin chunk must not be emitted under node_modules/: ${chunk.fileName}`)
        }
        for (const imported of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
          if (entries.has(imported) && imported !== chunk.fileName) {
            throw new Error(`sandbox-plugin entry ${chunk.fileName} must not import another entry: ${imported}`)
          }
        }
      }
    }
  }
}

export default defineConfig({
  main: {
    plugins: [sandboxPluginEntryGuard()],
    resolve: {
      alias: {
        '@cherrystudio/plugin-sdk/server/agent': resolve(__dirname, 'packages/plugin-sdk/src/server/agent/index.ts'),
        '@cherrystudio/plugin-sdk/server': resolve(__dirname, 'packages/plugin-sdk/src/server/index.ts'),
        '@cherrystudio/plugin-sdk': resolve(__dirname, 'packages/plugin-sdk/src/shared/index.ts')
      }
    },
    build: {
      externalizeDeps: false,
      emptyOutDir: true,
      outDir: resolve(__dirname, 'out/sandbox-plugin'),
      lib: {
        entry: {
          extHostSupervisor: resolve(__dirname, 'src/main/services/plugins/sandboxEntries/extHostSupervisor.ts'),
          pluginWorkerBootstrap: resolve(__dirname, 'src/main/services/plugins/sandboxEntries/pluginWorkerBootstrap.ts')
        }
      },
      rolldownOptions: {
        experimental: {
          nativeMagicString: true
        },
        output: {
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: '[name]-[hash].mjs',
          hoistTransitiveImports: false
        },
        onwarn(warning, warn) {
          if (warning.code === 'COMMONJS_VARIABLE_IN_ESM') return
          warn(warning)
        }
      }
    }
  }
})

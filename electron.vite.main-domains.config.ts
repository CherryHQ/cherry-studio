import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { defineConfig } from 'electron-vite'

import { mainExternalModules, mainResolveAlias, sentrySourceMapPlugins } from './electron.vite.config'
import { mainDomainGuardPlugin, mainDomainHostRedirectPlugin } from './scripts/mainDomainGuard'

const { MAIN_DOMAINS } = createRequire(import.meta.url)('./scripts/release/main-domains.js') as {
  MAIN_DOMAINS: Array<{
    name: string
    unitName: string
    dir: string
    entry: string
    specifier: string
    fileName: string
    requiresAgentRuntimes: boolean
    exports: string[]
    inputPaths: string[]
    excludePaths: string[]
  }>
}

const requestedDomain = process.env.CHERRY_MAIN_DOMAIN?.trim()
const domain = MAIN_DOMAINS.find((candidate) => candidate.name === requestedDomain)
if (!domain) {
  throw new Error(
    `CHERRY_MAIN_DOMAIN must be one of [${MAIN_DOMAINS.map((candidate) => candidate.name).join(', ')}], got: ${requestedDomain ?? ''}`
  )
}

const isProd = process.env.NODE_ENV === 'production'
const outDir = process.env.CHERRY_BUILD_OUT_DIR || resolve(__dirname, 'out/main-domains')
const sourceMapUploadEnabled = isProd && process.env.SENTRY_SOURCE_MAP_UPLOAD === 'true'
const hostBridgeBanner =
  "'use strict';const __cherryOrigRequire=require;require=Object.assign((id)=>{if(id.startsWith('__cherry_host__:')){const spec=id.slice(16);const mod=globalThis.__CHERRY_MAIN_HOST_MODULES__?.[spec];if(!mod)throw new Error('Missing main host module bridge: '+spec);return mod;}return __cherryOrigRequire(id);},__cherryOrigRequire);"

export default defineConfig({
  main: {
    plugins: [
      mainDomainHostRedirectPlugin(domain),
      mainDomainGuardPlugin(domain),
      ...(process.env.CHERRY_RELEASE_JS_ONLY === 'true' ? sentrySourceMapPlugins(outDir) : [])
    ],
    resolve: {
      alias: [
        ...Object.entries(mainResolveAlias)
          .filter(([find]) => !['@main', '@application', '@logger', '@data'].includes(find))
          .map(([find, replacement]) => ({ find, replacement })),
        { find: /^moment$/, replacement: 'moment/moment.js' }
      ]
    },
    build: {
      externalizeDeps: {
        include: mainExternalModules
      },
      emptyOutDir: true,
      outDir,
      lib: {
        entry: resolve(__dirname, domain.entry)
      },
      rolldownOptions: {
        experimental: {
          nativeMagicString: true
        },
        output: {
          format: 'cjs',
          entryFileNames: domain.fileName,
          inlineDynamicImports: true,
          comments: isProd ? { legal: false } : undefined,
          banner: hostBridgeBanner
        },
        onwarn(warning, warn) {
          if (warning.code === 'COMMONJS_VARIABLE_IN_ESM') return
          warn(warning)
        }
      },
      sourcemap: sourceMapUploadEnabled ? 'hidden' : false
    }
  }
})

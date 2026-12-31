import { readdirSync, readFileSync } from 'fs'
import { createRequire } from 'node:module'
import { join, posix, resolve } from 'path'

import { sentryVitePlugin } from '@sentry/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { CodeInspectorPlugin } from 'code-inspector-plugin'
import { defineConfig, type UserConfig } from 'electron-vite'
import { visualizer } from 'rollup-plugin-visualizer'
import type { Plugin } from 'vite'

// Import attributes are not supported by the current Electron config loader.
// import pkg from './package.json' assert { type: 'json' }
import pkg from './package.json'
import { buildFlatContractCss } from './packages/ui/scripts/build-theme-css'
import { chunkExportGuardPlugin } from './scripts/checkChunkExports'
import { claudeCodeBinaryManifest } from './scripts/claudeCodeBinaryManifest'
import { uiContractPlugin } from './scripts/uiContract/vitePlugin'
import {
  buildLocalAgentAvatarAssets,
  listLocalAgentAvatarSourceFiles,
  REMOTE_AGENT_AVATAR_ASSET_DIR
} from './src/main/services/remoteAccess/localAgentAvatarAssets'

const { buildSelectionPanel, sourcePath: selectionPanelSource } = createRequire(import.meta.url)(
  './native/selection-panel/build'
)

const { buildExternalApp, sourceFiles: externalAppSources } = createRequire(import.meta.url)(
  './native/external-app/build.cjs'
)
const { buildTerminalScope, sourceFiles: terminalScopeSources } = createRequire(import.meta.url)(
  './native/terminal-scope/build.cjs'
)

const visualizerPlugin = (type: 'renderer' | 'main') => {
  return process.env[`VISUALIZER_${type.toUpperCase()}`] ? [visualizer({ open: true })] : []
}

const isDev = process.env.NODE_ENV === 'development'
const isProd = process.env.NODE_ENV === 'production'

const SENTRY_UPLOAD_ENV_KEYS = ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT'] as const

export function resolveSentryBuildSettings(env: NodeJS.ProcessEnv) {
  const sourceMapUploadEnabled = env.NODE_ENV === 'production' && env.SENTRY_SOURCE_MAP_UPLOAD === 'true'
  const missingUploadEnv = sourceMapUploadEnabled ? SENTRY_UPLOAD_ENV_KEYS.filter((key) => !env[key]?.trim()) : []

  if (missingUploadEnv.length > 0) {
    throw new Error(`Sentry production builds require: ${missingUploadEnv.join(', ')}`)
  }

  return { sourceMapUploadEnabled }
}

const rendererEdition = 'global'
const { sourceMapUploadEnabled } = resolveSentryBuildSettings(process.env)
const sentrySourceMap = sourceMapUploadEnabled ? ('hidden' as const) : isDev
const STANDARD_OUTPUT_DIRS = new Set(['main', 'preload', 'renderer', 'utility-process'])

export const sentrySourceMapPlugins = (outputDirectoryOrPath: string) => {
  const dir = STANDARD_OUTPUT_DIRS.has(outputDirectoryOrPath) ? `./out/${outputDirectoryOrPath}` : outputDirectoryOrPath
  const normalizedDir = dir.replace(/\\/g, '/').replace(/\/+$/, '')
  return sourceMapUploadEnabled
    ? sentryVitePlugin({
        authToken: process.env.SENTRY_AUTH_TOKEN,
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        telemetry: false,
        release: {
          inject: false,
          create: false,
          finalize: false,
          setCommits: false
        },
        sourcemaps: {
          filesToDeleteAfterUpload: `${normalizedDir}/**/*.map`
        }
      })
    : []
}

// `dependencies` stay external and ship whole; everything else is bundled. Only R1–R4 packages
// belong there: see "Main-Process Dependencies" in CLAUDE.md.
const mainExternalDependencies = [
  ...Object.keys(pkg.dependencies),
  // optionalDependencies too: platform-gated natives (e.g. node-mac-permissions) are real import
  // targets, not napi sub-packages, so rollup would fail on the .node; production keeps them installed.
  ...Object.keys(pkg.optionalDependencies ?? {})
]
export const mainExternalModules = ['bufferutil', 'utf-8-validate', 'electron', ...mainExternalDependencies]

export const isMainExternalModule = (id: string) => {
  return mainExternalModules.some((moduleId) => id === moduleId || id.startsWith(`${moduleId}/`))
}

// Ships the flat theme contract next to the main bundle so mini apps can be served
// `assets/miniAppTheme.css`. Built in-process: nothing in the app pipeline runs the ui package build.
const miniAppThemeAssetPlugin = (): Plugin => ({
  name: 'cherry-mini-app-theme-asset',
  // The sources live outside the main bundle's module graph, so `electron-vite dev` would
  // serve a stale `miniAppTheme.css` after a token edit. Registered in `buildStart` because
  // `addWatchFile` is a build-phase call — it is not available from `generateBundle`.
  buildStart() {
    const stylesDir = resolve('packages/ui/src/styles')
    for (const name of readdirSync(stylesDir, { recursive: true, encoding: 'utf8' })) {
      if (name.endsWith('.css')) this.addWatchFile(join(stylesDir, name))
    }
  },
  async generateBundle() {
    let source: string
    try {
      source = await buildFlatContractCss()
    } catch (error) {
      return this.error(`failed to build assets/miniAppTheme.css: ${error instanceof Error ? error.message : error}`)
    }
    this.emitFile({ type: 'asset', fileName: 'assets/miniAppTheme.css', source })
  }
})

const commandParserAssetsPlugin = (): Plugin => ({
  name: 'cherry-command-parser-assets',
  apply: 'build',
  buildStart() {
    const require = createRequire(import.meta.url)
    for (const filename of ['tree-sitter.wasm', 'tree-sitter-bash.wasm', 'tree-sitter-powershell.wasm']) {
      const source = readFileSync(require.resolve(`@vscode/tree-sitter-wasm/wasm/${filename}`))
      this.emitFile({ type: 'asset', fileName: `assets/command-parsers/${filename}`, source })
    }
  }
})

const remoteAgentAvatarsPlugin = (): Plugin => ({
  name: 'cherry-remote-agent-avatars',
  buildStart() {
    for (const file of listLocalAgentAvatarSourceFiles(resolve('packages/ui/icons'))) {
      this.addWatchFile(file)
    }
  },
  async generateBundle() {
    const { manifest, assets } = await buildLocalAgentAvatarAssets(resolve('packages/ui/icons'))
    this.emitFile({
      type: 'asset',
      fileName: `${REMOTE_AGENT_AVATAR_ASSET_DIR}/manifest.json`,
      source: JSON.stringify(manifest)
    })
    for (const [digest, source] of assets) {
      this.emitFile({ type: 'asset', fileName: `${REMOTE_AGENT_AVATAR_ASSET_DIR}/${digest}.webp`, source })
    }
  }
})

/** Shared with the utility-process entries build, which must resolve identically. */
export const mainResolveAlias = {
  '@main': resolve('src/main'),
  '@application': resolve('src/main/core/application/Application'),
  '@data': resolve('src/main/data'),
  '@shared': resolve('src/shared'),
  '@logger': resolve('src/main/core/logger/LoggerService'),
  '@cherrystudio/ai-core/provider': resolve('packages/aiCore/src/core/providers'),
  '@cherrystudio/ai-core/built-in/plugins': resolve('packages/aiCore/src/core/plugins/built-in'),
  '@cherrystudio/ai-core': resolve('packages/aiCore/src'),
  '@cherrystudio/model-runtime/host': resolve('packages/model-runtime/src/host.ts'),
  '@cherrystudio/model-runtime/errors': resolve('packages/model-runtime/src/errors.ts'),
  '@cherrystudio/model-runtime/usage': resolve('packages/model-runtime/src/usage.ts'),
  '@cherrystudio/model-runtime/tools': resolve('packages/model-runtime/src/tools.ts'),
  '@cherrystudio/model-runtime/wire': resolve('packages/model-runtime/src/wire.ts'),
  '@cherrystudio/model-runtime/middlewares': resolve('packages/model-runtime/src/middlewares.ts'),
  '@cherrystudio/model-runtime/providers': resolve('packages/model-runtime/src/providers.ts'),
  '@cherrystudio/model-runtime/providers-cloud': resolve('packages/model-runtime/src/providers-cloud.ts'),
  '@cherrystudio/model-runtime/types': resolve('packages/model-runtime/src/types.ts'),
  '@cherrystudio/model-runtime/route': resolve('packages/model-runtime/src/route.ts'),
  '@cherrystudio/model-runtime/routing': resolve('packages/model-runtime/src/routing.ts'),
  '@cherrystudio/model-runtime/retry': resolve('packages/model-runtime/src/retry.ts'),
  '@cherrystudio/model-runtime/runtime': resolve('packages/model-runtime/src/runtime.ts'),
  '@cherrystudio/model-runtime': resolve('packages/model-runtime/src/index.ts'),
  '@cherrystudio/ai-sdk-provider': resolve('packages/ai-sdk-provider/src'),
  '@cherrystudio/cherry-avatar': resolve('packages/cherry-avatar/src/index.ts'),
  '@cherrystudio/provider-registry/data': resolve('packages/provider-registry/src/bundled-catalog'),
  '@cherrystudio/provider-registry/node': resolve('packages/provider-registry/src/registry-loader'),
  '@cherrystudio/provider-registry': resolve('packages/provider-registry/src'),
  '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
  '@cherrystudio/web-search/providers/zhipu': resolve('packages/web-search/src/providers/zhipu.ts'),
  '@cherrystudio/web-search/providers/tavily': resolve('packages/web-search/src/providers/tavily.ts'),
  '@cherrystudio/web-search/providers/searxng': resolve('packages/web-search/src/providers/searxng.ts'),
  '@cherrystudio/web-search/providers/exa': resolve('packages/web-search/src/providers/exa.ts'),
  '@cherrystudio/web-search/providers/exa-mcp': resolve('packages/web-search/src/providers/exaMcp.ts'),
  '@cherrystudio/web-search/providers/bocha': resolve('packages/web-search/src/providers/bocha.ts'),
  '@cherrystudio/web-search/providers/stepfun': resolve('packages/web-search/src/providers/stepfun.ts'),
  '@cherrystudio/web-search/providers/querit': resolve('packages/web-search/src/providers/querit.ts'),
  '@cherrystudio/web-search/providers/jina': resolve('packages/web-search/src/providers/jina.ts'),
  '@cherrystudio/web-search/providers/firecrawl': resolve('packages/web-search/src/providers/firecrawl.ts'),
  '@cherrystudio/web-search/providers/crawl4ai': resolve('packages/web-search/src/providers/crawl4ai.ts'),
  '@cherrystudio/web-search/providers/parallel': resolve('packages/web-search/src/providers/parallel.ts'),
  '@cherrystudio/web-search/providers/serply': resolve('packages/web-search/src/providers/serply.ts'),
  '@cherrystudio/web-search/providers/yuanbao': resolve('packages/web-search/src/providers/yuanbao.ts'),
  '@cherrystudio/web-search/providers/deepseek': resolve('packages/web-search/src/providers/deepseek.ts'),
  '@cherrystudio/web-search/providers/desearch': resolve('packages/web-search/src/providers/desearch.ts'),
  '@cherrystudio/web-search/providers/searchapi': resolve('packages/web-search/src/providers/searchapi.ts'),
  '@cherrystudio/web-search/providers/serpapi': resolve('packages/web-search/src/providers/serpapi.ts'),
  '@cherrystudio/web-search/providers/serpkite': resolve('packages/web-search/src/providers/serpkite.ts'),
  '@cherrystudio/web-search/tools/config': resolve('packages/web-search/src/tools/config.ts'),
  '@cherrystudio/web-search/tools/url-filter': resolve('packages/web-search/src/tools/urlFilter.ts'),
  '@cherrystudio/web-search/tools/content': resolve('packages/web-search/src/tools/content.ts'),
  '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts'),
  '@cherrystudio/protocol/domain/agent-session': resolve('packages/protocol/src/domain/agentSession.ts'),
  '@cherrystudio/protocol/domain/command-target': resolve('packages/protocol/src/domain/commandTarget.ts'),
  '@cherrystudio/protocol/domain/entity': resolve('packages/protocol/src/domain/entity.ts'),
  '@cherrystudio/protocol/domain/plugin-event': resolve('packages/protocol/src/domain/pluginEvent.ts'),
  '@cherrystudio/plugin-sdk/build': resolve('packages/plugin-sdk/src/shared/hostImports.ts'),
  '@cherrystudio/plugin-sdk/gen-ui/jsx-dev-runtime': resolve('packages/plugin-sdk/src/server/genUi.ts'),
  '@cherrystudio/plugin-sdk/gen-ui/jsx-runtime': resolve('packages/plugin-sdk/src/server/genUi.ts'),
  '@cherrystudio/plugin-sdk/gen-ui': resolve('packages/plugin-sdk/src/server/genUi.ts'),
  '@cherrystudio/plugin-sdk/server/agent': resolve('packages/plugin-sdk/src/server/agent/index.ts'),
  '@cherrystudio/plugin-sdk/server': resolve('packages/plugin-sdk/src/server/index.ts'),
  '@cherrystudio/plugin-sdk/api': resolve('packages/plugin-sdk/src/api/index.ts'),
  '@cherrystudio/plugin-sdk': resolve('packages/plugin-sdk/src/shared/index.ts'),
  '@test-mocks': resolve('tests/__mocks__'),
  '@test-helpers': resolve('tests/helpers')
}

// Emit opted-in module workers as renderer entries so both can import the same grammars and WASM.
export const rendererWorkerEntriesPlugin = (): Plugin => {
  const prefix = '\0cherry-worker-url:'
  const vitePreload = '\0vite/preload-helper.js'
  const sharedPreload = '\0cherry-preload-helper'

  return {
    name: 'cherry-renderer-worker-entries',
    apply: 'build',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (source === vitePreload && importer !== sharedPreload) return sharedPreload
      if (!source.endsWith('.worker.ts?worker&url')) return
      const worker = await this.resolve(source.slice(0, -'?worker&url'.length), importer)
      return worker ? prefix + worker.id : null
    },
    load(id) {
      // The same chunk can run in a page or a worker. Vite's helper needs document
      // for preloading and window for reporting rejected imports, even with no deps.
      if (id === sharedPreload) {
        return `import { __vitePreload as preload } from ${JSON.stringify(vitePreload)}
          export const __vitePreload = typeof document === 'undefined' ? load => load() : preload`
      }
      if (!id.startsWith(prefix)) return
      const ref = this.emitFile({ type: 'chunk', id: id.slice(prefix.length) })
      return `export default import.meta.ROLLUP_FILE_URL_${ref}`
    }
  }
}

const releaseMetadataPlugin = (): Plugin => {
  const { readReleaseMetadata, renderReleaseMetadataScript } = createRequire(import.meta.url)(
    './scripts/release/release-metadata.js'
  ) as {
    readReleaseMetadata: (rootDir: string) => unknown
    renderReleaseMetadataScript: (metadata: unknown) => string
  }

  return {
    name: 'cherry-release-metadata',
    configureServer(server) {
      server.middlewares.use('/release-metadata.js', (_req, res) => {
        const script = renderReleaseMetadataScript(readReleaseMetadata(__dirname))
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        res.end(script)
      })
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const normalizedPath = ctx.path.startsWith('/') ? ctx.path : `/${ctx.path}`
        const fromDir = posix.dirname(normalizedPath)
        const src = posix.relative(fromDir, '/release-metadata.js')
        return [{ tag: 'script', attrs: { src }, injectTo: 'head-prepend' }]
      }
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'release-metadata.js',
        source: renderReleaseMetadataScript(readReleaseMetadata(__dirname))
      })
    }
  }
}

const singleBuildTarget = process.env.CHERRY_BUILD_TARGETS?.trim()
const mainOutDir =
  singleBuildTarget === 'main' && process.env.CHERRY_BUILD_OUT_DIR
    ? resolve(process.env.CHERRY_BUILD_OUT_DIR)
    : undefined
const preloadOutDir =
  singleBuildTarget === 'preload' && process.env.CHERRY_BUILD_OUT_DIR
    ? resolve(process.env.CHERRY_BUILD_OUT_DIR)
    : undefined
const rendererOutDir =
  singleBuildTarget === 'renderer' && process.env.CHERRY_BUILD_OUT_DIR
    ? resolve(process.env.CHERRY_BUILD_OUT_DIR)
    : undefined

// Build the windows that share document previews in the same module graph.
const RENDERER_MAIN_INPUTS = {
  index: resolve(__dirname, 'src/renderer/windows/main/index.html'),
  subWindow: resolve(__dirname, 'src/renderer/windows/subWindow/index.html'),
  quickAssistant: resolve(__dirname, 'src/renderer/windows/quickAssistant/index.html'),
  selectionAction: resolve(__dirname, 'src/renderer/windows/selection/action/index.html'),
  selectionAgent: resolve(__dirname, 'src/renderer/windows/selection/agent/index.html')
}
const RENDERER_AUX_INPUTS = {
  selectionToolbar: resolve(__dirname, 'src/renderer/windows/selection/toolbar/index.html'),
  selectionCapsule: resolve(__dirname, 'src/renderer/windows/selection/capsule/index.html'),
  databaseUpgrade: resolve(__dirname, 'src/renderer/windows/databaseUpgrade/index.html'),
  legacyUpgrade: resolve(__dirname, 'src/renderer/windows/legacyUpgrade/index.html'),
  userDataRelocation: resolve(__dirname, 'src/renderer/windows/userDataRelocation/index.html'),
  screenshot: resolve(__dirname, 'src/renderer/windows/screenshot/index.html')
}
const rendererGroup = process.env.CHERRY_RENDERER_GROUP?.trim()
if (rendererGroup && rendererGroup !== 'main' && rendererGroup !== 'aux') {
  throw new Error(`Invalid CHERRY_RENDERER_GROUP: ${rendererGroup}`)
}
const rendererInput =
  rendererGroup === 'main'
    ? RENDERER_MAIN_INPUTS
    : rendererGroup === 'aux'
      ? RENDERER_AUX_INPUTS
      : { ...RENDERER_MAIN_INPUTS, ...RENDERER_AUX_INPUTS }

const selectionPanelPlugin = (): Plugin => ({
  name: 'cherry-selection-panel',
  buildStart() {
    this.addWatchFile(selectionPanelSource)
    if (process.env.CHERRY_RELEASE_JS_ONLY !== 'true') buildSelectionPanel()
  }
})

const externalAppPlugin = (): Plugin => ({
  name: 'cherry-external-app',
  apply: 'build',
  buildStart() {
    for (const file of externalAppSources) this.addWatchFile(file)
    if (process.env.CHERRY_RELEASE_JS_ONLY !== 'true') buildExternalApp()
  }
})

const allConfigs: UserConfig = {
  main: {
    define: {
      __APP_EDITION__: JSON.stringify(rendererEdition),
      __CLAUDE_CODE_BINARY_MANIFEST__: JSON.stringify(claudeCodeBinaryManifest(__dirname))
    },
    plugins: [
      selectionPanelPlugin(),
      externalAppPlugin(),
      chunkExportGuardPlugin(),
      {
        name: 'cherry-terminal-scope',
        buildStart() {
          for (const file of terminalScopeSources) this.addWatchFile(file)
          if (process.env.CHERRY_RELEASE_JS_ONLY !== 'true') buildTerminalScope()
        }
      },
      miniAppThemeAssetPlugin(),
      commandParserAssetsPlugin(),
      remoteAgentAvatarsPlugin(),
      ...visualizerPlugin('main'),
      ...sentrySourceMapPlugins(mainOutDir ?? 'main')
    ],
    resolve: {
      alias: [
        ...Object.entries(mainResolveAlias).map(([find, replacement]) => ({ find, replacement })),
        // file-stream-rotator requires Moment's callable CommonJS export, not its ESM namespace.
        { find: /^moment$/, replacement: 'moment/moment.js' }
      ]
    },
    build: {
      ...(mainOutDir ? { outDir: mainOutDir, emptyOutDir: true } : {}),
      externalizeDeps: {
        include: mainExternalModules
      },
      lib: { entry: resolve(__dirname, 'src/main/main.ts') },
      rolldownOptions: {
        experimental: {
          nativeMagicString: true
        },
        output: {
          manualChunks: (id) => {
            // conf removes its containing file from require.cache; isolate it so the app entry stays cached.
            if (id.includes('/node_modules/conf/')) return 'electron-store-conf'
            // rolldown drops this chunk's named exports when it merges with a re-export-only
            // facade chunk, leaving createOpenAI undefined at runtime. Keep it alone.
            if (id.includes('/node_modules/@ai-sdk/openai/')) return 'ai-sdk-openai'
            return undefined
          },
          // Keep function/class names under oxc minification for bundled Node deps that inspect constructor.name.
          keepNames: true,
          comments: isProd ? { legal: false } : undefined
        },
        onwarn(warning, warn) {
          if (warning.code === 'COMMONJS_VARIABLE_IN_ESM') return
          warn(warning)
        }
      },
      minify: isProd ? 'oxc' : false,
      sourcemap: sentrySourceMap
    },
    optimizeDeps: {
      noDiscovery: isDev
    }
  },
  preload: {
    plugins: [...sentrySourceMapPlugins(preloadOutDir ?? 'preload')],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
        '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts')
      }
    },
    build: {
      ...(preloadOutDir ? { outDir: preloadOutDir, emptyOutDir: true } : {}),
      /**
       * @quirk electron-sandbox-preload-bundle: Enable isolatedEntries and disable externalization for preload bundles
       * @why Sandboxed external-site webview preloads cannot require() externalized node_modules (such as zod) or shared chunks at runtime in Electron
       * @revisit Permanent Electron sandboxed preload restriction; keep verified by preload-sandbox.test.ts
       */
      externalizeDeps: false,
      isolatedEntries: true,
      minify: isProd ? 'oxc' : false,
      sourcemap: sentrySourceMap,
      rolldownOptions: {
        experimental: {
          nativeMagicString: true
        },
        // Unlike renderer which auto-discovers entries from HTML files,
        // preload requires explicit entry point configuration for multiple scripts
        input: {
          preload: resolve(__dirname, 'src/preload/preload.ts'),
          databaseUpgrade: resolve(__dirname, 'src/preload/databaseUpgrade.ts'),
          simplest: resolve(__dirname, 'src/preload/simplest.ts'), // Minimal preload
          webview: resolve(__dirname, 'src/preload/webview.ts'), // Site `<webview>` guests
          miniAppBridge: resolve(__dirname, 'src/preload/miniAppBridge.ts'), // Local mini app guests (`window.cherry`)
          mcpAppGuest: resolve(__dirname, 'src/preload/mcpAppGuest.ts')
        },
        external: ['electron'],
        output: {
          keepNames: true,
          entryFileNames: '[name].js',
          format: 'cjs'
        }
      }
    }
  },
  renderer: {
    define: {
      __APP_EDITION__: JSON.stringify(rendererEdition),
      __CHERRY_EXTERNAL_UI_ICONS__: JSON.stringify(process.env.CHERRY_EXTERNAL_UI_ICONS === 'true')
    },
    plugins: [
      rendererWorkerEntriesPlugin(),
      releaseMetadataPlugin(),
      uiContractPlugin(),
      ...(rendererGroup === 'aux'
        ? []
        : [
            tanstackRouter({
              target: 'react',
              autoCodeSplitting: true,
              routesDirectory: resolve('src/renderer/routes'),
              generatedRouteTree: resolve('src/renderer/routeTree.gen.ts')
            })
          ]),
      tailwindcss(),
      react(),
      ...(isDev ? [CodeInspectorPlugin({ bundler: 'vite' })] : []), // 只在开发环境下启用 CodeInspectorPlugin
      ...visualizerPlugin('renderer'),
      ...sentrySourceMapPlugins(rendererOutDir ?? 'renderer')
    ],
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer'),
        '@shared': resolve('src/shared'),
        '@logger': resolve('src/renderer/services/LoggerService'),
        '@data': resolve('src/renderer/data'),
        '@cherrystudio/ai-core/provider': resolve('packages/aiCore/src/core/providers'),
        '@cherrystudio/ai-core/built-in/plugins': resolve('packages/aiCore/src/core/plugins/built-in'),
        '@cherrystudio/ai-core': resolve('packages/aiCore/src'),
        '@cherrystudio/extension-table-plus': resolve('packages/extension-table-plus/src'),
        '@cherrystudio/ai-sdk-provider': resolve('packages/ai-sdk-provider/src'),
        '@cherrystudio/model-runtime/host': resolve('packages/model-runtime/src/host.ts'),
        '@cherrystudio/model-runtime/errors': resolve('packages/model-runtime/src/errors.ts'),
        '@cherrystudio/model-runtime/usage': resolve('packages/model-runtime/src/usage.ts'),
        '@cherrystudio/model-runtime/tools': resolve('packages/model-runtime/src/tools.ts'),
        '@cherrystudio/model-runtime/wire': resolve('packages/model-runtime/src/wire.ts'),
        '@cherrystudio/model-runtime/middlewares': resolve('packages/model-runtime/src/middlewares.ts'),
        '@cherrystudio/model-runtime/providers': resolve('packages/model-runtime/src/providers.ts'),
        '@cherrystudio/model-runtime/providers-cloud': resolve('packages/model-runtime/src/providers-cloud.ts'),
        '@cherrystudio/model-runtime/types': resolve('packages/model-runtime/src/types.ts'),
        '@cherrystudio/model-runtime/route': resolve('packages/model-runtime/src/route.ts'),
        '@cherrystudio/model-runtime/routing': resolve('packages/model-runtime/src/routing.ts'),
        '@cherrystudio/model-runtime/retry': resolve('packages/model-runtime/src/retry.ts'),
        '@cherrystudio/model-runtime/runtime': resolve('packages/model-runtime/src/runtime.ts'),
        '@cherrystudio/model-runtime': resolve('packages/model-runtime/src/index.ts'),
        '@cherrystudio/provider-registry/data': resolve('packages/provider-registry/src/bundled-catalog'),
        '@cherrystudio/provider-registry/node': resolve('packages/provider-registry/src/registry-loader'),
        '@cherrystudio/provider-registry': resolve('packages/provider-registry/src'),
        '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
        '@cherrystudio/web-search/providers/zhipu': resolve('packages/web-search/src/providers/zhipu.ts'),
        '@cherrystudio/web-search/providers/tavily': resolve('packages/web-search/src/providers/tavily.ts'),
        '@cherrystudio/web-search/providers/searxng': resolve('packages/web-search/src/providers/searxng.ts'),
        '@cherrystudio/web-search/providers/exa': resolve('packages/web-search/src/providers/exa.ts'),
        '@cherrystudio/web-search/providers/exa-mcp': resolve('packages/web-search/src/providers/exaMcp.ts'),
        '@cherrystudio/web-search/providers/bocha': resolve('packages/web-search/src/providers/bocha.ts'),
        '@cherrystudio/web-search/providers/stepfun': resolve('packages/web-search/src/providers/stepfun.ts'),
        '@cherrystudio/web-search/providers/querit': resolve('packages/web-search/src/providers/querit.ts'),
        '@cherrystudio/web-search/providers/jina': resolve('packages/web-search/src/providers/jina.ts'),
        '@cherrystudio/web-search/providers/firecrawl': resolve('packages/web-search/src/providers/firecrawl.ts'),
        '@cherrystudio/web-search/providers/crawl4ai': resolve('packages/web-search/src/providers/crawl4ai.ts'),
        '@cherrystudio/web-search/providers/parallel': resolve('packages/web-search/src/providers/parallel.ts'),
        '@cherrystudio/web-search/providers/serply': resolve('packages/web-search/src/providers/serply.ts'),
        '@cherrystudio/web-search/providers/deepseek': resolve('packages/web-search/src/providers/deepseek.ts'),
        '@cherrystudio/web-search/providers/desearch': resolve('packages/web-search/src/providers/desearch.ts'),
        '@cherrystudio/web-search/providers/searchapi': resolve('packages/web-search/src/providers/searchapi.ts'),
        '@cherrystudio/web-search/providers/serpapi': resolve('packages/web-search/src/providers/serpapi.ts'),
        '@cherrystudio/web-search/providers/serpkite': resolve('packages/web-search/src/providers/serpkite.ts'),
        '@cherrystudio/web-search/tools/config': resolve('packages/web-search/src/tools/config.ts'),
        '@cherrystudio/web-search/tools/url-filter': resolve('packages/web-search/src/tools/urlFilter.ts'),
        '@cherrystudio/web-search/tools/content': resolve('packages/web-search/src/tools/content.ts'),
        '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts'),
        '@cherrystudio/cherry-avatar': resolve('packages/cherry-avatar/src/index.ts'),
        '@cherrystudio/file-preview/core': resolve('packages/file-preview/src/core.ts'),
        '@cherrystudio/file-preview/react': resolve('packages/file-preview/src/react.ts'),
        '@cherrystudio/protocol/domain/agent-session': resolve('packages/protocol/src/domain/agentSession.ts'),
        '@cherrystudio/protocol/domain/command-target': resolve('packages/protocol/src/domain/commandTarget.ts'),
        '@cherrystudio/protocol/domain/entity': resolve('packages/protocol/src/domain/entity.ts'),
        '@cherrystudio/protocol/domain/plugin-event': resolve('packages/protocol/src/domain/pluginEvent.ts'),
        '@cherrystudio/protocol/ui/diff': resolve('packages/protocol/src/ui/diff.ts'),
        '@cherrystudio/protocol/ui/menu': resolve('packages/protocol/src/ui/menu.ts'),
        '@cherrystudio/protocol/ui/right-panel': resolve('packages/protocol/src/ui/rightPanel.ts'),
        '@cherrystudio/plugin-sdk/build': resolve('packages/plugin-sdk/src/shared/hostImports.ts'),
        '@cherrystudio/plugin-sdk/page': resolve('packages/plugin-sdk/src/page/index.ts'),
        '@cherrystudio/plugin-sdk/api': resolve('packages/plugin-sdk/src/api/index.ts'),
        '@cherrystudio/plugin-sdk': resolve('packages/plugin-sdk/src/shared/index.ts'),
        '@cherrystudio/ui/icons/providers': resolve('packages/ui/src/components/icons/providers'),
        '@cherrystudio/ui/icons': resolve('packages/ui/src/components/icons'),
        '@cherrystudio/ui': resolve('packages/ui/src'),
        '@test-mocks': resolve('tests/__mocks__'),
        '@test-helpers/renderer': resolve('tests/helpers/renderer')
      }
    },
    optimizeDeps: {
      exclude: ['pyodide'],
      include: ['@plantuml/mcp-js/engine.js', 'pdfjs-dist/build/pdf.worker.mjs', '@pierre/diffs/worker/worker.js'],
      rolldownOptions: {
        transform: {
          target: 'esnext' // for dev
        }
      }
    },
    worker: {
      format: 'es',
      // Vite bundles new Worker() entries separately. PDF.js checks Annotation by class name.
      rolldownOptions: {
        output: { keepNames: true }
      }
    },
    build: {
      ...(rendererOutDir ? { outDir: rendererOutDir, emptyOutDir: true } : {}),
      minify: isProd ? 'oxc' : false,
      sourcemap: sentrySourceMap,
      target: 'esnext', // for build
      rolldownOptions: {
        experimental: {
          nativeMagicString: true,
          lazyBarrel: true
        },
        input: rendererInput,
        onwarn(warning, warn) {
          if (warning.code === 'COMMONJS_VARIABLE_IN_ESM') return
          warn(warning)
        },
        output: {
          keepNames: true,
          comments: isProd ? { legal: false } : undefined,
          advancedChunks: {
            // Without this, groups recursively capture dependencies — React
            // itself ends up inside an icon bucket and every window preloads it.
            includeDependenciesRecursively: false,
            groups: [
              // Bucket per-icon lazy modules into mid-size chunks instead of one
              // tiny chunk per icon. Model icons only: they are reached solely
              // through the dynamic loaders, so the buckets stay off every
              // window's eager graph. Provider icons must NOT be grouped — a few
              // files statically import specific providers from
              // @cherrystudio/ui/icons/providers, and bucketing would chain
              // whole buckets of unrelated SVGs into those windows' first load.
              // Only the SVG component files (*.tsx) may match: each icon dir's
              // meta.ts is eagerly imported by the meta-catalogs.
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
  }
}

const ALLOWED_BUILD_TARGETS = new Set(['main', 'preload', 'renderer'] as const)
type BuildTarget = 'main' | 'preload' | 'renderer'

function selectConfigs(): UserConfig {
  const rawTargets = process.env.CHERRY_BUILD_TARGETS?.trim()
  if (!rawTargets) return allConfigs
  const selected: UserConfig = {}
  for (const part of rawTargets.split(',')) {
    const target = part.trim() as BuildTarget
    if (!ALLOWED_BUILD_TARGETS.has(target)) {
      throw new Error(`Invalid CHERRY_BUILD_TARGETS entry: ${target}`)
    }
    selected[target] = allConfigs[target] as never
  }
  return selected
}

export default defineConfig(selectConfigs())

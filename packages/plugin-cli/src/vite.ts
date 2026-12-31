import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { build, normalizePath, type Plugin, type UserConfig } from 'vite'

import { allowedImports, namespace, nativeEntries, officialPagePath, workerEntry } from '@cherrystudio/plugin-sdk/build'

/** Check contract provenance before bundling erases the source paths. */
export function cherryPlugin(): Plugin {
  let local: string
  const allowed = allowedImports('server')
  let contracts: Set<string>
  const contractFiles = new Map<string, string>()
  return {
    name: 'cherry-plugin',
    apply: 'build',
    enforce: 'pre',
    configResolved({ root, mode }) {
      if (mode !== 'server') throw new Error('Use --mode server for a Cherry plugin')
      local = normalizePath(realpathSync(root)) + '/'
      const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      contracts = new Set(Object.keys(dependencies ?? {}).map((name) => name + '/contract'))
      contractFiles.clear()
    },
    async resolveId(id, importer) {
      const parent = importer && contractFiles.get(importer)
      const entry = contracts.has(id)
      if (entry || (parent && id.startsWith('.'))) {
        const resolved = await this.resolve(id, importer, { skipSelf: true })
        if (!resolved) throw new Error(`Cannot resolve contract import: ${id}`)
        const directory = entry ? normalizePath(dirname(resolved.id)) + '/' : parent
        if (!directory || !resolved.id.startsWith(directory)) throw new Error(`Import outside contract: ${id}`)
        contractFiles.set(resolved.id, directory)
        return resolved
      }
      if (parent && id !== '@cherrystudio/plugin-sdk') throw new Error(`Unsupported contract import: ${id}`)
      if (allowed.has(id)) return { id, external: true }
      if (
        /^react(?:-dom)?(?:\/|$)/.test(id) ||
        isBuiltin(id) ||
        id.startsWith('node:') ||
        id.startsWith('@cherrystudio/')
      ) {
        throw new Error(`Unsupported server import: ${id}`)
      }
      return null
    },
    load(id) {
      if (contractFiles.has(id) || id.startsWith('\0')) return null
      if (
        id.includes('/node_modules/@cherrystudio/plugin-') ||
        (!id.startsWith(local) && !id.includes('/node_modules/'))
      ) {
        throw new Error(`Unexpected module outside plugin source: ${id}`)
      }
      return null
    }
  }
}

type PageEntry = string | { react: string }

export interface PluginEntries {
  server: string
  workers?: Readonly<Record<string, string>>
  /** A standalone script, or a module whose default export is a React component. */
  page?: PageEntry
}

/** Server imports are linked by the host. A Worker or WebView must bring its own dependencies. */
export function definePluginConfig({ server, workers = {}, page }: PluginEntries): UserConfig {
  let root: string
  const outDir = process.env.CHERRY_PLUGIN_OUT_DIR
  return {
    publicDir: false,
    envDir: false,
    plugins: [
      cherryPlugin(),
      {
        name: 'cherry-package',
        configResolved(config) {
          root = config.root
        },
        buildStart() {
          this.addWatchFile(join(root, 'plugin.json'))
          const assets = join(root, 'src/assets')
          if (existsSync(assets)) this.addWatchFile(assets)
        },
        async generateBundle() {
          const watch = (file: string) => this.addWatchFile(file)
          const emit = (fileName: string, source: string | Uint8Array) =>
            this.emitFile({ type: 'asset', fileName, source })
          const manifest = readFileSync(join(root, 'plugin.json'))
          const extension = JSON.parse(manifest.toString()).extensions[namespace]
          if (extension.native.server !== nativeEntries.server) this.error('Invalid server entry')
          emit('plugin.json', manifest)
          const assets = join(root, 'src/assets')
          if (existsSync(assets)) {
            for (const file of readdirSync(assets, { withFileTypes: true })) {
              if (file.isFile() && file.name.endsWith('.svg'))
                emit(namespace + '/assets/' + file.name, readFileSync(join(assets, file.name)))
            }
          }
          if (extension.workers?.protocol === 2) {
            const views = Array.isArray(extension.workers.views) ? extension.workers.views : []
            if (!views.length || views.length !== Object.keys(workers).length)
              this.error('Worker entries must match plugin.json')
            const seen = new Set<string>()
            for (const view of views) {
              const viewId = typeof view?.id === 'string' ? view.id : ''
              const entry = workerEntry(viewId)
              if (
                !/^[a-zA-Z][\w-]{0,95}$/.test(viewId) ||
                seen.has(viewId.toLowerCase()) ||
                !Object.hasOwn(workers, viewId) ||
                view.entry !== entry
              )
                this.error('No matching Worker entry for ' + viewId)
              seen.add(viewId.toLowerCase())
              emit(entry.slice(2), await buildBrowserEntry(root, workers[viewId], 'worker', watch))
            }
          } else {
            const declared = Object.keys(extension.workers ?? {}).filter((key) => key !== 'protocol')
            if (declared.length !== Object.keys(workers).length) this.error('Worker entries must match plugin.json')
            for (const slot of declared) {
              const entry = workerEntry(slot)
              if (!/^[\w-]+$/.test(slot) || !Object.hasOwn(workers, slot) || extension.workers[slot].entry !== entry)
                this.error('No matching Worker entry for ' + slot)
              emit(entry.slice(2), await buildBrowserEntry(root, workers[slot], 'worker', watch))
            }
          }
          if (page) emit(officialPagePath, await buildBrowserEntry(root, page, 'page', watch))
        }
      }
    ],
    build: {
      outDir: outDir ?? 'dist',
      emptyOutDir: !outDir,
      target: 'es2022',
      minify: false,
      lib: { entry: server, formats: ['es'], fileName: () => nativeEntries.server.slice(2) },
      rolldownOptions: { output: { codeSplitting: false } }
    }
  }
}

async function buildBrowserEntry(
  root: string,
  entry: PageEntry,
  kind: 'worker' | 'page',
  watch: (file: string) => void
) {
  const page = kind === 'page'
  const react = typeof entry !== 'string'
  const input = react ? 'virtual:cherry-react-page' : resolve(root, entry)
  const result = await build({
    root,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'error',
    plugins: [
      {
        name: 'cherry-browser-imports',
        enforce: 'pre',
        transform(_code, id) {
          if (!id.includes('/node_modules/') && !id.startsWith('\0')) watch(id.split('?')[0])
        },
        resolveId(id, importer) {
          if (react && id === input) return '\0' + input
          if (!importer || importer.includes('/node_modules/')) return null
          if (
            isBuiltin(id) ||
            id.startsWith('node:') ||
            /^@cherrystudio\/plugin-sdk\/(?:server|build)(?:\/|$)/.test(id)
          )
            this.error('Unsupported ' + kind + ' import: ' + id)
          return null
        },
        load(id) {
          if (!react || id !== '\0' + input) return
          return `import { createElement } from 'react'
            import { mountPage } from '@cherrystudio/plugin-sdk/page/react'
            import App from ${JSON.stringify(normalizePath(resolve(root, entry.react)))}
            mountPage(createElement(App))`
        }
      },
      page && (await import('@tailwindcss/vite')).default()
    ],
    resolve: { dedupe: ['react', 'react-dom'] },
    oxc: { jsx: { development: false } },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      target: 'es2022',
      cssCodeSplit: false,
      assetsInlineLimit: () => true,
      rolldownOptions: { input, output: { format: 'es', codeSplitting: false } }
    }
  })
  if (!('output' in result)) throw new Error('Expected a single browser bundle')
  const { output } = result
  const script = output.find((item) => item.type === 'chunk')
  const css = output.find((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
  if (
    !script?.code.trim() ||
    script.imports.length ||
    script.dynamicImports.length ||
    output.length !== (page && css ? 2 : 1)
  )
    throw new Error('Plugin ' + kind + ' must be self-contained')
  if (!page) return script.code
  const styles = css?.type === 'asset' ? String(css.source).replace(/<\/style/gi, '<\\/style') : ''
  // WebView documents have no base directory from which to load a leftover URL.
  for (const [, url] of styles.matchAll(/\burl\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    if (!/^(?:data:|#)/i.test(url)) throw new Error('Unresolved page asset: ' + url)
  }
  const code = script.code.replace(/<\/script/gi, '<\\/script')
  return (
    '<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>html,body,#root{height:100%;margin:0}' +
    styles +
    '</style></head><body><div id="root"></div>' +
    '<script type="module">' +
    code +
    '</script></body></html>'
  )
}

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { parseSync } from 'oxc-parser'
import type { InlineConfig } from 'vite'

import { namespace } from '../../src/main/features/plugins/package/official/contracts'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'

type Side = 'server' | 'ui'
type Manifest = ReturnType<typeof parseOfficialManifest>

const shared = ['@cherrystudio/plugin-sdk', '@cherrystudio/plugin-sdk/api']
const hostImports = {
  server: [
    ...shared,
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/agent',
    'node:child_process',
    'node:crypto',
    'node:fs',
    'node:fs/promises',
    'node:path',
    'node:string_decoder'
  ],
  ui: [
    ...shared,
    '@cherrystudio/plugin-sdk/ui',
    '@cherrystudio/plugin-sdk/ui/agent',
    '@cherrystudio/ui',
    'react',
    'react-dom',
    'react/jsx-runtime'
  ]
}

async function compile(options: InlineConfig) {
  const { build } = await import('vite')
  const result = await build({ configFile: false, publicDir: false, envDir: false, logLevel: 'error', ...options })
  return [result].flat().flatMap((output) => {
    if (!('output' in output)) throw new Error('Expected a one-shot build')
    return output.output
  })
}

async function bundle(root: string, side: Side, manifest: Manifest) {
  const { normalizePath } = await import('vite')
  const sourceRoot = normalizePath(root) + '/src/'
  const identity = normalizePath(join(root, 'src/identity.ts'))
  const external = new Set(hostImports[side])
  const { dependencies = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const contracts = new Set(
    Object.keys(dependencies)
      .filter((name) => /^@cherrystudio\/plugin-(?!sdk$)[a-z0-9-]+$/.test(name))
      .map((name) => name + '/contract')
  )
  const contractFiles = new Map<string, string>()
  const outputs = await compile({
    root,
    plugins: [
      {
        name: 'official-plugin-source',
        enforce: 'pre',
        async resolveId(id, importer) {
          // Follow the package export, then confine its relative imports to the same contract directory.
          const entry = contracts.has(id)
          const parent = importer && contractFiles.get(importer)
          if (!entry && !(parent && (id.startsWith('.') || id.startsWith('/')))) return null
          const resolved = await this.resolve(id, importer, { skipSelf: true })
          if (!resolved) throw new Error(`Cannot resolve contract import: ${id}`)
          const directory = entry ? normalizePath(dirname(resolved.id)) + '/' : parent
          if (!directory?.endsWith('/contract/') || !resolved.id.startsWith(directory)) {
            throw new Error(`Import outside contract: ${id}`)
          }
          contractFiles.set(resolved.id, directory)
          return resolved
        },
        load(id) {
          if (contractFiles.has(id)) return null
          if (
            !id.startsWith(sourceRoot) &&
            !id.startsWith('\0') &&
            (!id.includes('/node_modules/') || id.includes('/node_modules/@cherrystudio/plugin-'))
          ) {
            throw new Error(`Unexpected module outside plugin source: ${id}`)
          }
          if (id !== identity) return null
          return 'export const pluginIdentity = ' + JSON.stringify({ id: manifest.pluginId, version: manifest.version })
        }
      }
    ],
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      lib: { entry: join(root, 'src', side, 'index.ts'), formats: ['es'], fileName: () => 'index.mjs' },
      rolldownOptions: {
        external(id, importer) {
          if (importer && contractFiles.has(importer) && external.has(id) && id !== '@cherrystudio/plugin-sdk') {
            throw new Error(`Unsupported contract import: ${id}`)
          }
          if (external.has(id)) return true
          if (contracts.has(id)) return false
          if (isBuiltin(id) || id.startsWith('node:') || id.startsWith('@cherrystudio/')) {
            throw new Error(`Unsupported ${side} import: ${id}`)
          }
          return false
        },
        output: { codeSplitting: false }
      }
    }
  })
  const entry = outputs[0]
  if (
    outputs.length !== 1 ||
    entry?.type !== 'chunk' ||
    !entry.isEntry ||
    !entry.exports.includes('default') ||
    !entry.moduleIds.includes(identity)
  ) {
    throw new Error(`Expected one ${side} entry using src/identity.ts with a default export`)
  }
  // Computed import() calls are absent from the bundler's list of resolved dependencies.
  if (parseSync(entry.fileName, entry.code).module.dynamicImports.length) {
    throw new Error(`Unexpected dynamic import in ${side} output`)
  }
  for (const id of entry.imports) {
    if (!external.has(id)) throw new Error(`Unexpected external import: ${id}`)
  }
  return entry.code
}

async function styles(root: string, pluginId: string) {
  const { default: tailwindcss } = await import('@tailwindcss/vite')
  const outputs = await compile({
    root,
    plugins: [tailwindcss()],
    build: {
      write: false,
      minify: false,
      cssCodeSplit: true,
      cssMinify: false,
      lib: { entry: join(root, 'src/ui/styles.css'), formats: ['es'], fileName: () => 'styles.mjs' }
    }
  })
  const css = outputs.find((f) => f.fileName.endsWith('.css'))
  if (css?.type !== 'asset' || typeof css.source !== 'string') throw new Error('Expected plugin CSS')
  return `@scope ([data-cherry-plugin="${pluginId}"]) {\n${css.source}\n}\n`
}

/** Compile reviewed workspace source. The application never runs the builder on downloaded files. */
export async function buildPlugin(source: string, output: string) {
  const root = realpathSync(source)
  const raw = readFileSync(join(root, 'plugin.json'))
  const manifest = parseOfficialManifest(raw)
  const files = new Map<string, string | Buffer>([['plugin.json', raw]])
  for (const side of ['server', 'ui'] as const) {
    const path = manifest.extension.native[side]
    if (path) files.set(path.slice(2), await bundle(root, side, manifest))
  }
  if (manifest.extension.native.ui) files.set(`${namespace}/ui/styles.css`, await styles(root, manifest.pluginId))
  mkdirSync(dirname(resolve(output)), { recursive: true })
  mkdirSync(output)
  for (const [name, data] of files) {
    const path = join(output, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data, { flag: 'wx' })
  }
}

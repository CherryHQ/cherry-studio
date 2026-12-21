import * as child from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { parse, tokTypes } from 'acorn'
import { parse as parseCss } from 'postcss'

import { allowedImports, type HostModules, type PluginSide } from '@cherrystudio/plugin-sdk/build'

import { compilePluginFactory, type LinkedPluginModule } from '../../../../../shared/utils/officialPluginModule'
import { namespace } from './contracts'
import type { parseOfficialManifest } from './manifest'

/** The linker and server loader must expose exactly the same Node exports. */
export const serverNodeModules = {
  'node:child_process': child,
  'node:crypto': { randomUUID },
  'node:fs': { existsSync },
  'node:fs/promises': fs,
  'node:string_decoder': { StringDecoder },
  'node:path': path
} satisfies Record<Extract<keyof HostModules<'server'>, `node:${string}`>, object>

const nodeModules = new Map<string, object>(Object.entries(serverNodeModules))

/** Link only the flat ESM subset emitted by the builder. Never resolve a path or invoke a global module loader. */
export function linkPluginEntry(source: string, side: PluginSide): LinkedPluginModule {
  const allowed = allowedImports(side)
  const imports = new Set<number>()
  const program = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    onToken(token) {
      if (token.type === tokTypes._import) imports.add(token.start)
    }
  })
  const bindings: LinkedPluginModule['bindings'] = []
  let body = ''
  let cursor = 0
  let result: string | undefined
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      imports.delete(node.start)
      const from = node.source.value
      if (typeof from !== 'string' || !allowed.has(from) || node.attributes.length || !node.specifiers.length)
        throw new Error(`Unexpected external import: ${from}`)
      const host = nodeModules.get(from)
      for (const spec of node.specifiers) {
        const name =
          spec.type === 'ImportNamespaceSpecifier'
            ? null
            : spec.type === 'ImportDefaultSpecifier'
              ? 'default'
              : spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value)
        if (host && name !== null && !Object.hasOwn(host, name)) throw new Error(`Missing host export: ${from}/${name}`)
        bindings.push({ from, local: spec.local.name, name })
      }
    } else if (node.type === 'ExportNamedDeclaration' && !node.source && !node.declaration) {
      for (const { local, exported } of node.specifiers) {
        if (exported.type === 'Identifier' && exported.name === 'default' && local.type === 'Identifier')
          result = local.name
      }
    } else if (node.type === 'ExportDefaultDeclaration' && node === program.body.at(-1)) {
      result = source.slice(node.declaration.start, node.declaration.end)
    } else if (node.type.startsWith('Export')) throw new Error('Unsupported plugin export')
    else continue
    body += source.slice(cursor, node.start) + ';'
    cursor = node.end
  }
  if (imports.size) throw new Error('Unexpected dynamic import or import.meta')
  if (!result) throw new Error('Missing default plugin export')
  const entry = { bindings, body: body + source.slice(cursor) + '\nreturn (' + result + ')\n' }
  compilePluginFactory(entry)
  return entry
}

function checkScopedStyles(css: string, pluginId: string) {
  let root
  try {
    root = parseCss(css, { from: undefined })
  } catch (cause) {
    throw new Error('Expected scoped plugin CSS', { cause })
  }
  const [scope, extra] = root.nodes.filter((node) => node.type !== 'comment')
  if (
    extra ||
    scope?.type !== 'atrule' ||
    scope.name !== 'scope' ||
    !scope.nodes ||
    scope.params !== `([data-cherry-plugin="${pluginId}"])`
  ) {
    throw new Error('Expected scoped plugin CSS')
  }
}

/** Link completed entries without evaluating plugin code or consulting the author's build tool. */
export function linkOfficialEntries(
  manifest: ReturnType<typeof parseOfficialManifest>,
  files: Record<string, Uint8Array>
) {
  const decode = new TextDecoder('utf-8', { fatal: true })
  function link(side: PluginSide) {
    const path = manifest.extension.native[side]
    return path ? linkPluginEntry(decode.decode(files[path.slice(2)]), side) : undefined
  }
  const css = decode.decode(files[namespace + '/ui/styles.css'])
  if (css) checkScopedStyles(css, manifest.pluginId)
  return { server: link('server'), ui: link('ui'), css }
}

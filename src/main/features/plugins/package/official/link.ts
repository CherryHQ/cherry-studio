import { parse, tokTypes } from 'acorn'

import { allowedImports, type PluginSide } from '@cherrystudio/plugin-sdk/build'

import { compilePluginFactory, type LinkedPluginModule } from '../../../../../shared/utils/officialPluginModule'
import { namespace } from './contracts'
import type { parseOfficialManifest } from './manifest'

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
      for (const spec of node.specifiers) {
        const name =
          spec.type === 'ImportNamespaceSpecifier'
            ? null
            : spec.type === 'ImportDefaultSpecifier'
              ? 'default'
              : spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value)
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
  if (css && !css.startsWith(`@scope ([data-cherry-plugin="${manifest.pluginId}"]) {\n`)) {
    throw new Error('Expected scoped plugin CSS')
  }
  return { server: link('server'), ui: link('ui'), css }
}

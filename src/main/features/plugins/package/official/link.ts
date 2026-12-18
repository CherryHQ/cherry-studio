import { parse, tokTypes } from 'acorn'

import type { LinkedPluginModule } from '../../../../../shared/utils/officialPluginModule'

const shared = ['@cherrystudio/plugin-sdk', '@cherrystudio/plugin-sdk/api']
const hostImports = {
  server: [
    ...shared,
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/agent',
    'node:child_process',
    'node:fs/promises',
    'node:path'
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

export function allowedImports(side: keyof typeof hostImports, git: boolean) {
  const allowed = new Set(hostImports[side])
  if (git) allowed.add('@cherrystudio/plugin-vcs/contract')
  return allowed
}

/** Link only the flat ESM subset emitted by the builder. Never resolve a path or invoke a global module loader. */
export function linkPluginEntry(source: string, allowed: ReadonlySet<string>): LinkedPluginModule {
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
  return { bindings, body: body + source.slice(cursor) + '\nreturn (' + result + ')\n' }
}

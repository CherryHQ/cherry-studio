import { parse, type Program, tokTypes } from 'acorn'

import { allowedImports } from '@cherrystudio/plugin-sdk/build'

const allowed = allowedImports('server')

// A synchronous Function can reinterpret module syntax like `await (value)` as an ordinary call.
function rejectTopLevelAwait(program: Program) {
  const pending: unknown[] = [program]
  while (pending.length) {
    const node = pending.pop()
    if (!node || typeof node !== 'object') continue
    if ('type' in node) {
      if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      )
        continue
      if (
        node.type === 'AwaitExpression' ||
        (node.type === 'ForOfStatement' && 'await' in node && node.await) ||
        (node.type === 'VariableDeclaration' && 'kind' in node && node.kind === 'await using')
      )
        throw new SyntaxError('Unsupported top-level await')
    }
    for (const child of Object.values(node)) pending.push(child)
  }
}

/** Link only the flat ESM subset emitted by the builder. Never resolve a path or invoke a global module loader. */
export function parsePluginEntry(source: string, exportsByModule?: ReadonlyMap<string, ReadonlySet<string>>) {
  const imports = new Set<number>()
  const program = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    onToken(token) {
      if (token.type === tokTypes._import) imports.add(token.start)
    }
  })
  rejectTopLevelAwait(program)
  const bindings: Array<{ from: string; local: string; name: string | null }> = []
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
        if (name !== null && exportsByModule && !exportsByModule.get(from)?.has(name))
          throw new Error(`Missing host export: ${from}/${name}`)
        bindings.push({ from, local: spec.local.name, name })
      }
    } else if (node.type === 'ExportNamedDeclaration' && !node.source && !node.declaration) {
      for (const { local, exported } of node.specifiers) {
        if (exported.type === 'Identifier' && exported.name === 'default' && local.type === 'Identifier')
          result = local.name
      }
    } else if (node.type === 'ExportDefaultDeclaration' && node === program.body.at(-1)) {
      const declaration = node.declaration
      if ((declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') && declaration.id) {
        // Keep named declarations in module scope so earlier statements see the hoisted function.
        body += source.slice(cursor, node.start) + ';' + source.slice(declaration.start, declaration.end)
        cursor = node.end
        result = declaration.id.name
        continue
      }
      result = source.slice(declaration.start, declaration.end)
    } else if (node.type.startsWith('Export')) throw new Error('Unsupported plugin export')
    else continue
    body += source.slice(cursor, node.start) + ';'
    cursor = node.end
  }
  if (imports.size) throw new Error('Unexpected dynamic import or import.meta')
  if (!result) throw new Error('Missing default plugin export')
  return { bindings, body: body + source.slice(cursor) + '\nreturn (' + result + ')\n' }
}

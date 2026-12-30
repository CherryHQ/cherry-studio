import * as child from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as mcp from '@modelcontextprotocol/server'
import * as events from '@modelcontextprotocol/server/ext/events'
import * as skills from '@modelcontextprotocol/server/ext/skills'
import * as tasks from '@modelcontextprotocol/server/ext/tasks'
import { parse, type Program, tokTypes } from 'acorn'

import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import type { HostModules } from '@cherrystudio/plugin-sdk/build'
import * as genUi from '@cherrystudio/plugin-sdk/gen-ui'
import * as server from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'

import { compilePluginFactory, type LinkedPluginModule } from '../../../../../shared/utils/officialPluginModule'
import type { readOfficialArchive } from './archive'

/** The linker and server loader must expose exactly the same host modules and exports. */
export const serverHostModules = {
  '@cherrystudio/plugin-sdk': sdk,
  '@cherrystudio/plugin-sdk/gen-ui': genUi,
  '@cherrystudio/plugin-sdk/gen-ui/jsx-runtime': genUi,
  '@cherrystudio/plugin-sdk/gen-ui/jsx-dev-runtime': genUi,
  '@cherrystudio/plugin-sdk/api': api,
  '@cherrystudio/plugin-sdk/server': server,
  '@cherrystudio/plugin-sdk/server/agent': agent,
  '@modelcontextprotocol/server': mcp,
  '@modelcontextprotocol/server/ext/events': events,
  '@modelcontextprotocol/server/ext/skills': skills,
  '@modelcontextprotocol/server/ext/tasks': tasks,
  'node:child_process': child,
  'node:crypto': { createHash, randomBytes, randomUUID },
  'node:fs': { existsSync, realpathSync },
  'node:fs/promises': fs,
  'node:string_decoder': { StringDecoder },
  'node:os': { homedir, tmpdir },
  'node:path': path,
  'node:url': { fileURLToPath },
  'node:util': { promisify }
} satisfies HostModules<'server'>

const exportsByModule = new Map<string, Set<string>>(
  Object.entries(serverHostModules).map(([id, mod]) => [id, new Set(Object.getOwnPropertyNames(mod))] as const)
)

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
export function linkPluginEntry(source: string): LinkedPluginModule {
  const imports = new Set<number>()
  const program = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    onToken(token) {
      if (token.type === tokTypes._import) imports.add(token.start)
    }
  })
  rejectTopLevelAwait(program)
  const bindings: LinkedPluginModule['bindings'] = []
  let body = ''
  let cursor = 0
  let result: string | undefined
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      imports.delete(node.start)
      const from = node.source.value
      const names = typeof from === 'string' && exportsByModule.get(from)
      if (!names || node.attributes.length || !node.specifiers.length)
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
        if (name !== null && !names.has(name)) throw new Error(`Missing host export: ${from}/${name}`)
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
  const entry = { bindings, body: body + source.slice(cursor) + '\nreturn (' + result + ')\n' }
  compilePluginFactory(entry)
  return entry
}

export function linkOfficialServer({ manifest, files }: ReturnType<typeof readOfficialArchive>) {
  const path = manifest.extension.native.server.slice(2)
  return linkPluginEntry(new TextDecoder('utf-8', { fatal: true }).decode(files[path]))
}

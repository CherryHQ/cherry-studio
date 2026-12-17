import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from '@typescript-eslint/parser'

const root = fileURLToPath(new URL('../..', import.meta.url))
let owners

function signature(node) {
  const fields = node.type === 'TSInterfaceDeclaration' ? node.body.body : node.typeAnnotation?.members
  if (!fields || fields.length < 3 || fields.some((field) => field.type !== 'TSPropertySignature' || !field.key.name))
    return
  return fields
    .map((field) => field.key.name + (field.optional ? '?' : '') + ':' + field.typeAnnotation?.typeAnnotation.type)
    .sort()
    .join(',')
}

function protocolOwners() {
  if (owners) return owners
  owners = new Map()
  for (const file of globSync('packages/protocol/src/**/*.ts', { cwd: root })) {
    const { body } = parse(readFileSync(path.join(root, file), 'utf8'))
    for (const statement of body) {
      const declaration = statement.declaration
      if (!declaration?.id) continue
      const key = signature(declaration)
      if (key) owners.set(key, declaration.id.name)
    }
  }
  return owners
}

export const overrides = [
  {
    files: ['plugins/*/src/**/*.{ts,tsx}', 'packages/plugin-sdk/src/**/*.{ts,tsx}'],
    excludeFiles: ['**/__tests__/**', '**/*.test.*'],
    rules: { 'plugin-contract/contract-owner': 'error' }
  }
]

export default {
  meta: { name: 'plugin-contract' },
  rules: {
    'contract-owner': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const file = path.relative(root, context.filename).split(path.sep).join('/')
        const plugin = file.match(/^plugins\/([^/]+)\/src\//)?.[1]
        const api = file.startsWith('packages/plugin-sdk/src/api/')
        function checkType(node) {
          const key = signature(node)
          const owner = key && protocolOwners().get(key)
          if (owner)
            context.report({
              node,
              message: `Reuse the public ${owner} contract through the SDK instead of copying its fields.`
            })
        }
        function checkSource({ source }) {
          const spec = source?.value
          if (typeof spec !== 'string') return
          if (api) {
            const target = spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : ''
            if (
              !/^packages\/plugin-sdk\/src\/(api|shared)(?:\/|$)/.test(target) &&
              !spec.startsWith('@cherrystudio/protocol/domain/')
            ) {
              context.report({
                node: source,
                message: 'Host API contracts may only depend on API, shared primitives and protocol domain types.'
              })
            }
            return
          }
          if (!plugin) return
          const outside =
            spec.startsWith('.') &&
            !path.resolve(root, path.dirname(file), spec).startsWith(path.join(root, 'plugins', plugin) + path.sep)
          if (
            outside ||
            /^@(?:renderer|main|shared|preload|application|data|cherrystudio\/protocol)(?:\/|$)/.test(spec) ||
            /^@pierre\/diffs(?:\/|$)/.test(spec) ||
            /^@cherrystudio\/plugin-(?!sdk(?:\/|$))[^/]+(?!(?:\/contract)?$)(?:\/.*)?$/.test(spec)
          ) {
            context.report({
              node: source,
              message: 'Use public plugin contracts or the host DiffView. Do not reach into other implementations.'
            })
          }
        }
        return {
          TSInterfaceDeclaration: checkType,
          TSTypeAliasDeclaration: checkType,
          ImportDeclaration: checkSource,
          ExportNamedDeclaration: checkSource,
          ExportAllDeclaration: checkSource,
          ImportExpression: checkSource,
          TSImportType(node) {
            checkSource({ source: node.source ?? node.parameter ?? node.argument?.literal })
          },
          Literal(node) {
            if (
              plugin &&
              typeof node.value === 'string' &&
              /^builtin\.[\w-]+$/.test(node.value) &&
              node.value !== 'builtin.' + plugin
            )
              context.report({ node, message: 'Import the provider identity from its owning plugin contract.' })
          }
        }
      }
    }
  }
}

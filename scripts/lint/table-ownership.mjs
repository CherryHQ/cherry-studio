import path from 'node:path'

import { tableOwnershipBaseline } from './table-ownership-baseline.mjs'

export const PROTECTED_TABLE_OWNERS = {
  agentWorkspaceTable: 'src/main/data/services/AgentWorkspaceService.ts',
  agentSessionTable: 'src/main/data/services/AgentSessionService.ts',
  agentSessionMessageTable: 'src/main/data/services/AgentSessionMessageService.ts',
  agentTable: 'src/main/data/services/AgentService.ts',
  jobScheduleTable: 'src/main/data/services/JobScheduleService.ts',
  agentTaskConversationTable: 'src/main/data/services/AgentTaskConversationService.ts',
  pinTable: 'src/main/data/services/PinService.ts'
}

const WRITE_METHODS = new Set(['insert', 'update', 'delete'])
const ORDER_KEY_WRITE_HELPERS = new Set(['insertWithOrderKey', 'applyMoves'])
const SCHEMA_IMPORT_PATTERN =
  /(?:^@data\/db\/schemas(?:\/|$)|^@main\/data\/db\/schemas(?:\/|$)|(?:^|\/)db\/schemas(?:\/|$)|^\.\/schemas(?:\/|$))/
const ORDER_KEY_IMPORT_PATTERN = /(?:^@data\/services\/utils\/orderKey$|(?:^|\/)utils\/orderKey$)/

export const overrides = [
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [
      'src/main/data/db/seeding/**',
      'src/main/data/db/restore/**',
      'src/main/**/__tests__/**',
      'src/main/**/__mocks__/**',
      'src/main/**/*.test.*',
      'src/main/**/*.spec.*'
    ],
    rules: {
      'table-ownership/owner-only-write': 'error'
    }
  }
]

function importedSymbolName(specifier) {
  if (specifier.imported?.type === 'Identifier') return specifier.imported.name
  if (specifier.imported?.type === 'Literal' && typeof specifier.imported.value === 'string') {
    return specifier.imported.value
  }
  return undefined
}

export default {
  meta: { name: 'table-ownership' },
  rules: {
    'owner-only-write': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Restrict writes to protected core SQLite tables to their single owning data service.'
        },
        messages: {
          nonOwnerWrite:
            'Do not write to protected table "{{table}}" via `{{operation}}` outside its sole owner ({{owner}}). Route mutations through the owning service.'
        }
      },
      create(context) {
        const filename = path.relative(context.cwd, context.filename).split(path.sep).join('/')
        const remainingBaseline = [...(tableOwnershipBaseline[filename] ?? [])]
        const localTableBindings = new Map()
        const namespaceBindings = new Set()
        const orderKeyHelperBindings = new Map()
        const orderKeyNamespaces = new Set()

        function resolveProtectedTable(arg) {
          if (!arg) return undefined
          if (arg.type === 'Identifier') return localTableBindings.get(arg.name)
          if (
            arg.type === 'MemberExpression' &&
            !arg.computed &&
            arg.object?.type === 'Identifier' &&
            namespaceBindings.has(arg.object.name) &&
            arg.property?.type === 'Identifier' &&
            Object.hasOwn(PROTECTED_TABLE_OWNERS, arg.property.name)
          ) {
            return arg.property.name
          }
          return undefined
        }

        function checkWrite(node, tableName, operation) {
          if (!tableName) return
          const owner = PROTECTED_TABLE_OWNERS[tableName]
          if (!owner || filename === owner) return
          const baselineIndex = remainingBaseline.indexOf(tableName)
          if (baselineIndex >= 0) {
            remainingBaseline.splice(baselineIndex, 1)
            return
          }
          context.report({
            node,
            messageId: 'nonOwnerWrite',
            data: { table: tableName, operation, owner }
          })
        }

        return {
          ImportDeclaration(node) {
            if (node.importKind === 'type') return
            const source = node.source?.value
            if (typeof source !== 'string') return

            if (SCHEMA_IMPORT_PATTERN.test(source)) {
              for (const specifier of node.specifiers) {
                if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type') {
                  const imported = importedSymbolName(specifier)
                  if (imported && Object.hasOwn(PROTECTED_TABLE_OWNERS, imported)) {
                    localTableBindings.set(specifier.local.name, imported)
                  }
                } else if (specifier.type === 'ImportNamespaceSpecifier') {
                  namespaceBindings.add(specifier.local.name)
                }
              }
            }

            if (ORDER_KEY_IMPORT_PATTERN.test(source)) {
              for (const specifier of node.specifiers) {
                if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type') {
                  const imported = importedSymbolName(specifier)
                  if (imported && ORDER_KEY_WRITE_HELPERS.has(imported)) {
                    orderKeyHelperBindings.set(specifier.local.name, imported)
                  }
                } else if (specifier.type === 'ImportNamespaceSpecifier') {
                  orderKeyNamespaces.add(specifier.local.name)
                }
              }
            }
          },

          CallExpression(node) {
            const { callee } = node
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.property?.type === 'Identifier' &&
              WRITE_METHODS.has(callee.property.name)
            ) {
              const tableName = resolveProtectedTable(node.arguments[0])
              if (tableName) {
                checkWrite(node, tableName, `.${callee.property.name}()`)
              }
              return
            }

            if (callee.type === 'Identifier' && orderKeyHelperBindings.has(callee.name)) {
              const tableName = resolveProtectedTable(node.arguments[1])
              if (tableName) {
                checkWrite(node, tableName, `${orderKeyHelperBindings.get(callee.name)}()`)
              }
              return
            }

            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.object?.type === 'Identifier' &&
              orderKeyNamespaces.has(callee.object.name) &&
              callee.property?.type === 'Identifier' &&
              ORDER_KEY_WRITE_HELPERS.has(callee.property.name)
            ) {
              const tableName = resolveProtectedTable(node.arguments[1])
              if (tableName) {
                checkWrite(node, tableName, `${callee.property.name}()`)
              }
            }
          }
        }
      }
    }
  }
}

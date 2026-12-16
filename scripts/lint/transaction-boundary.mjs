export const overrides = [
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: ['src/main/**/__tests__/**', 'src/main/**/__mocks__/**', 'src/main/**/*.test.*'],
    rules: {
      'tx-boundary/no-ambient-db-in-tx': 'error'
    }
  },
  {
    files: ['src/main/data/services/ModelService.ts', 'src/main/data/services/ProviderRegistryService.ts'],
    rules: {
      'tx-boundary/no-ambient-db-in-tx': [
        'error',
        { followHelpers: true, databaseFreeMethods: ['resolveModel', 'resolveReasoningProfile'] }
      ]
    }
  }
]

export default {
  meta: { name: 'tx-boundary' },
  rules: {
    'no-ambient-db-in-tx': {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: {
              followHelpers: { type: 'boolean' },
              databaseFreeMethods: { type: 'array', items: { type: 'string' } }
            },
            additionalProperties: false
          }
        ],
        docs: {
          description: 'Disallow ambient database access in transaction methods and their same-class helpers.'
        },
        messages: {
          ambientDb:
            '"{{name}}" is reachable from `{{fn}}` and depends on DbService being ready. Use the `tx` parameter.',
          contextLookup: '`{{fn}}` must resolve supplied context without looking up another data service.',
          serviceEscape: '`{{name}}` is reachable from `{{fn}}`. Use a `*Tx` method or an explicit-context resolver.'
        }
      },
      create(context) {
        const { followHelpers = false, databaseFreeMethods = [] } = context.options[0] ?? {}
        const functions = new Map()
        const scopes = []
        const declaredName = (node) => {
          const parent = node.parent
          if (parent?.type === 'MethodDefinition' || parent?.type === 'Property') {
            return parent.key?.type === 'Identifier' ? parent.key.name : null
          }
          if (parent?.type === 'VariableDeclarator') {
            return parent.id?.type === 'Identifier' ? parent.id.name : null
          }
          return node.id?.type === 'Identifier' ? node.id.name : null
        }
        const enter = (node) => {
          const parent = scopes.at(-1)
          const classBody = node.parent?.type === 'MethodDefinition' ? node.parent.parent : parent?.classBody
          const scope = { name: declaredName(node), classBody, calls: [], members: [], children: [] }
          if (parent && parent.classBody === classBody) parent.children.push(scope)
          functions.set(node, scope)
          scopes.push(scope)
        }
        const exit = () => scopes.pop()

        const inspectCall = (node, fn) => {
          const { callee } = node
          if (callee.type === 'Identifier' && callee.name === 'getDataService' && databaseFreeMethods.includes(fn)) {
            return { node, messageId: 'contextLookup', data: { fn } }
          }
          if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
          const method = callee.property.name
          if (method === 'getDb') {
            return { node, messageId: 'ambientDb', data: { name: 'getDb()', fn } }
          }
          if (callee.object.type !== 'Identifier') return
          const receiver = callee.object.name
          if (receiver === 'application' && method === 'get' && node.arguments[0]?.value === 'DbService') {
            return { node, messageId: 'ambientDb', data: { name: "application.get('DbService')", fn } }
          }
          if (receiver === 'providerRegistryService' && ['resolveModel', 'resolveReasoningProfile'].includes(method))
            return
          if (receiver.endsWith('Service') && !method.endsWith('Tx')) {
            return { node, messageId: 'serviceEscape', data: { name: `${receiver}.${method}()`, fn } }
          }
        }

        return {
          FunctionDeclaration: enter,
          'FunctionDeclaration:exit': exit,
          FunctionExpression: enter,
          'FunctionExpression:exit': exit,
          ArrowFunctionExpression: enter,
          'ArrowFunctionExpression:exit': exit,
          CallExpression(node) {
            scopes.at(-1)?.calls.push(node)
          },
          MemberExpression(node) {
            if (node.object.type === 'ThisExpression' && node.property.type === 'Identifier') {
              scopes.at(-1)?.members.push(node.property.name)
            }
          },
          'Program:exit'() {
            const reported = new Set()
            for (const root of functions.values()) {
              if (!root.name?.endsWith('Tx') && !databaseFreeMethods.includes(root.name)) continue
              const visited = new Set()
              const visit = (scope) => {
                if (!scope || visited.has(scope)) return
                visited.add(scope)
                for (const call of scope.calls) {
                  const diagnostic = inspectCall(call, root.name)
                  if (diagnostic && !reported.has(call)) {
                    context.report(diagnostic)
                    reported.add(call)
                  }
                }
                for (const child of scope.children) visit(child)
                if (!followHelpers) return
                for (const name of scope.members) {
                  const method = scope.classBody?.body.find(
                    (member) =>
                      member.type === 'MethodDefinition' && member.key.type === 'Identifier' && member.key.name === name
                  )
                  if (method) visit(functions.get(method.value))
                }
              }
              visit(root)
            }
          }
        }
      }
    }
  }
}

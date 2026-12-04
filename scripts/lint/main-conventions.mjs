const wrappers = new Set([
  'ChainExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSSatisfiesExpression'
])

function expression(node) {
  while (node && wrappers.has(node.type)) node = node.expression
  return node
}

function propertyName(member) {
  if (!member || member.type !== 'MemberExpression') return undefined
  return member.computed ? member.property.value : member.property.name
}

function keyName(key, computed) {
  if (!key) return undefined
  if (computed) return key.type === 'Literal' ? key.value : undefined
  return key.type === 'Identifier' ? key.name : key.value
}

function isWindowManagerReceiver(node) {
  const obj = expression(node)
  if (!obj) return false
  if (obj.type === 'Identifier') return obj.name === 'windowManager' || obj.name === 'WindowManager'
  if (obj.type === 'MemberExpression') {
    const prop = propertyName(obj)
    return prop === 'windowManager' || prop === 'WindowManager'
  }
  if (
    obj.type === 'CallExpression' &&
    obj.callee?.type === 'MemberExpression' &&
    expression(obj.callee.object)?.name === 'application' &&
    propertyName(obj.callee) === 'get'
  ) {
    const arg = obj.arguments[0]
    return arg?.type === 'Literal' && (arg.value === 'WindowManager' || arg.value === 'WindowManagerService')
  }
  return false
}

export default {
  meta: { name: 'main-conventions' },
  rules: {
    'no-direct-app-get-path': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          directAppGetPath:
            "Use application.getPath('namespace.key', filename?) from @application instead of Electron's app.getPath()."
        }
      },
      create(context) {
        const appNames = new Set()
        const electronNamespaces = new Set()
        return {
          ImportDeclaration(node) {
            if (node.source.value !== 'electron') return
            for (const spec of node.specifiers) {
              if (spec.type === 'ImportSpecifier' && spec.imported.name === 'app') {
                appNames.add(spec.local.name)
              } else if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
                electronNamespaces.add(spec.local.name)
              }
            }
          },
          CallExpression(node) {
            const callee = expression(node.callee)
            if (callee?.type !== 'MemberExpression' || propertyName(callee) !== 'getPath') return
            const obj = expression(callee.object)
            if (obj?.type === 'Identifier' && appNames.has(obj.name)) {
              context.report({ node, messageId: 'directAppGetPath' })
              return
            }
            if (
              obj?.type === 'MemberExpression' &&
              propertyName(obj) === 'app' &&
              obj.object?.type === 'Identifier' &&
              electronNamespaces.has(obj.object.name)
            ) {
              context.report({ node, messageId: 'directAppGetPath' })
            }
          }
        }
      }
    },
    'no-direct-homedir': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          directHomedir: "Use application.getPath('sys.home') from @application instead of os.homedir()."
        }
      },
      create(context) {
        const homedirNames = new Set()
        const osNamespaces = new Set()
        return {
          ImportDeclaration(node) {
            if (node.source.value !== 'os' && node.source.value !== 'node:os') return
            for (const spec of node.specifiers) {
              if (spec.type === 'ImportSpecifier' && spec.imported.name === 'homedir') {
                homedirNames.add(spec.local.name)
              } else if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
                osNamespaces.add(spec.local.name)
              }
            }
          },
          CallExpression(node) {
            const callee = expression(node.callee)
            if (callee?.type === 'Identifier' && homedirNames.has(callee.name)) {
              context.report({ node, messageId: 'directHomedir' })
              return
            }
            if (
              callee?.type === 'MemberExpression' &&
              propertyName(callee) === 'homedir' &&
              expression(callee.object)?.type === 'Identifier' &&
              osNamespaces.has(expression(callee.object).name)
            ) {
              context.report({ node, messageId: 'directHomedir' })
            }
          }
        }
      }
    },
    'no-singleton-get-instance': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          singletonGetInstance:
            'Do not define static getInstance(). Extend BaseService (lifecycle) or export a named singleton (`export const x = new X()`).'
        }
      },
      create(context) {
        return {
          MethodDefinition(node) {
            if (node.static && keyName(node.key, node.computed) === 'getInstance') {
              context.report({ node, messageId: 'singletonGetInstance' })
            }
          }
        }
      }
    },
    'no-window-manager-create-destroy': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          windowManagerLifecycle: 'Use windowManager.open() / close() instead of create() / destroy() in business code.'
        }
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = expression(node.callee)
            if (callee?.type !== 'MemberExpression') return
            const method = propertyName(callee)
            if (method !== 'create' && method !== 'destroy') return
            if (isWindowManagerReceiver(callee.object)) {
              context.report({ node, messageId: 'windowManagerLifecycle' })
            }
          }
        }
      }
    },
    'no-async-with-write-tx': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          asyncWithWriteTx:
            'DbService.withWriteTx wraps synchronous better-sqlite3 transactions; callbacks must not be async.'
        }
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = expression(node.callee)
            const isWithWriteTx =
              (callee?.type === 'Identifier' && callee.name === 'withWriteTx') ||
              (callee?.type === 'MemberExpression' && propertyName(callee) === 'withWriteTx')
            if (!isWithWriteTx) return
            const callback = node.arguments[0]
            if (
              callback &&
              (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression') &&
              callback.async
            ) {
              context.report({ node: callback, messageId: 'asyncWithWriteTx' })
            }
          }
        }
      }
    },
    'no-application-mock-reset': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          mockResetShared:
            'Do not call .mockReset() on shared @application mocks (it wipes the default implementation in tests/main.setup.ts). Use MockApplicationUtils or vi.restoreAllMocks() instead.'
        }
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = expression(node.callee)
            if (callee?.type !== 'MemberExpression' || propertyName(callee) !== 'mockReset') return
            const target = expression(callee.object)
            if (target?.type !== 'CallExpression') return
            const viCallee = expression(target.callee)
            if (
              viCallee?.type !== 'MemberExpression' ||
              expression(viCallee.object)?.name !== 'vi' ||
              propertyName(viCallee) !== 'mocked'
            ) {
              return
            }
            const mockedArg = expression(target.arguments[0])
            if (
              mockedArg?.type === 'MemberExpression' &&
              expression(mockedArg.object)?.type === 'Identifier' &&
              expression(mockedArg.object).name === 'application'
            ) {
              context.report({ node, messageId: 'mockResetShared' })
            }
          }
        }
      }
    }
  }
}

const vitestRegistrations = new Set(['describe', 'it', 'suite', 'test'])
const nativeTags = new Set(['native/macos', 'native/windows'])
const testFile = /\.(?:test|spec)\.tsx?$/
const nativeFile = /\.native\.(?:test|spec)\.tsx?$/

function propertyName(node) {
  return node.computed ? node.property.value : node.property.name
}

function registrationName(node) {
  if (node.type === 'CallExpression') return registrationName(node.callee)
  if (node.type === 'MemberExpression') return registrationName(node.object)
  return node.type === 'Identifier' ? node.name : undefined
}

function hasNativeTag(node) {
  if (node?.type === 'Literal') return nativeTags.has(node.value)
  if (node?.type === 'ArrayExpression') return node.elements.some(hasNativeTag)
  if (node?.type === 'ConditionalExpression') return hasNativeTag(node.consequent) || hasNativeTag(node.alternate)
  return false
}

function hasTagOption({ arguments: [, options] }) {
  return (
    options?.type === 'ObjectExpression' &&
    options.properties.some(
      (property) =>
        property.type === 'Property' &&
        (property.key.name === 'tags' || property.key.value === 'tags') &&
        hasNativeTag(property.value)
    )
  )
}

function readsHost(node) {
  if (node?.type === 'UnaryExpression') return readsHost(node.argument)
  if (node?.type === 'BinaryExpression' || node?.type === 'LogicalExpression')
    return readsHost(node.left) || readsHost(node.right)
  if (node?.type === 'CallExpression')
    return (
      node.callee.type === 'MemberExpression' &&
      node.callee.object.name === 'os' &&
      propertyName(node.callee) === 'platform'
    )
  return node?.type === 'MemberExpression' && node.object.name === 'process' && propertyName(node) === 'platform'
}

function guardsOnHost(node) {
  if (node.type === 'MemberExpression') return guardsOnHost(node.object)
  if (node.type !== 'CallExpression') return false
  const { callee } = node
  return (
    (callee.type === 'MemberExpression' &&
      ['runIf', 'skipIf'].includes(propertyName(callee)) &&
      readsHost(node.arguments[0])) ||
    guardsOnHost(callee)
  )
}

function isGetPathMock(call) {
  if (call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression') return false
  const target = call.callee.object
  if (target.type !== 'CallExpression' || target.callee.type !== 'MemberExpression') return false
  if (target.callee.object.name !== 'vi') return false
  const [object, method] = target.arguments
  switch (propertyName(target.callee)) {
    case 'mocked':
      return (
        object?.type === 'MemberExpression' &&
        object.object.name === 'application' &&
        propertyName(object) === 'getPath'
      )
    case 'spyOn':
      return object?.name === 'application' && method?.value === 'getPath'
    default:
      return false
  }
}

function startsWithPosixRoot(node) {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'string' && /^\/(?!\/)/.test(node.value)
    case 'TemplateLiteral':
      return /^\/(?!\/)/.test(node.quasis[0].value.cooked)
    case 'ConditionalExpression':
      return startsWithPosixRoot(node.consequent) || startsWithPosixRoot(node.alternate)
    case 'BinaryExpression':
      return node.operator === '+' && startsWithPosixRoot(node.left)
    default:
      return false
  }
}

export default {
  meta: { name: 'native-platform' },
  rules: {
    'explicit-tags': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          filename: 'Native platform tags belong in a .native.test or .native.spec file.',
          missing: 'Declare a native platform tag on this host-guarded Vitest test or an enclosing suite.'
        }
      },
      create(context) {
        if (!testFile.test(context.filename)) return {}
        const inputs = new Map([...vitestRegistrations].map((name) => [name, name]))
        const isNative = nativeFile.test(context.filename)
        return {
          ImportDeclaration(node) {
            if (node.source.value !== 'vitest') return
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && vitestRegistrations.has(specifier.imported.name))
                inputs.set(specifier.local.name, specifier.imported.name)
            }
          },
          CallExpression(node) {
            const parent = node.parent
            if (parent?.callee === node || parent?.object === node) return
            if (!inputs.has(registrationName(node.callee))) return
            const tagged = hasTagOption(node)
            if (tagged && !isNative) context.report({ node, messageId: 'filename' })
            if (tagged || !guardsOnHost(node.callee)) return
            for (let parent = node.parent; parent; parent = parent.parent) {
              if (parent.type !== 'CallExpression') continue
              const registration = inputs.get(registrationName(parent.callee))
              if ((registration === 'describe' || registration === 'suite') && hasTagOption(parent)) return
            }
            context.report({ node, messageId: 'missing' })
          }
        }
      }
    },
    'no-posix-path-mock': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          path: 'Build application.getPath() fixtures from the test temporary directory with node:path.'
        }
      },
      create(context) {
        function check(node) {
          if (startsWithPosixRoot(node)) context.report({ node, messageId: 'path' })
        }

        return {
          CallExpression(node) {
            if (!isGetPathMock(node)) return
            const [value] = node.arguments
            const method = propertyName(node.callee)
            if (method === 'mockReturnValue' || method === 'mockReturnValueOnce') check(value)
            if (method === 'mockImplementation' || method === 'mockImplementationOnce') {
              if (value?.type === 'ArrowFunctionExpression' && value.expression) check(value.body)
            }
          },
          ReturnStatement(node) {
            if (!startsWithPosixRoot(node.argument)) return
            for (let callback = node.parent; callback; callback = callback.parent) {
              if (callback.type === 'FunctionDeclaration') return
              if (callback.type !== 'ArrowFunctionExpression' && callback.type !== 'FunctionExpression') continue
              const call = callback.parent
              if (isGetPathMock(call) && call.arguments[0] === callback) {
                const method = propertyName(call.callee)
                if (method === 'mockImplementation' || method === 'mockImplementationOnce') check(node.argument)
              }
              return
            }
          }
        }
      }
    }
  }
}

export const overrides = [
  {
    files: ['src/main/core/application/**/*.{test,spec}.ts', 'src/main/services/file/**/*.{test,spec}.ts'],
    rules: {
      'native-platform/no-posix-path-mock': 'error'
    }
  }
]

export const ruleSettings = {
  'native-platform/explicit-tags': 'error'
}
